import type { PluginSessionOpenRequest } from '@getpaseo/plugin/server';
import { randomUUID } from 'node:crypto';
import { join, delimiter, sep, dirname } from 'node:path';
import type { z } from 'zod';
import { observerAsset } from './observer-assets.generated';
import { missing, OBSERVER_FAULT, observerFaulted, ObserverFileFault, Refusal, samePreparation, unusableObserver, type NativeOperation,
  type Observation } from '../state/model';
import type { Blocked } from '../../shared/rpc';
import { QUERY_RESTARTED_REFUSAL, parseCheckedState } from '../../shared/observer';
import { Stopped } from '../runtime/deadline';
import type { DurableWrites } from '../runtime/durable';
import type { Files } from '../runtime/files';
import type { CompactOutcome, LeftoverDecision } from '../state/model';
import { createKeyedQueue } from '../../shared/queue';
import { DAY_MS } from '../../shared/units';
import { failureOf, waitAll } from '../runtime/group';
import { SubjectFailure } from '../runtime/report';
import type { ModFaultIntake } from './mod-faults';
import { dataLayout } from '../state/data-layout';
import { readRequest, type ObserverFile } from './observer-file';
import { cacheBlock, claudeWorking, createObserverLedger, LedgerSchema, placeholderReason, RawLedgerSchema, readingOf, readManifest,
  type ManifestSchema, type RawRead } from './observer-ledger';
import { createReceiptFiles, RECEIPTS_DIRECTORY, type PreparedIdentitySchema } from './receipt-files';

const QUERY_RESTARTED_DETAIL = 'Claude query restarted before compaction ran';

const keepRaw = (read: RawRead): RawRead => read;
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
// A ledger of this build as reuse reads it: the core `read` validates, with
// the fields it leaves out, such as the checked state, kept beside it.
const ReusableLedgerSchema = LedgerSchema.loose();
// What a reused launch must still have inside its folder: the folders and
// files Claude loads, each after the folder holding it. The launch folder, its
// ledger and its request are checked before these.
const LAUNCH_PARTS: readonly { name: string; kind: 'directory' | 'file' }[] = [
  { name: 'mod', kind: 'directory' },
  { name: 'mod/.claude-plugin', kind: 'directory' },
  { name: 'mod/hooks', kind: 'directory' },
  { name: 'mod/.claude-plugin/plugin.json', kind: 'file' },
  { name: 'mod/hooks/hooks.json', kind: 'file' },
  { name: 'mod/hooks/register.mjs', kind: 'file' },
];
// A running observer refreshes its ledger every few seconds, so a launch left
// idle this long belongs to an ended process.
const LAUNCH_IDLE_MS = DAY_MS;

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
// What preparing an open's session came to (table S): `opened` with the
// request to answer, `failed` with the setup error, `superseded` by a newer
// open with the request as it was (and whether its own setup failed, with that error), or
// `stopped` by the plugin's stop. Each carries the reuse faults met on the way.
export type SessionOpenOutcome =
  | { kind: 'opened'; request: PluginSessionOpenRequest; reuseFaults: unknown[] }
  | { kind: 'failed'; error: unknown; reuseFaults: unknown[] }
  | { kind: 'superseded'; request: PluginSessionOpenRequest; reuseFaults: unknown[]; failed: false }
  | { kind: 'superseded'; request: PluginSessionOpenRequest; reuseFaults: unknown[]; failed: true; error: unknown }
  | { kind: 'stopped'; reuseFaults: unknown[] };
