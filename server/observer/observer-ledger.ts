import { createHash } from 'node:crypto';
import { join, dirname, basename } from 'node:path';
import { z } from 'zod';
import { observerAsset } from './observer-assets.generated';
import type { CacheWindow, NativeFacts, Observation, ObserverReading } from '../state/model';
import type { Blocked } from '../../shared/rpc';
import { CACHE_DEADLINE_MARGIN_MS, CLOCK_STEP_TOLERANCE_MS, parseModFaults } from '../../shared/observer';
import { createCacheReader } from './cache';
import type { Files } from '../runtime/files';
import { MINUTE_MS } from '../../shared/units';
import { conversationSubject } from '../runtime/report';
import type { ModFaultIntake } from './mod-faults';
import { makeActivityKey } from '../state/activity-key';
import { readObserverFile } from './observer-file';
import { PreparedIdentitySchema } from './receipt-files';

// The ledger as the server reads it; the observer's tests read every value the
// Mod writes with this.
export const LedgerSchema = z.object({
  version: z.literal(1), launchId: z.string(), generation: z.string(),
  sessionId: z.string().nullable(), updatedAt: z.number(), revision: z.number().int().nonnegative(),
  activeTurns: z.array(z.string()), pendingInputs: z.number().int().nonnegative(),
  ordinaryEndedAt: z.number().nullable(), ordinaryRevision: z.number().int().nullable(),
  cacheRequest: z.object({ startedAt: z.number(), model: z.string().nullable(),
    policy: z.object({ ttl: z.enum(['5m', '1h']).nullable(),
      source: z.enum(['settings', 'environment', 'default']) }) }).nullable().default(null),
  transcriptPath: z.string().nullable().default(null), clockEpoch: z.number().int().default(0),
  closed: z.boolean(),
  compact: z.object({ id: z.string().nullable(), status: z.enum(['running', 'completed', 'failed', 'unknown']),
    revision: z.number().int(), reason: z.string().nullable().optional(),
    refusal: z.string().nullable().optional(),
    // Which preparation of the native request the record belongs to; absent
    // from observers built by earlier releases.
    preparation: z.string().optional(),
    prepared: PreparedIdentitySchema.nullable().optional() }).nullable(),
});
type Ledger = z.infer<typeof LedgerSchema> & { cache: Awaited<ReturnType<ReturnType<typeof createCacheReader>>>;
  cacheDeadline: number | null };
// One reading of a conversation's observer, as the observer modules act on it: what
// callers are told (readingOf), with the folder and the ledger kept.
export type RawRead =
  | Extract<ObserverReading, { kind: 'none' | 'setup' | 'torn' }>
  | { kind: 'placeholder'; directory: string; preparedAt: number }
  | { kind: 'ledger'; directory: string; ledger: Ledger };
// The one rule for "Claude is still working" in a ledger.
export const claudeWorking = (ledger: Pick<Ledger, 'activeTurns' | 'pendingInputs' | 'compact'>): boolean =>
  ledger.activeTurns.length > 0 || ledger.pendingInputs > 0 || ledger.compact?.status === 'running';
