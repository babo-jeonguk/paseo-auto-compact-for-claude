import type { PluginSessionOpenRequest } from '@getpaseo/plugin/server';
import { createHash, randomUUID } from 'node:crypto';
import { join, delimiter, sep, dirname, basename } from 'node:path';
import { z } from 'zod';
import { observerAsset } from './observer-assets.generated';
import { filesystemErrorCode, missing, OBSERVER_FAULT, observerFaulted, ObserverFileFault, Refusal, samePreparation, unusableObserver, type NativeOperation,
  type Observation, type StoredOperation } from './model';
import type { Blocked } from '../shared/rpc';
import { CACHE_DEADLINE_MARGIN_MS, CLOCK_STEP_TOLERANCE_MS, OBSERVER_FILE_MAX_BYTES, QUERY_RESTARTED_REFUSAL,
  parseCheckedState, parseModFaults, parseObserverRequest,
  type ParsedObserverRequest } from '../shared/observer';
import { createCacheReader } from './cache';
import { isRecord } from '../shared/records';
import { Stopped } from './deadline';
import type { DurableWrites } from './durable';
import type { Files } from './files';
import type { CompactOutcome, LeftoverDecision } from './model';
import { createKeyedQueue } from '../shared/queue';
import { DAY_MS, MINUTE_MS } from '../shared/units';
import { failureOf, waitAll } from './group';
import { conversationSubject, SubjectFailure } from './report';
import type { ModFaultIntake } from './mod-faults';
import { dataLayout } from './data-layout';

const QUERY_RESTARTED_DETAIL = 'Claude query restarted before compaction ran';

const PreparedIdentitySchema = z.object({
  launchId: z.string(), generation: z.string(), sessionId: z.string().nullable(),
  revision: z.number().int(),
});
// The ledger and receipt as the server reads them; the observer's tests read
// every value the Mod writes with these.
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
export type Ledger = z.infer<typeof LedgerSchema> & { cache: Awaited<ReturnType<ReturnType<typeof createCacheReader>>>;
  cacheDeadline: number | null };
// What reading a conversation's observer found. `none`: no usable observer (no
// launch, an incompatible, closed or stale one, or no ledger yet); `setup`: the
// observer could not be set up when this instance last opened the session;
// `placeholder`: the ledger session open wrote, not yet replaced; `torn`: the
// ledger was caught mid-write. A real fault is thrown with its cause instead.
export type ObserverRead =
  | { kind: 'none' }
  | { kind: 'setup' }
  | { kind: 'placeholder'; directory: string; preparedAt: number }
  | { kind: 'torn'; directory: string }
  | { kind: 'ledger'; directory: string; ledger: Ledger };
// What an observation carries: the read, or the fault that read threw.
export type ObserverReading = ObserverRead | { kind: 'fault'; error: unknown };
// The one rule for "Claude is still working" in a ledger.
export const claudeWorking = (ledger: Pick<Ledger, 'activeTurns' | 'pendingInputs' | 'compact'>): boolean =>
  ledger.activeTurns.length > 0 || ledger.pendingInputs > 0 || ledger.compact?.status === 'running';
export const ReceiptSchema = z.object({
  id: z.string(), launchId: z.string(), generation: z.string(), sessionId: z.string().nullable(),
  revision: z.number().int(), status: z.enum(['completed', 'failed', 'unknown']),
  reason: z.string().nullable(), observedAt: z.number(),
  refusal: z.string().nullable().optional(),
  preparation: z.string().optional(),
  prepared: PreparedIdentitySchema.nullable().optional(),
});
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
const RawLedgerSchema = z.looseObject({});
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
  '5a63cf937b60c41787f011a1384a22e8cabb02a67249d86b17f22fa6c1f2afe6']);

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

// What reading one of the observer's files found. `placeholder` and `torn` are
// states normal operation produces; everything else that goes wrong is thrown
// with the cause that explains it.
type ObserverFile<T> =
  | { kind: 'absent' }
  | { kind: 'placeholder'; modifiedAt: number }
  | { kind: 'torn'; modifiedAt: number }
  | { kind: 'value'; value: T; modifiedAt: number };