// `intake` takes every ledger's diagnostics (design 2.4, 2.5).
export function createObserver(options: { home: string; now: () => number; files: Files; writes: DurableWrites;
  intake: ModFaultIntake }) {
  const base = dataLayout(options.home).observers;
  const now = options.now;
  const files = options.files;
  const writes = options.writes;
  // The newest interactive open of each conversation, by identity: only it
  // authorizes its launch or records a setup failure (design 2.4, table S). An
  // entry lives as long as the plugin, so it keeps nothing of the open's request.
  const newestOpen = new Map<string, symbol>();
  // The observer launch this plugin instance last started for each agent.
  const launchesStartedHere = new Map<string, string>();
  // Launches whose preparation has not settled: pruning leaves them alone
  // until the manifest names them or the preparation ends.
  const openingLaunches = new Set<string>();
  // Conversations whose session preparation failed in this instance: a running
  // Claude cannot load the observer afterwards, so the next open is the repair.
  const setupFailed = new Set<string>();
  // The request this instance last published to each launch, by launch
  // directory, until it is retired. Such a request is its attempt's to retire,
  // never a leftover from an earlier instance. The entry changes only with what
  // lands in that request file: a publication supersedes it, and a confirmed
  // retirement, an absent file or a pruned launch forgets it.
  const issued = new Map<string, string>();
  const forgetAt = (directory: string) => { issued.delete(directory); };
  // One writer of a conversation's request.json at a time (`requests`), shared
  // by preparation, retirement, release and recovery of that conversation, and
  // one preparation of its next launch at a time (`sessions`). Both are keyed by
  // the conversation's hashed directory. The next entry starts once the
  // previous one's actual file work ended, not when a bounded wait on it did.
  const requests = createKeyedQueue<string>();
  const sessions = createKeyedQueue<string>();
  const { agentDirectory, readLedger, readAs: readLaunch } = createObserverLedger({ base, now, files, intake: options.intake });
  const readAs = <T>(agentId: string, finish: (read: RawRead) => T) =>
    readLaunch(agentId, finish, id => setupFailed.has(id));
  const receiptFiles = createReceiptFiles({ files, observers: base, conversationDirectory: agentDirectory });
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
  // Whether a launch other than the active one is due for removal: closed, or
  // idle for a day by its ledger's file time. A ledger that cannot be read is
  // judged by its file's age, and one that is gone, or whose file time cannot
  // be read either, by its folder's. Every failure met is returned for the
  // cleanup's owner rather than dropped; a launch with no age left is kept.
  async function dueForRemoval(directory: string): Promise<{ due: boolean; failures: unknown[] }> {
    const failures: unknown[] = [];
    const idle = (modifiedAt: number) => now() - modifiedAt >= LAUNCH_IDLE_MS;
    // Without the ledger's own time, the folder's age decides.
    const folderIdle = async () => {
      try { return idle((await files.lstat(directory)).mtimeMs); }
      catch (error) {
        if (!missing(error)) failures.push(error);
        return false;
      }
    };
    let ledger;
    try { ledger = await readLedger(directory, LedgerSchema); }
    catch (fault) {
      // A fault met after the ledger's time was read carries it, so the time
      // is not asked for again and one failure is not delivered twice.
      failures.push(fault);
      const modifiedAt = fault instanceof ObserverFileFault ? fault.modifiedAt : undefined;
      return { due: modifiedAt === undefined ? await folderIdle() : idle(modifiedAt), failures };
    }
    if (ledger.kind === 'value' && ledger.value.closed) return { due: true, failures };
    return { due: ledger.kind === 'absent' ? await folderIdle() : idle(ledger.modifiedAt), failures };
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
  // An interactive open's session with this conversation's observer added
  // (design 2.4, table S). Entries run one at a time per conversation; every
  // decision re-reads the newest open, so a delayed earlier entry can neither
  // authorize nor record a failure after a newer open began.
  async function prepareSession(request: PluginSessionOpenRequest, eligible: boolean, isNewest: (agentId: string) => boolean):
    Promise<SessionOpenOutcome> {
    const agentId = request.agentId;
    const parent = agentDirectory(agentId);
    // Faults met while looking for a launch to reuse; they travel back with the
    // open whatever its outcome, and never inside its setup error.
    const reuseFaults: unknown[] = [];
    // One preparation of a conversation at a time, so its launches, and the
    // current.json publication of each, land in call order: a delayed earlier
    // publication cannot replace a newer active launch.
    return sessions.run(parent, async () => {
      // A newer open already decides this conversation's session: this entry
      // installs nothing and authorizes nothing.
      if (!isNewest(agentId)) return { kind: 'superseded' as const, request, reuseFaults: [], failed: false as const };
      if (!eligible) {
        // Nothing is installed, and the failure recorded for an earlier open no
        // longer applies; the session stays unauthorized for the newer open.
        setupFailed.delete(agentId);
        return { kind: 'opened' as const, request, reuseFaults: [] };
      }
      try {
        const prepared = await writes.run(async () => {
          const receipts = await receiptFiles.directoryForOpen(parent);
          // One reading of the newest launch decides reuse, the next launch's
          // `previous`, and `preparedOver`. A manifest or ledger fault makes
          // the launch unusable and is reported with the open that follows.
          let manifest: z.infer<typeof ManifestSchema> | null = null;
          try { manifest = await readManifest(files, parent); }
          catch (error) { reuseFaults.push(error); }
          const directory = manifest ? join(parent, manifest.launchId) : null;
          // An older build is never reused, so only its ledger is read.
          const current = manifest?.build === observerAsset.version;
          // Whether a part is as required. A missing one only makes the launch
          // not reusable; any other problem is a fault, recorded here.
          const check = async (path: string, kind: 'directory' | 'file'): Promise<'intact' | 'missing' | 'faulted'> => {
            try {
              const info = await files.lstat(path);
              if ((kind === 'directory' ? info.isDirectory() : info.isFile()) && !info.isSymbolicLink()) return 'intact';
              reuseFaults.push(new ObserverFileFault(
                kind === 'directory' ? 'Claude observer launch folder is not a directory'
                  : 'Claude observer launch file is not a regular file',
                path, { code: kind === 'directory' ? 'not_a_directory' : 'not_a_file' }));
            } catch (error) {
              if (missing(error)) return 'missing';
              reuseFaults.push(error);
            }
            return 'faulted';
          };
          // One check of the newest launch, which reports at most one fault:
          // the first of any kind ends it, so one broken path is one fault. The
          // folder comes first, then the ledger, which also tells whether the
          // launch ran, then what Claude loads. A launch of this build is read
          // as `read` reads it, so a ledger it would refuse is a fault here too.
          let found: 'intact' | 'missing' | 'faulted' = 'intact';
          let newest: ObserverFile<unknown> | null = null;
          // What this build's newest ledger says, once it has written one.
          let written: z.output<typeof ReusableLedgerSchema> | null = null;
          if (directory) {
            if (current) found = await check(directory, 'directory');
            if (found !== 'faulted') {
              try {
                if (current) {
                  const file = await readLedger(directory, ReusableLedgerSchema);
                  if (file.kind === 'value') written = file.value;
                  newest = file;
                } else {
                  newest = await readLedger(directory, RawLedgerSchema);
                }
              } catch (error) {
                reuseFaults.push(error);
                found = 'faulted';
              }
            }
            for (const part of LAUNCH_PARTS) {
              if (!current || found !== 'intact') break;
              found = await check(join(directory, part.name), part.kind);
            }
          }
          // After the parts, the request decides too: an absent request leaves
          // nothing to reuse, and an unreadable one is reported with the open.
          let requestPresent = false;
          if (current && found === 'intact' && directory) {
            try { requestPresent = (await readRequest(files, join(directory, 'request.json'))).kind !== 'absent'; }
            catch (error) { reuseFaults.push(error); }
          }
          // The newest ledger allows reuse only while it is the placeholder, or
          // this launch's record of a checked state parseCheckedState accepts.
          const checked = written ? parseCheckedState(written) : null;
          const checkedOkay = checked?.kind === 'valid' && !checked.checkedUnknown;
          const ledgerReusable = newest?.kind === 'placeholder' ||
            (written !== null && manifest !== null && written.launchId === manifest.launchId && checkedOkay);
          const intact = current && found === 'intact' && requestPresent && ledgerReusable;
          const composed = (mod: string) => {
            const existing = request.env.CLAUDE_CODE_PLUGIN_DIRS?.split(delimiter)
              .filter(path => path && !path.startsWith(parent + sep));
            return { ...request, env: { ...request.env,
              CLAUDE_CODE_PLUGIN_DIRS: [...(existing ?? []), mod].join(delimiter) } };
          };
          if (directory && manifest && intact) {
            // The newest launch still loads the same Mod, so Claude gets its
            // folder again and Paseo sees an unchanged launch. Only the
            // preparation is republished.
            const preparedOver = written?.generation ?? null;
            const keepPrevious = newest?.kind === 'placeholder' || newest?.kind === 'absent';
            // The preparation time is durable so a restarted plugin reads a
            // placeholder ledger the same way (see placeholderReason).
            await writes.replace(join(parent, 'current.json'), JSON.stringify({
              launchId: manifest.launchId, build: observerAsset.version, preparedAt: now(),
              ...(keepPrevious && manifest.previous ? { previous: manifest.previous } : {}), preparedOver }));
            return { launchId: manifest.launchId, request: composed(join(directory, 'mod')) };
          }
          // What the newest launch remembers: a launch that never wrote did
          // not run, so its own `previous` is carried forward; one that wrote,
          // or that could not be read, is the launch this one is opened over.
          const previous = !manifest ? undefined
            : newest && (newest.kind === 'placeholder' || newest.kind === 'absent')
              ? manifest.previous
              : { launchId: manifest.launchId, build: manifest.build };
          const launchId = randomUUID();
          // Pruning keeps this launch while its preparation is in flight, even
          // before the manifest names it.
          openingLaunches.add(launchId);
          try {
            const launch = join(parent, launchId), mod = join(launch, 'mod');
            await files.mkdir(join(mod, '.claude-plugin'), { recursive: true, mode: 0o700 });
            await files.mkdir(join(mod, 'hooks'), { recursive: true, mode: 0o700 });
            const configuration = { launchId, ledger: join(launch, 'ledger.json'), request: join(launch, 'request.json'), receipts };
            await files.writeFile(configuration.ledger, '{}', { mode: 0o600, flag: 'wx' });
            await files.writeFile(configuration.request, '{}', { mode: 0o600, flag: 'wx' });
            await files.writeFile(join(mod, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'paseo-auto-compact-observer', version: '1.0.0',
              description: 'Observe conversation activity and compaction for Paseo Auto Compact' }), { mode: 0o600 });
            await files.writeFile(join(mod, 'hooks', 'hooks.json'), JSON.stringify({ modules: ['./register.mjs'] }), { mode: 0o600 });
            await files.writeFile(join(mod, 'hooks', 'register.mjs'), observerAsset.source + '\nexport function register(on) { registerObserver(on, ' +
              JSON.stringify(configuration) + '); }\n', { mode: 0o600 });
            await writes.replace(join(parent, 'current.json'), JSON.stringify({
              launchId, build: observerAsset.version, preparedAt: now(),
              ...(previous ? { previous } : {}), preparedOver: null }));
            return { launchId, request: composed(mod) };
          } finally {
            openingLaunches.delete(launchId);
          }
        });
        // Still the newest open as the entry ends: it authorizes the launch it
        // reused or published, and this instance's earlier failure no longer
        // applies. Otherwise a newer open, queued behind this entry, decides.
        if (isNewest(agentId)) {
          launchesStartedHere.set(agentId, prepared.launchId);
          setupFailed.delete(agentId);
          return { kind: 'opened' as const, request: prepared.request, reuseFaults };
        }
        return { kind: 'superseded' as const, request, reuseFaults, failed: false as const };
      } catch (error) {
        // The plugin's own stop refuses the work; it is not this session's
        // observer failing to set up.
        if (error instanceof Stopped) return { kind: 'stopped' as const, reuseFaults };
        if (isNewest(agentId)) {
          setupFailed.add(agentId);
          return { kind: 'failed' as const, error, reuseFaults };
        }
        // The newer open decides what is recorded; this entry hands back only
        // its own failure, with the request as it was.
        return { kind: 'superseded' as const, request, reuseFaults, failed: true as const, error };
      }
    });
  }
  return {
    read: (agentId: string) => readAs(agentId, readingOf),
    removeReceipt: receiptFiles.remove,
    sweepReceipts: receiptFiles.sweep,
    // The open begins synchronously, before the open hook's first await, so a
    // delayed send cannot reach a launch an open in progress may replace. What
    // it gives ends this open, by how its host config read went.
    beginInteractiveOpen(request: PluginSessionOpenRequest) {
      const { agentId } = request;
      const open = Symbol();
      const isNewest = (agentId: string) => newestOpen.get(agentId) === open;
      newestOpen.set(agentId, open);
      launchesStartedHere.delete(agentId);
      return {
        // The open's host config could not be read: only the newest open records
        // the failure, since a newer one decides the session that follows.
        configUnavailable(): void {
          const { agentId } = request;
          if (isNewest(agentId)) setupFailed.add(agentId);
        },
        prepare: (eligible: boolean) => prepareSession(request, eligible, isNewest),
      };
    },
    // Each conversation's launches other than its active one, removed once
    // closed or a day idle; rejects with every folder it could not read or
    // remove, once every conversation has been tried.
    async pruneLaunches(): Promise<void> {
      const parents = await files.readdir(base, { withFileTypes: true }).catch((error: unknown) => {
        if (missing(error)) return [];
        throw error;
      });
      await waitAll(parents.map(async entry => {
        if (!/^[a-f0-9]{64}$/.test(entry.name)) return;
        const parent = join(base, entry.name);
        const failures: unknown[] = [];
        try {
          // Never traverse a linked agent directory.
          let info: Awaited<ReturnType<Files['lstat']>>;
          try { info = await files.lstat(parent); }
          catch (error) {
            if (missing(error)) return;
            throw error;
          }
          if (!info.isDirectory() || info.isSymbolicLink()) return;
          // Not knowing the active launch would risk removing it.
          const manifest = await readManifest(files, parent);
          const active = manifest?.launchId ?? null;
          // The launch the newest one was opened over stays until the newest one
          // has written. Its ledger is read only when the manifest names one.
          let previous: string | null = null;
          let unprotected: { launchId: string; newest: string } | null = null;
          if (manifest?.previous) {
            try {
              const newest = await readLedger(join(parent, manifest.launchId), RawLedgerSchema);
              // A written newest ledger, in whatever format, means the newer
              // launch has run and no longer needs the older one kept.
              if (newest.kind === 'value')
                unprotected = { launchId: manifest.previous.launchId, newest: manifest.launchId };
              else previous = manifest.previous.launchId;
            } catch (error) {
              // Not knowing whether the newest launch ran keeps it.
              failures.push(error);
              previous = manifest.previous.launchId;
            }
          }
          for (const launch of await files.readdir(parent, { withFileTypes: true })) {
            if (!launch.isDirectory() || launch.name === RECEIPTS_DIRECTORY || launch.name === active ||
                launch.name === previous || openingLaunches.has(launch.name)) continue;
            const directory = join(parent, launch.name);
            const decision = await dueForRemoval(directory);
            failures.push(...decision.failures);
            if (!decision.due) continue;
            // A launch published or prepared since the enumeration is active now.
            try {
              const current = await readManifest(files, parent);
              if (current) {
                if (current.launchId === launch.name) continue;
                // Keep the launch the newest one was opened over, unless it was
                // found outlived under that same newest launch above.
                if (current.previous?.launchId === launch.name &&
                    !(unprotected?.launchId === launch.name && unprotected.newest === current.launchId)) continue;
              }
            } catch (error) { failures.push(error); continue; }
            if (openingLaunches.has(launch.name)) continue;
            try { await files.rm(directory, { recursive: true, force: true }); }
            catch (error) { failures.push(error); continue; }
            // Only a launch that is gone stops being this instance's to forget;
            // the intake forgets it too, so a late read reports nothing.
            forgetAt(directory);
            options.intake.forget(launch.name);
          }
        } catch (error) { failures.push(error); }
        if (failures.length)
          throw failureOf(failures.map(failure => new SubjectFailure(`observer folder ${entry.name}`, failure)));
      }));
    },
    // In memory, so it never fails: whether this instance started that launch.
    startedHere: (agentId: string, launchId: string) => launchesStartedHere.get(agentId) === launchId,
    // The observation already holds what reading the observer found, so this
    // reads nothing: a fault is reported, never thrown.
    readiness(agent: Observation, dueAt?: number): Blocked | null {
      const current = agent.observer;
      if (observerFaulted(current)) return OBSERVER_FAULT;
      if (current?.kind === 'torn')
        return { reason: 'observer_unreadable', detail: 'Claude observer status unavailable; retrying' };
      if (current?.kind === 'placeholder') return placeholderReason(current.preparedAt, agent);
      const at = now();
      if (current?.kind !== 'live' || current.facts.session !== agent.sessionId)
        return { reason: 'observer_missing', detail: 'Claude observer unavailable; start a new conversation session' };
      if (current.facts.working) return { reason: 'claude_working', detail: 'Claude is still working' };
      return cacheBlock(current.facts.cache, at, dueAt);
    },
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
        const current = await readAs(agent.agentId, keepRaw);
        const unusable = current.kind === 'ledger' ? null : unusableObserver(current);
        if (unusable) throw unusable.error;
        if (current.kind === 'placeholder') {
          const placeholder = placeholderReason(current.preparedAt, agent);
          // A starting observer is a fault: retried until the send deadline.
          if (placeholder.reason === 'observer_starting') throw new ObserverStarting(placeholder.detail, current.directory);
          throw new Refusal(placeholder.detail, placeholder.reason);
        }
        if (current.kind !== 'ledger') throw new Refusal('Claude observer unavailable', 'observer_unavailable');
        if (current.ledger.sessionId !== agent.sessionId)
          throw new Refusal('Claude observer unavailable', 'observer_other_session');
        const { ledger, directory } = current;
        if (claudeWorking(ledger)) throw new Refusal('Claude is still working', 'claude_working');
        const at = now();
        if (requireCache) { const blocked = cacheBlock(ledger.cache, at); if (blocked) throw new Refusal(blocked.detail, blocked.reason); }
        const request = { id, preparation, launchId: ledger.launchId, generation: ledger.generation,
          sessionId: ledger.sessionId, revision: ledger.revision, preparedAt: at, expiresAt,
          requireCache, cacheDeadline: ledger.cacheDeadline, clockEpoch: ledger.clockEpoch, status: 'prepared' };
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
      const current = await readAs(agentId, keepRaw);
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