function factsOf(ledger: Ledger): NativeFacts {
  const hasInput = ledger.pendingInputs > 0;
  return {
    launch: ledger.launchId,
    session: ledger.sessionId,
    working: claudeWorking(ledger),
    hasInput,
    inputOnlySince: hasInput && !ledger.activeTurns.length && ledger.compact?.status !== 'running'
      ? ledger.ordinaryEndedAt : null,
    // Compaction consumes the ordinary scheduling window, but is still an
    // attempt for that native activity. Keep its identity even when Paseo
    // advances lastUserMessageAt for /compact and ordinaryRevision is cleared.
    activityKey: ledger.ordinaryRevision === ledger.revision || ledger.compact?.revision === ledger.revision
      ? makeActivityKey(ledger.launchId, ledger.generation, ledger.revision) : null,
    endedAt: ledger.ordinaryEndedAt,
    cache: ledger.cache,
  };
}
// What callers are told of a read. It reads nothing and asks no clock.
export function readingOf(read: RawRead): Exclude<ObserverReading, { kind: 'fault' }> {
  switch (read.kind) {
    case 'placeholder': return { kind: 'placeholder', preparedAt: read.preparedAt };
    case 'ledger': return { kind: 'live', facts: factsOf(read.ledger) };
    case 'none': case 'setup': case 'torn': return read;
  }
}
// Why the cache window rules out a compaction asked for at `at`, or one due at
// `dueAt`; null when it does not.
export function cacheBlock(cache: CacheWindow | null, at: number, dueAt?: number): Blocked | null {
  if (cache === null) return { reason: 'waiting_for_reply', detail: 'Waiting for an ordinary reply' };
  const cutoff = cache.deadline - CACHE_DEADLINE_MARGIN_MS;
  if (at >= cutoff) return { reason: 'cache_window_passed', detail: 'Cache window passed' };
  if ((dueAt ?? at) >= cutoff) return { reason: 'idle_delay_exceeds_cache',
    detail: `Idle delay exceeds the ${cache.ttlMinutes}-minute cache window (${cache.source})` };
  return null;
}
// `preparedAt` is absent from launches prepared by earlier releases; `previous`
// and `preparedOver` from releases before the observer followed the running
// Claude process. `previous` names the launch a new one was opened over,
// `preparedOver` the generation the newest ledger carried at publication.
export const ManifestSchema = z.object({ launchId: z.uuid(), build: z.string(),
  preparedAt: z.number().optional(),
  previous: z.object({ launchId: z.uuid(), build: z.string() }).optional(),
  preparedOver: z.string().nullable().optional() });
// A ledger of any build: it tells only absent, placeholder, torn and written
// apart, so a newer format is never validated against this release's schema.
export const RawLedgerSchema = z.looseObject({});
// A running observer rewrites its ledger every five seconds, so one not written
// for a minute belongs to a launch that has ended.
const LEDGER_STALE_MS = MINUTE_MS;
// The input-counting, command-guard, cancellation, clock-step and restart-refusal
// fixes keep the same ledger and reservation contract, as do comment-only edits.
// The per-preparation check keeps that contract too: its new checkedPreparation
// ledger field is additive, so older readers ignore it.
// Keep already-open sessions observable until reopen.
const compatibleBuilds = new Set([observerAsset.version,
  // v1.0.1, before the input-counting fix
  '0b5ac1264243363bd6dddf6b942b2a166f952c69f2a7dd307e31d997b010bef2',
  // main before per-preparation checks (#35)
  '4ab2a02a0d279eb0db390fa1462b83db78aa1dea74c8e12af7f07174eb7789b5',
  'f8a02403e4f6c17e010ddda4d0385109fe8c480dfc379c9bb91d309671f87c7a',
  '61a0e12639e417cd28f7a651c789c00e10606bf994d960276f1916914eb3e6d4',
  'af6c6639f8c3058a73d5e982e308b69f5572fc6439a0c8fea61c1ca629ef4239',
  '8a6c0217779bc4f83c7029c8170c35da8d2ed8028622019f4a09808491dff90f',
  '7d9c570c36bcad4db9ef816c0b704c5b0d01d12c7522b215cdfbbfc160c86648',
  '9fa0456c8d59db1297e540db98993d8d23e34dbfb4a487843334926447ece70b',
  'ece7bf8ce5445aedb974f30472983b78c7358b8feea99d15c1ef2369d88a26e4',
  // v1.2.1
  '134e83d3751cca2f86c2ccda713162c7e739827df129e2020ab88a039c564e63',
  // main after #23 (query-restart refusal), installed by direct GitHub updates
  '35dc721b4f7cd02d1618f04fb9b9f856513ba21d07dc6abcac291911d94e8509',
  // v1.2.2
  '61b60834478e92325dc73fdb2b9235805997f990fe5ab8664bfef7ccc8f06d61',
  // main before the observer was built from shared code (#78)
  '5a63cf937b60c41787f011a1384a22e8cabb02a67249d86b17f22fa6c1f2afe6',
  // main before one module accounted for ordinary turns
  '8133edd13facc417b236ef1a9b23fdd7189fdfc84e4180ac4edb5f09e4b4e628']);