type ObserverText = { kind: 'absent' } | { kind: 'text'; text: string; modifiedAt: number };
// A request as its retirement and recovery paths read it: absent, or one state
// the shared parser understands. A record it cannot read is a fault, thrown by
// readRequest, so no caller rewrites a request this release cannot understand.
type ObserverRequestRead = { kind: 'absent' } | Exclude<ParsedObserverRequest, { kind: 'unreadable' }>;
// The reader under every observer file: it applies the link, regular-file and
// size rules and wraps read faults, so each file type adds only its own format.
async function readObserverText(files: Files, path: string): Promise<ObserverText> {
  const unreadable = (cause: unknown, modifiedAt?: number) =>
    new ObserverFileFault("Claude observer file could not be read", path, { cause, modifiedAt });
  let info: Awaited<ReturnType<Files["lstat"]>>;
  try { info = await files.lstat(path); }
  catch (error) {
    if (missing(error)) return { kind: 'absent' };
    throw unreadable(error);
  }
  // From here the file's time is known, and every fault carries it.
  const modifiedAt = info.mtimeMs;
  // Nothing in normal operation makes a link or an oversized file of ours.
  if (!info.isFile() || info.isSymbolicLink())
    throw new ObserverFileFault("Claude observer file is not a regular file", path, { code: "not_a_file", modifiedAt });
  if (info.size > OBSERVER_FILE_MAX_BYTES)
    throw new ObserverFileFault(`Claude observer file is over ${OBSERVER_FILE_MAX_BYTES} bytes`, path,
      { code: "over_size_limit", modifiedAt });
  let text: string;
  try { text = await files.readFile(path, 'utf8'); }
  catch (error) {
    if (missing(error)) return { kind: 'absent' };
    throw unreadable(error, modifiedAt);
  }
  return { kind: 'text', text, modifiedAt };
}
// The one reader of the observer's JSON files. A fault keeps its cause so
// nothing treats a permission error, a schema drift or a defect as "not written
// yet", and names the file it concerns. `onValue` runs on any non-empty record
// before the schema check, so a ledger's diagnostics are decoded even when its
// core fails this release's schema.
async function readObserverFile<S extends z.ZodType>(files: Files, path: string, schema: S,
  { inPlace, placeholder, onValue }: { inPlace: boolean; placeholder: boolean;
    onValue?: (value: Record<string, unknown>) => void }): Promise<ObserverFile<z.output<S>>> {
  const file = await readObserverText(files, path);
  if (file.kind === 'absent') return { kind: 'absent' };
  const { text, modifiedAt } = file;
  const unreadable = (cause: unknown) =>
    new ObserverFileFault("Claude observer file could not be read", path, { cause, modifiedAt });
  let raw: unknown;
  try { raw = JSON.parse(text); }
  catch (error) {
    // A file the Mod rewrites in place can be caught mid-write; the others are
    // replaced whole, so a parse error there is a real fault.
    if (inPlace && error instanceof SyntaxError) return { kind: 'torn', modifiedAt };
    throw unreadable(error);
  }
  if (isRecord(raw)) {
    if (Object.keys(raw).length > 0) onValue?.(raw);
    else if (placeholder) return { kind: 'placeholder', modifiedAt };
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw unreadable(parsed.error);
  return { kind: 'value', value: parsed.data, modifiedAt };
}
// A request file as its retirement paths read it, through the shared parser.
// The parser's own `unreadable` becomes the file's fault, with the parser's
// SyntaxError or InvalidObserverRequest as its cause.
async function readRequest(files: Files, path: string): Promise<ObserverRequestRead> {
  const file = await readObserverText(files, path);
  if (file.kind === 'absent') return { kind: 'absent' };
  const parsed = parseObserverRequest(file.text);
  if (parsed.kind === 'unreadable')
    throw new ObserverFileFault('Claude observer request could not be read', path,
      { cause: parsed.error, modifiedAt: file.modifiedAt });
  return parsed;
}
// The one reader of a conversation's current.json. It returns the manifest or
// nothing when there is none; a fault is thrown, never read as absence.
async function readManifest(files: Files, parent: string): Promise<z.infer<typeof ManifestSchema> | null> {
  const file = await readObserverFile(files, join(parent, 'current.json'), ManifestSchema,
    { inPlace: false, placeholder: false });
  return file.kind === 'value' ? file.value : null;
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
  const cacheWindow = createCacheReader(options.files);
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
  const receiptName = (id: string) => encodeURIComponent(id) + '.json';
  const receiptPath = (agentId: string, id: string) => join(agentDirectory(agentId), 'receipts', receiptName(id));
  async function receiptDirectory(parent: string) {
    // Never traverse a linked agent/receipt directory during cleanup.
    for (const path of [base, parent, join(parent, 'receipts')]) {
      try {
        const info = await files.lstat(path);
        if (!info.isDirectory() || info.isSymbolicLink())
          throw new ObserverFileFault('Unsafe observer receipt directory', path, { code: 'not_a_directory' });
      } catch (error) {
        if (missing(error)) return null;
        throw error;
      }
    }
    return join(parent, 'receipts');
  }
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
      const recorded = await readObserverFile(files, join(directory, '..', 'receipts', receiptName(id)), ReceiptSchema,
        { inPlace: true, placeholder: true });
      consumed ||= recorded.kind === 'value' && recorded.value.id === id &&
        samePreparation(recorded.value.preparation, preparation);
    } catch (error) { failures.push(error); }
    return { status: consumed ? 'settled' : 'cancelled', failures };
  }
  // A ledger of the launch in `directory` whose process is running: written by
  // that launch, not closed, and refreshed within the last minute. It is read
  // with its cache window; anything else is null.
  async function running(directory: string, launchId: string, ledger: z.output<typeof LedgerSchema>,
    at: number): Promise<ObserverRead | null> {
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
    at: number): Promise<ObserverRead | null> {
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
  async function read(agentId: string): Promise<ObserverRead> {
    // Before touching any file, so a failed setup wins over an earlier launch
    // still on disk.
    if (setupFailed.has(agentId)) return { kind: 'setup' };
    const parent = agentDirectory(agentId);
    const manifest = await readManifest(files, parent);
    if (!manifest) return { kind: 'none' };
    // One reading decides every launch considered, previous included.
    const at = now();
    const directory = join(parent, manifest.launchId);
    // A build this release cannot read is told apart raw, never validated with
    // its ledger format; only a launch that never wrote can defer to `previous`,
    // so without one its ledger is not read at all.
    if (!compatibleBuilds.has(manifest.build)) {
      if (!manifest.previous || !compatibleBuilds.has(manifest.previous.build)) return { kind: 'none' };
      const newest = await readLedger(directory, RawLedgerSchema);
      if (newest.kind !== 'placeholder') return { kind: 'none' };
      return await readPrevious(parent, manifest, at) ?? { kind: 'none' as const };
    }
    const ledgerFile = await readLedger(directory, LedgerSchema);
    if (ledgerFile.kind === 'absent') return { kind: 'none' };
    if (ledgerFile.kind === 'torn') return { kind: 'torn', directory };
    // Launches from earlier releases recorded no preparation time; the
    // placeholder is written then and never touched until the observer writes.
    const preparedAt = manifest.preparedAt ?? ledgerFile.modifiedAt;
    const placeholder: ObserverRead = { kind: 'placeholder', directory, preparedAt };
    if (ledgerFile.kind === 'placeholder')
      return await readPrevious(parent, manifest, at) ?? placeholder;
    const ledger = ledgerFile.value;
    // Prepared over a generation that has since closed, with no process writing
    // here after: Paseo has not started this launch, so it reads as prepared.
    if (ledger.launchId === manifest.launchId && ledger.closed &&
        typeof manifest.preparedOver === 'string' && ledger.generation === manifest.preparedOver)
      return placeholder;
    return await running(directory, manifest.launchId, ledger, at) ?? { kind: 'none' };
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
  function reason(ledger: Ledger | undefined, agent: Observation, at: number, dueAt?: number): Blocked | null {
    if (!ledger || ledger.sessionId !== agent.sessionId)
      return { reason: 'observer_missing', detail: 'Claude observer unavailable; start a new conversation session' };
    if (claudeWorking(ledger)) return { reason: 'claude_working', detail: 'Claude is still working' };
    if (ledger.cacheDeadline === null) return { reason: 'waiting_for_reply', detail: 'Waiting for an ordinary reply' };
    const cutoff = ledger.cacheDeadline - CACHE_DEADLINE_MARGIN_MS;
    if (at >= cutoff) return { reason: 'cache_window_passed', detail: 'Cache window passed' };
    if ((dueAt ?? at) >= cutoff) return { reason: 'idle_delay_exceeds_cache',
      detail: `Idle delay exceeds the ${ledger.cache?.ttlMinutes}-minute cache window (${ledger.cache?.source})` };
    return null;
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
  async function cancel(operation: { directory: string; id: string; preparation?: string }, sent = true) {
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
          // Before anything is created: a link here would make the observer
          // write through it, so the open fails alone. A missing or non-folder
          // path falls through to mkdir, whose failure is the open's alone.
          for (const path of [base, parent, join(parent, 'receipts')]) {
            try {
              if ((await files.lstat(path)).isSymbolicLink())
                throw new ObserverFileFault('Unsafe observer folder', path, { code: 'not_a_directory' });
            } catch (error) {
              if (error instanceof ObserverFileFault) throw error;
              const code = filesystemErrorCode(error);
              if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
            }
          }
          const receipts = join(parent, 'receipts');
          await files.mkdir(receipts, { recursive: true, mode: 0o700 });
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
    read,
    async removeReceipt(agentId: string, operationId: string) {
      const directory = await receiptDirectory(agentDirectory(agentId));
      if (directory) await files.rm(join(directory, receiptName(operationId)), { force: true });
    },
    async sweepReceipts(retained: readonly StoredOperation[], cutoff: number) {
      // Retained records protect even empty/partial receipts and old pending
      // work. This also finds receipts orphaned before the native checkpoint,
      // or recreated by a late save from an already-open older observer.
      const protectedFiles = new Set(retained.map(operation => receiptPath(operation.agentId, operation.id)));
      const parents = await files.readdir(base, { withFileTypes: true }).catch((error: unknown) => {
        if (missing(error)) return [];
        throw error;
      });
      // A fault (a link, an oversized or unreadable file) is collected so the
      // other orphans still go; the sweep hands every failure over at its end.
      const failures: unknown[] = [];
      let removed = 0;
      sweep: for (const parent of parents) {
        if (!parent.isDirectory() || !/^[a-f0-9]{64}$/.test(parent.name)) continue;
        // A folder that cannot be checked or listed is delivered like a
        // receipt that cannot be read, and the other folders are still swept.
        let directory: string | null, names: string[];
        try {
          directory = await receiptDirectory(join(base, parent.name));
          if (!directory) continue;
          names = await files.readdir(directory);
        } catch (error) { failures.push(error); continue; }
        for (const name of names) {
          if (!name.endsWith('.json')) continue;
          const path = join(directory, name);
          if (protectedFiles.has(path)) continue;
          let receipt;
          try { receipt = await readObserverFile(files, path, ReceiptSchema, { inPlace: true, placeholder: true }); }
          catch (error) { failures.push(error); continue; }
          // A placeholder, torn or misnamed receipt has only its file's time.
          const timestamp = receipt.kind === 'value' && receiptName(receipt.value.id) === name
            ? receipt.value.observedAt : receipt.kind === 'absent' ? null : receipt.modifiedAt;
          if (timestamp === null || timestamp > cutoff) continue;
          try { await files.rm(path, { force: true }); }
          catch (error) {
            if (!missing(error)) failures.push(error);
            continue;
          }
          // At most this many removals per pass; the next pass goes on.
          if (++removed >= 100) break sweep;
        }
      }
      if (failures.length) throw failureOf(failures);
    },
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
            if (!launch.isDirectory() || launch.name === 'receipts' || launch.name === active ||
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
      return reason(current?.kind === 'ledger' ? current.ledger : undefined, agent, now(), dueAt);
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
        const current = await read(agent.agentId);
        const unusable = unusableObserver(current);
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
        if (requireCache) { const blocked = reason(ledger, agent, at); if (blocked) throw new Refusal(blocked.detail, blocked.reason); }
        const request = { id, preparation, launchId: ledger.launchId, generation: ledger.generation,
          sessionId: ledger.sessionId, revision: ledger.revision, preparedAt: at, expiresAt,
          requireCache, cacheDeadline: ledger.cacheDeadline, clockEpoch: ledger.clockEpoch, status: 'prepared' };
        const receipts = join(key, 'receipts');
        const path = join(directory, 'request.json');
        await writes.run(async () => {
          await files.mkdir(receipts, { recursive: true, mode: 0o700 });
          // Pre-create the file for the Mod filesystem capability. Never erase a receipt.
          await files.writeFile(receiptPath(agent.agentId, id), '{}', { mode: 0o600, flag: 'wx' })
            .catch(error => { if (filesystemErrorCode(error) !== 'EEXIST') throw error; });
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
      const file = await readObserverFile(files, receiptPath(agentId, operation.id), ReceiptSchema,
        { inPlace: true, placeholder: true });
      // Absent, not yet written, or caught mid-write: no answer yet.
      if (file.kind !== 'value') return null;
      const matched = matchNativeRecord(file.value, operation);
      return matched ? { ...matched, observedAt: file.value.observedAt } : null;
    },
    async result(agentId: string, operation: NativeOperation) {
      const current = await read(agentId);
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
    cancel,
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
