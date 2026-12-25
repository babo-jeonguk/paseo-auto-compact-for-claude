import { randomUUID } from 'node:crypto';
import { join, dirname } from 'node:path';
import type { z } from 'zod';
import { missing, Refusal, samePreparation, unusableObserver, type CompactOutcome, type LeftoverDecision, type NativeOperation,
  type Observation } from '../state/model';
import { QUERY_RESTARTED_REFUSAL } from '../../shared/observer';
import type { DurableWrites } from '../runtime/durable';
import type { Files } from '../runtime/files';
import { createKeyedQueue } from '../../shared/queue';
import { failureOf, waitAll } from '../runtime/group';
import { SubjectFailure } from '../runtime/report';
import { readRequest } from './observer-file';
import { cacheBlock, claudeWorking, LedgerSchema, placeholderReason, readManifest, type createObserverLedger,
  type RawRead } from './observer-ledger';
import type { createReceiptFiles, PreparedIdentitySchema } from './receipt-files';

const QUERY_RESTARTED_DETAIL = 'Claude query restarted before compaction ran';
// The record a receipt or the live ledger carries, as matchNativeRecord
// compares it with the operation that sent it.
type NativeRecord = {
  id: string | null; launchId: string; generation: string; sessionId: string | null;
  revision: number; status: 'running' | 'completed' | 'failed' | 'unknown'; reason?: string | null;
  refusal?: string | null; preparation?: string;
  prepared?: z.infer<typeof PreparedIdentitySchema> | null;
};
// One rule for both durable receipts and live ledger polls: a record settles
// `operation` when it comes from the exact prepared observer identity and
// revision, or when a newer generation in the same launch and Claude session
// explicitly refused that exact prepared request because the query restarted.
// Completion always requires the exact prepared identity. A record of another
// preparation settles nothing: that was a different request, however it ended.
function matchNativeRecord(record: NativeRecord, operation: NativeOperation): CompactOutcome | null {
  if (record.id !== operation.id || record.status === 'running') return null;
  if (!samePreparation(record.preparation, operation.preparation)) return null;
  if (record.launchId === operation.launchId && record.generation === operation.generation &&
      record.sessionId === operation.sessionId && record.revision === operation.revision) {
    const reason = record.status === 'completed' ? 'completed'
      : record.status === 'failed' ? 'compaction_failed' : 'unconfirmed';
    return { status: record.status, reason, detail: record.reason ??
      (record.status === 'completed' ? 'Claude observed compaction completion' : 'Compaction did not complete') };
  }
  if (record.status === 'failed' && record.refusal === QUERY_RESTARTED_REFUSAL &&
      record.launchId === operation.launchId && record.generation !== operation.generation &&
      operation.sessionId !== null && record.sessionId === operation.sessionId &&
      record.prepared?.launchId === operation.launchId &&
      record.prepared.generation === operation.generation &&
      record.prepared.sessionId === operation.sessionId &&
      record.prepared.revision === operation.revision) {
    return { status: 'failed' as const, reason: 'query_restarted' as const, detail: record.reason ?? QUERY_RESTARTED_DETAIL };
  }
  return null;
}