// What a placeholder ledger means. Session open writes `{}` and the observer
// replaces it on its first write, which it makes at session start and during
// any turn, `/compact` included. So once any turn (the host's last user message,
// which `/compact` also advances) has both started and finished after the
// launch was prepared, a placeholder means the observer never loaded. Until
// then it is starting.
// Waiting for the turn to finish, not just start, keeps this clear of the
// observer's first asynchronous write; no elapsed-time guess is involved.
export function placeholderReason(preparedAt: number, agent: Pick<Observation, 'idle' | 'revision'>): Blocked {
  const turnAt = agent.revision === null ? NaN : Date.parse(agent.revision);
  return agent.idle && turnAt > preparedAt
    ? { reason: 'observer_missing', detail: 'Claude observer did not load in this session; reopen it' }
    : { reason: 'observer_starting', detail: 'Claude observer starting; waiting for a completed reply' };
}
// The one reader of a conversation's current.json. It returns the manifest or
// nothing when there is none; a fault is thrown, never read as absence.
export async function readManifest(files: Files, parent: string): Promise<z.infer<typeof ManifestSchema> | null> {
  const file = await readObserverFile(files, join(parent, 'current.json'), ManifestSchema,
    { inPlace: false, placeholder: false });
  return file.kind === 'value' ? file.value : null;
}
// Which launch's files are a reading of a conversation now. `intake` takes
// every ledger's diagnostics (design 2.4, 2.5).
export function createObserverLedger(options: { base: string; now: () => number; files: Files;
  intake: Pick<ModFaultIntake, 'take'> }) {
  const { base, now, files } = options;
  const cacheWindow = createCacheReader(files);
  // The conversation each folder this instance computed stands for, so a ledger
  // read reports under its conversation; a folder this instance never computed
  // reads under its observer folder.
  const conversationOf = new Map<string, string>();
  const agentDirectory = (id: string) => {
    const hash = createHash('sha256').update(id).digest('hex');
    conversationOf.set(hash, id);
    return join(base, hash);
  };
  const ledgerSubject = (directory: string) => {
    const hash = basename(dirname(directory));
    const agentId = conversationOf.get(hash);
    return agentId === undefined ? `observer folder ${hash}` : conversationSubject(agentId);
  };
  // The one ledger reader: it decodes the launch's diagnostics and hands them
  // to the intake as soon as the file parses as a record, before the schema,
  // cache window, staleness or removal checks can fail (design 2.4). Its
  // launch ID is the folder's name, not the ledger's field.
  const readLedger = async <S extends z.ZodType>(directory: string, schema: S) =>
    readObserverFile(files, join(directory, 'ledger.json'), schema, {
      inPlace: true, placeholder: true,
      onValue: (ledger) => {
        const launchId = basename(directory);
        const generation = typeof ledger.generation === 'string' ? ledger.generation : null;
        const diagnostics = parseModFaults(ledger);
        options.intake.take(ledgerSubject(directory), diagnostics.kind === 'valid'
          ? { launchId, generation, faults: diagnostics.faults,
            faultsDropped: diagnostics.faultsDropped, faultsDroppedSince: diagnostics.faultsDroppedSince,
            invalid: false }
          : { launchId, generation, faults: [], faultsDropped: 0, faultsDroppedSince: null, invalid: true });
      },
    });
  // A ledger of the launch in `directory` whose process is running: written by
  // that launch, not closed, and refreshed within the last minute. It is read
  // with its cache window; anything else is null.
  async function running(directory: string, launchId: string, ledger: z.output<typeof LedgerSchema>,
    at: number): Promise<RawRead | null> {
    if (ledger.launchId !== launchId || ledger.closed ||
        at < ledger.updatedAt - CLOCK_STEP_TOLERANCE_MS || at - ledger.updatedAt > LEDGER_STALE_MS)
      return null;
    const cache = await cacheWindow(ledger.cacheRequest, ledger.transcriptPath,
      ledger.sessionId ?? '', ledger.ordinaryEndedAt, at);
    return { kind: 'ledger', directory, ledger: { ...ledger, cache, cacheDeadline: cache?.deadline ?? null } };
  }
  // The launch a new one was opened over, while it is still the running one. A
  // build this release cannot read is never reached; a fault is thrown, as any
  // observer read fault is, and anything not live falls through to the caller.
  async function readPrevious(parent: string, manifest: z.infer<typeof ManifestSchema>,
    at: number): Promise<RawRead | null> {
    const previous = manifest.previous;
    if (!previous || !compatibleBuilds.has(previous.build)) return null;
    const directory = join(parent, previous.launchId);
    const file = await readLedger(directory, LedgerSchema);
    if (file.kind === 'torn') return { kind: 'torn', directory };
    return file.kind === 'value' ? running(directory, previous.launchId, file.value, at) : null;
  }
  // What reading a conversation's observer found. `none` means there is no
  // usable observer: none launched, an incompatible, closed or unsafe launch,
  // or a heartbeat older than a minute. Failing to read one is different and is
  // thrown, so nothing treats a busy or half-written file as proof that the
  // observer is gone (see readObserverFile).
  // Every caller's reading goes through here; `finish` gives it the form that
  // caller needs.
  async function readAs<T>(agentId: string, finish: (read: RawRead) => T,
    hasSetupFailed: (agentId: string) => boolean): Promise<T> {
    // Before touching any file, so a failed setup wins over an earlier launch
    // still on disk.
    if (hasSetupFailed(agentId)) return finish({ kind: 'setup' });
    const parent = agentDirectory(agentId);
    const manifest = await readManifest(files, parent);
    if (!manifest) return finish({ kind: 'none' });
    // One reading decides every launch considered, previous included.
    const at = now();
    const directory = join(parent, manifest.launchId);
    // A build this release cannot read is told apart raw, never validated with
    // its ledger format; only a launch that never wrote can defer to `previous`,
    // so without one its ledger is not read at all.
    if (!compatibleBuilds.has(manifest.build)) {
      if (!manifest.previous || !compatibleBuilds.has(manifest.previous.build)) return finish({ kind: 'none' });
      const newest = await readLedger(directory, RawLedgerSchema);
      if (newest.kind !== 'placeholder') return finish({ kind: 'none' });
      return finish(await readPrevious(parent, manifest, at) ?? { kind: 'none' });
    }
    const ledgerFile = await readLedger(directory, LedgerSchema);
    if (ledgerFile.kind === 'absent') return finish({ kind: 'none' });
    if (ledgerFile.kind === 'torn') return finish({ kind: 'torn', directory });
    // Launches from earlier releases recorded no preparation time; the
    // placeholder is written then and never touched until the observer writes.
    const preparedAt = manifest.preparedAt ?? ledgerFile.modifiedAt;
    const placeholder: RawRead = { kind: 'placeholder', directory, preparedAt };
    if (ledgerFile.kind === 'placeholder')
      return finish(await readPrevious(parent, manifest, at) ?? placeholder);
    const ledger = ledgerFile.value;
    // Prepared over a generation that has since closed, with no process writing
    // here after: Paseo has not started this launch, so it reads as prepared.
    if (ledger.launchId === manifest.launchId && ledger.closed &&
        typeof manifest.preparedOver === 'string' && ledger.generation === manifest.preparedOver)
      return finish(placeholder);
    return finish(await running(directory, manifest.launchId, ledger, at) ?? { kind: 'none' });
  }
  return { agentDirectory, readLedger, readAs };
}