// The session's observer has not written yet and may still be starting, so
// the send is retried until its deadline; `path` is the launch directory.
export class ObserverStarting extends Error {
  override readonly name = 'ObserverStarting';
  readonly path: string;
  constructor(message: string, path: string) {
    super(message);
    this.path = path;
  }
}
// The native requests a `/compact` claims: publishing one for exactly one
// preparation, retiring it, and what a receipt or the ledger proves of it.
// `readRaw` reads a conversation's observer as every other caller reads it.
export function createNativeRequests(options: { base: string; now: () => number; files: Files; writes: DurableWrites;
  ledger: Pick<ReturnType<typeof createObserverLedger>, 'agentDirectory' | 'readLedger'>;
  receiptFiles: Pick<ReturnType<typeof createReceiptFiles>, 'read' | 'reserve'>;
  readRaw: (agentId: string) => Promise<RawRead> }) {
  const { base, now, files, writes, receiptFiles, readRaw } = options;
  const { agentDirectory, readLedger } = options.ledger;
  // The request this instance last published to each launch, by launch
  // directory, until it is retired. Such a request is its attempt's to retire,
  // never a leftover from an earlier instance. The entry changes only with what
  // lands in that request file: a publication supersedes it, and a confirmed
  // retirement, an absent file or a pruned launch forgets it.
  const issued = new Map<string, string>();
  const forgetAt = (directory: string) => { issued.delete(directory); };
  // One writer of a conversation's request.json at a time, shared by
  // preparation, retirement, release and recovery of that conversation, and
  // keyed by its hashed directory. The next entry starts once the previous
  // one's actual file work ended, not when a bounded wait on it did.
  const requests = createKeyedQueue<string>();
  // The record a retired request leaves: the identity it retired and its
  // outcome. A preparation is named only when the request had one.
  const retiredRecord = (id: string, preparation: string | undefined, status: 'settled' | 'cancelled') =>
    ({ id, ...(preparation !== undefined ? { preparation } : {}), status });
  // Settled requests must not intercept later ordinary/manual compaction. An
  // unobserved send remains cancelled so a late PreCompact cannot run it. Both
  // sources are read for a sent request; a failure of either is kept for the
  // retirement's owner, while an absent, placeholder or torn file proves nothing.
  async function retiredStatus(directory: string, id: string, preparation: string | undefined, sent: boolean):
    Promise<{ status: 'settled' | 'cancelled'; failures: unknown[] }> {
    if (!sent) return { status: 'settled', failures: [] };
    const failures: unknown[] = [];
    let consumed = false;
    try {
      const ledger = await readLedger(directory, LedgerSchema);
      consumed = ledger.kind === 'value' && ledger.value.compact?.id === id &&
        samePreparation(ledger.value.compact.preparation, preparation);
    } catch (error) { failures.push(error); }
    // A durable receipt also proves Claude already consumed this request, even
    // if later activity overwrote ledger.compact before release ran.
    try {
      const recorded = await receiptFiles.read(join(directory, '..'), id);
      consumed ||= recorded !== null && recorded.id === id &&
        samePreparation(recorded.preparation, preparation);
    } catch (error) { failures.push(error); }
    return { status: consumed ? 'settled' : 'cancelled', failures };
  }
  // One retirement path for a launch directory's request.json, under durable
  // writes but without taking the request queue: the caller already holds it.
  // The read, the check and the write are one writer of this file, so they
  // cannot be split by a newer preparation landing in between. Only a prepared
  // request is retired: retiring a retired one again could turn `settled` into
  // `cancelled`, and a state this release does not know is not ours to rewrite.
  // A missing request file is absence; any other read or parse failure throws.
  async function retireLocked(directory: string,
    choose: (request: { id: string; preparation?: string }) => { sent: boolean } | null) {
    const path = join(directory, 'request.json');
    return writes.run(async () => {
      const parsed = await readRequest(files, path);
      if (parsed.kind === 'absent') {
        forgetAt(directory);
        return;
      }
      // A placeholder or a request already retired, or in a state this release
      // does not know, is left as it is: only a prepared request is retired.
      if (parsed.kind !== 'prepared') return;
      const { id, preparation } = parsed.request;
      const decision = choose({ id, ...(preparation !== undefined ? { preparation } : {}) });
      if (decision === null) return;
      const { status, failures } = await retiredStatus(directory, id, preparation, decision.sent);
      // Without proof, a source that could not be read is why the retirement
      // cannot decide; the request stays prepared for its owner to retry.
      if (status === 'cancelled' && failures.length) throw failureOf(failures);
      try {
        // Once it lands, the file names no prepared request.
        await writes.replace(path, JSON.stringify(retiredRecord(id, preparation, status)), () => forgetAt(directory));
      } catch (writeError) {
        throw failureOf([writeError, ...failures]);
      }
      // The retirement happened; its owner still learns why one source could
      // not be read.
      if (failures.length) throw failureOf(failures);
    });
  }
  function retirePrepared(directory: string,
    choose: (request: { id: string; preparation?: string }) => { sent: boolean } | null) {
    return requests.run(dirname(directory), () => retireLocked(directory, choose));
  }
  async function cancel(operation: { directory: string; id: string; preparation?: string }, sent: boolean) {
    // Retire only the preparation this call is about; a retry's newer
    // preparation of the same operation is left alone.
    return retirePrepared(operation.directory, request =>
      request.id === operation.id && samePreparation(request.preparation, operation.preparation)
        ? { sent } : null);
  }
  return {
    forgetAt,
    // Preparing a conversation's native request: `ready` is its outcome, and
    // `retire(sent)` retires exactly this preparation once its file work has
    // ended, if that work reached the request file; `settled()` resolves once
    // the request queue's work queued so far has ended. A rejected `ready` does
    // not prove nothing was published (a rename can land before its temporary
    // file fails to go): `target`, set once the request has landed, decides
    // whether retirement looks, and the preparation identity whether it may retire.
    prepare(agent: Observation, requireCache: boolean, expiresAt: number, id: string = randomUUID()) {
      const key = agentDirectory(agent.agentId);
      const preparation: string = randomUUID();
      // Set once the request is in place; a preparation that failed before then
      // left nothing on disk to retire.
      let target: { directory: string } | null = null;
      const ready = requests.run(key, async () => {
        const current = await readRaw(agent.agentId);
        const unusable = current.kind === 'ledger' ? null : unusableObserver(current);
        if (unusable) throw unusable.error;
        if (current.kind === 'placeholder') {
          const placeholder = placeholderReason(current.preparedAt, agent);
          // A starting observer is a fault: retried until the send deadline.
          if (placeholder.reason === 'observer_starting') throw new ObserverStarting(placeholder.detail, current.directory);
          throw new Refusal(placeholder.detail, placeholder.reason);
        }
        if (current.kind !== 'ledger') throw new Refusal('Claude observer unavailable', 'observer_unavailable');
        const { ledger, directory } = current;
        // Before any refusal, so a transcript that cannot be read is a fault
        // to retry and never hides behind one.
        const cache = await current.readCacheWindow();
        if (ledger.sessionId !== agent.sessionId)
          throw new Refusal('Claude observer unavailable', 'observer_other_session');
        if (claudeWorking(ledger)) throw new Refusal('Claude is still working', 'claude_working');
        const at = now();
        if (requireCache) { const blocked = cacheBlock(cache, at); if (blocked) throw new Refusal(blocked.detail, blocked.reason); }
        const request = { id, preparation, launchId: ledger.launchId, generation: ledger.generation,
          sessionId: ledger.sessionId, revision: ledger.revision, preparedAt: at, expiresAt,
          requireCache, cacheDeadline: cache?.deadline ?? null, clockEpoch: ledger.clockEpoch, status: 'prepared' };
        const path = join(directory, 'request.json');
        await writes.run(async () => {
          await receiptFiles.reserve(key, id);
          // The request queue already holds this conversation, so no retirement
          // or recovery asked for before or after this can split the
          // publication, and once it lands, a recovery scan tells this
          // instance's preparation from a leftover.
          await writes.replace(path, JSON.stringify(request), () => {
            target = { directory };
            issued.set(directory, preparation);
          });
        });
        return { ...request, directory };
      });
      const retire = (sent: boolean) => requests.run(key, async () => {
        const retired = target;
        if (!retired) return;
        await retireLocked(retired.directory, request =>
          request.id === id && request.preparation === preparation ? { sent } : null);
      });
      return { ready, retire, settled: () => requests.idle(key) };
    },
    async receipt(agentId: string, operation: NativeOperation) {
      const file = await receiptFiles.read(agentDirectory(agentId), operation.id);
      // Absent, not yet written, or caught mid-write: no answer yet.
      if (file === null) return null;
      const matched = matchNativeRecord(file, operation);
      return matched ? { ...matched, observedAt: file.observedAt } : null;
    },
    async result(agentId: string, operation: NativeOperation) {
      const current = await readRaw(agentId);
      // No ledger (or a torn one) is no answer yet; a fault is the caller's.
      if (current.kind !== 'ledger') return null;
      const { ledger } = current;
      if (ledger.launchId !== operation.launchId)
        return { status: 'unknown' as const, reason: 'observer_changed' as const, detail: 'Claude observer changed or became unavailable' };
      // A new generation in the same launch may be restarting the Claude query
      // under this send. Wait for its matching restart refusal instead of
      // leaving live observation and cancelling request.json prematurely.
      if (ledger.generation !== operation.generation) {
        if (!ledger.compact || ledger.compact.status === 'running') return null;
        return matchNativeRecord({ ...ledger.compact, launchId: ledger.launchId,
          generation: ledger.generation, sessionId: ledger.sessionId }, operation);
      }
      if (ledger.compact?.id !== operation.id || ledger.compact.status === 'running') return null;
      // A record of another preparation is no answer yet, whatever its revision.
      if (!samePreparation(ledger.compact.preparation, operation.preparation)) return null;
      if (ledger.compact.revision !== operation.revision)
        return { status: 'unknown' as const, reason: 'unconfirmed' as const, detail: 'Compaction receipt belongs to another activity revision' };
      return matchNativeRecord({ ...ledger.compact, launchId: ledger.launchId,
        generation: ledger.generation, sessionId: ledger.sessionId }, operation);
    },
    // A finished operation whose call did not end normally, such as one
    // recovered after a restart, may leave its native request prepared. Retire
    // it so that it can no longer claim a later /compact. A request this
    // instance prepared belongs to its own attempt and is left alone.
    async recoverPrepared(decide: LeftoverDecision): Promise<void> {
      const parents = await files.readdir(base, { withFileTypes: true }).catch(error => {
        if (missing(error)) return [];
        throw error;
      });
      // Each conversation is tried on its own; one that cannot be read is
      // delivered under its folder once every conversation has been tried.
      await waitAll(parents.map(async entry => {
        if (!/^[a-f0-9]{64}$/.test(entry.name)) return;
        const parent = join(base, entry.name);
        try {
          // Never traverse a linked agent directory.
          const info = await files.lstat(parent);
          if (!info.isDirectory() || info.isSymbolicLink()) return;
          const manifest = await readManifest(files, parent);
          if (!manifest) return;
          // Leftovers are retired in the newest launch and in the launch it was
          // opened over, which may still be the one that ran.
          const launchIds = manifest.previous
            ? [manifest.launchId, manifest.previous.launchId]
            : [manifest.launchId];
          await waitAll(launchIds.map(launchId => {
            const directory = join(parent, launchId);
            return retirePrepared(directory, request => {
              // A request this instance prepared in this launch belongs to its
              // own attempt and is left alone.
              if (request.preparation !== undefined && issued.get(directory) === request.preparation) return null;
              return decide(request);
            });
          }));
        } catch (error) {
          // A missing manifest or launch is a conversation with nothing prepared.
          if (missing(error)) return;
          throw new SubjectFailure(`observer folder ${entry.name}`, error);
        }
      }));
    },
    async release(agentId: string, operation: Pick<NativeOperation, 'id' | 'launchId' | 'preparation'>, sent: boolean) {
      const directory = join(agentDirectory(agentId), operation.launchId);
      await cancel({ directory, id: operation.id, preparation: operation.preparation }, sent);
    },
  };
}
