import { join } from "node:path";
import { z } from "zod";
import { BLOCKED_REASONS, CompactOperationSchema, StatusSchema, type Blocked, type ConversationAccess,
  type CompactReason, type CompactTarget, type Row } from "../../shared/rpc";
import { observationEndBy, type Pending } from "../runtime/deadline";
import type { AccountDenied } from "../runtime/report";
import { identityFields } from "./operation-identity";

export type Status = Row["status"];
export type CacheWindow = NonNullable<Row["cache"]>;
// What the running observer says of Claude's activity, as facts a decision can
// use without knowing the ledger they were read from.
export interface NativeFacts {
  // The launch that is running, which need not be the newest one prepared.
  launch: string;
  // The Claude session the observer sees; the host may name another.
  session: string | null;
  working: boolean;
  // Input waiting for Claude, which a turn in progress does not rule out.
  hasInput: boolean;
  // When Claude's last reply ended, while waiting input is the only work left.
  inputOnlySince: number | null;
  // The activity an ordinary reply or a compaction accounts for; null once
  // newer activity has begun.
  activityKey: string | null;
  // When the last ordinary reply ended.
  endedAt: number | null;
  cache: CacheWindow | null;
}
// What reading a conversation's observer found. `none`: no usable observer (no
// launch, an incompatible, closed or stale one, or no ledger yet); `setup`: the
// observer could not be set up when this instance last opened the session;
// `placeholder`: the ledger session open wrote, not yet replaced; `torn`: the
// ledger was caught mid-write; `fault`: the read failed, with its error.
export type ObserverReading =
  | { kind: "none" }
  | { kind: "setup" }
  | { kind: "torn"; directory: string }
  | { kind: "placeholder"; preparedAt: number }
  | { kind: "live"; facts: NativeFacts }
  | { kind: "fault"; error: unknown };
export interface Observation {
  agentId: string;
  title: string | null;
  workspace: string;
  provider: string;
  revision: string | null;
  tokens: number | null;
  eligible: boolean;
  idle: boolean;
  busyReason?: Row['busyReason'];
  inputIdleSince?: number | null;
  sessionId: string | null;
  activityKey?: string | null;
  observedEndedAt?: number | null;
  cache?: CacheWindow | null;
  // What reading the conversation's observer found, a real fault included (see
  // ObserverReading); absent where no observer is read.
  observer?: ObserverReading;
  // The running observer is not the one this plugin instance last opened the
  // session with: an earlier instance opened it, or an observer update awaits
  // Paseo's reopen. Until a message has Paseo open the session for this
  // instance, and any reopen is done, nothing is compacted there.
  resumeRequired?: boolean;
}
// Schemas are the one definition of stored records; the store validates with
// them and the types below are inferred from them.
export const JobSchema = z.object({
  agentId: z.string(),
  revision: z.string(),
  endedAt: z.number(),
  status: StatusSchema,
  detail: z.string(),
  // The BlockedReason of a blocked reservation, read as a plain string so a
  // code from a newer release still reads after a rollback (knownBlockedReason).
  blockedReason: z.string().optional(),
  attemptedAt: z.number().optional(),
  operationId: z.string().optional(),
  skip: z.object({ id: z.string().min(1), dueAt: z.number(), sessionId: z.string().min(1) }).optional(),
  // Why a skipped reservation was skipped, one of SKIP_CAUSES read as a plain
  // string (knownSkipCause). Absent from earlier releases' records.
  skipCause: z.string().optional(),
  activityKey: z.string().optional(),
  sessionId: z.string().optional(),
});
export type Job = z.infer<typeof JobSchema>;
// A reservation that has ended: the due pass no longer inspects or sends for it.
export function terminal(job: Job): boolean {
  return ["expired", "skipped", "completed", "failed", "unknown"].includes(job.status);
}
export const NativeOperationSchema = z.object({ id: z.string(), launchId: z.string(), generation: z.string(),
  sessionId: z.string().nullable(), revision: z.number().int(),
  // Which preparation of the native request was sent against; absent from
  // evidence earlier releases recorded.
  preparation: z.string().optional() });
export type NativeOperation = z.infer<typeof NativeOperationSchema>;
export const OperationEvidenceSchema = z.object({
  native: NativeOperationSchema.optional(),
  dispatchStartedAt: z.number().optional(),
  turnId: z.string().optional(),
  boundary: z.boolean().optional(),
  invalidated: z.boolean().optional(),
});
export type OperationEvidence = z.infer<typeof OperationEvidenceSchema>;
// Evidence an attempt saves as it goes. The dispatch marker's time is never
// part of it: only the worker writes it, when it admits the marker.
export type AttemptEvidence = Omit<OperationEvidence, "dispatchStartedAt">;
export interface ExecutionContext {
  id: string;
  // The dispatch marker must be admitted by this time (see server/runtime/deadline.ts).
  sendBy: number;
  // Admits the dispatch marker and stamps its time in one state transaction,
  // saving `evidence` with it. Refused when the
  // worker no longer holds the request, the request is already marked, its
  // send deadline has passed, or `abandoned` was aborted before the
  // transaction ran.
  // Resolves with the observation deadline of the record it marked.
  dispatch(evidence: AttemptEvidence, abandoned: AbortSignal, admitUntil: number): Promise<number>;
  checkpoint(evidence: AttemptEvidence): Promise<void>;
  // Whether the worker that started the attempt still holds it at `at`, the
  // time of the gate that asks, so one gate decides on one time.
  current(at: number): boolean;
  // Elapsed end of the sender's authority. Observation outlasts it.
  sendUntil(): number;
  // Told once the send has answered, or the wait on it has ended; `refused` is
  // Paseo's refusal of the sender. Paseo can refuse the answer to a send it
  // made, so the attempt goes on observing all the same.
  submitted(refused?: AccountDenied): void;
  // The owners of the attempt's late and cleanup faults: the worker run that
  // started the attempt. `fault` takes a fault the attempt's work meets after
  // a wait on it ended, which can explain why the attempt failed;
  // `cleanupFault` a failure of the attempt's cleanup, which never does.
  fault(error: unknown): void;
  cleanupFault(error: unknown): void;
}
// "failed" never says whether anything was sent; the persisted dispatch marker does.
// `reason` says why by code; `detail` is wording for the log only.
export type CompactOutcome = { status: "completed" | "failed" | "unknown"; reason: CompactReason; detail: string };
// One source of recovery evidence, read within the operation worker's shared
// inspection window. The worker owns read faults. An unavailable source is null.
export type InspectionRead = <T>(work: () => Pending<T>) => Promise<T | null>;
// A condition that makes sending wrong, not a fault: the attempt ends without
// retry. Any other error before the dispatch marker is a fault, retried until
// the send deadline. The worker alone makes this distinction.
// Each refusal says which condition it is by its `code`, so nothing tells
// refusals apart by their wording; its message is for the log, and the public
// reason is its code (refusalReason).
export const REFUSAL_CODES = [...BLOCKED_REASONS, "compaction_running", "session_unavailable", "session_unidentified",
  "session_busy", "session_ineligible", "session_changed", "reservation_cancelled", "observer_unavailable",
  "observer_other_session", "observer_not_set_up", "access_denied"] as const;
export type RefusalCode = typeof REFUSAL_CODES[number];
// The public reason a refusal gives (Compact now's blocked reason, a finished
// operation's result reason): the one translation of the refusal vocabulary.
// Every member is named here, so a new refusal code cannot go untranslated.
export function refusalReason(code: RefusalCode): CompactReason {
  switch (code) {
    case "compaction_running":
    case "session_busy":
    case "claude_working":
      return "conversation_busy";
    case "session_unavailable":
    case "session_unidentified":
    case "session_ineligible":
    case "access_denied":
      return "conversation_unavailable";
    case "session_changed":
      return "conversation_changed";
    case "resume_required":
      return "resume_required";
    case "settings_unreadable":
      return "settings_unreadable";
    case "observer_unreadable":
    case "observer_starting":
      return "observer_unreadable";
    case "observer_unavailable":
    case "observer_other_session":
    case "observer_not_set_up":
    case "observer_missing":
    case "observer_fault":
      return "observer_fault";
    case "reservation_cancelled":
    case "policy_changed":
    case "cache_window_passed":
    case "idle_delay_exceeds_cache":
    case "waiting_for_reply":
    case "waiting_for_turn":
    case "context_usage_unknown":
      return "automation_changed";
  }
}
export class Refusal extends Error {
  readonly code: RefusalCode;
  constructor(message: string, code: RefusalCode) {
    super(message);
    this.code = code;
  }
}
// A file or folder that is not there is the same as one with nothing to do;
// any other error is a failure worth reporting.
export const missing = (error: unknown): boolean => filesystemErrorCode(error) === "ENOENT";
// The file system codes the server acts on: a path that is not there, one
// whose parent is not a folder, and a file that already exists. Every other
// error is null, which its caller treats as a fault.
export type FilesystemCode = "ENOENT" | "ENOTDIR" | "EEXIST";
export function filesystemErrorCode(error: unknown): FilesystemCode | null {
  if (!(error instanceof Error) || !("code" in error)) return null;
  const { code } = error;
  return code === "ENOENT" || code === "ENOTDIR" || code === "EEXIST" ? code : null;
}
// A file or folder of the observer's that cannot be used as one, which `path`
// names. Each fault says which condition it is: by the underlying error it
// keeps as its cause, or, when there is none, by its own `code`. So two kinds
// at one path are two causes. `modifiedAt` is the file's time when it was read
// before the fault, so nothing asks the file system for it again.
export type ObserverFileFaultCode = "not_a_file" | "not_a_directory" | "over_size_limit" | "mid_write";
type ObserverFileFaultOptions = ({ cause: unknown; code?: never } | { code: ObserverFileFaultCode; cause?: never }) &
  { modifiedAt?: number };
export class ObserverFileFault extends Error {
  readonly path: string;
  // Declared, not defined, so a fault with a cause has no `code` of its own and
  // its cause's code is the one found.
  declare readonly code?: ObserverFileFaultCode;
  declare readonly modifiedAt?: number;
  constructor(message: string, path: string, options: ObserverFileFaultOptions) {
    super(message, "cause" in options ? { cause: options.cause } : undefined);
    this.path = path;
    if (options.code !== undefined) this.code = options.code;
    if (options.modifiedAt !== undefined) this.modifiedAt = options.modifiedAt;
  }
}

// The one rule for an observer reading nothing may act on, with why: a torn
// read or a fault is a fault to retry (the fault itself, so its cause is
// kept), and an observer that could not be set up is a refusal.
export function unusableObserver(reading: ObserverReading | undefined): { error: unknown } | null {
  if (reading?.kind === "torn")
    return { error: new ObserverFileFault("Claude observer could not be read mid-write",
      join(reading.directory, "ledger.json"), { code: "mid_write" }) };
  if (reading?.kind === "fault") return { error: reading.error };
  if (reading?.kind === "setup") return { error: new Refusal("Claude observer could not be set up in this session; reopen it", "observer_not_set_up") };
  return null;
}
// An observer whose read failed or that could not be set up: the status it shows.
export const observerFaulted = (reading: ObserverReading | undefined) =>
  reading?.kind === "fault" || reading?.kind === "setup";
export const OBSERVER_FAULT: Blocked = { reason: "observer_fault", detail: "Claude observer cannot read this session’s activity" };

// Dispatch never acts on an observation whose observer could not be read.
export function readable<T extends Observation | null>(agent: T): T {
  const unusable = unusableObserver(agent?.observer);
  if (unusable) throw unusable.error;
  return agent;
}

// A record and a request or evidence belong to the same preparation unless both
// name a preparation and the two differ. A record or evidence naming none, from
// an earlier release or a rollback, is matched by the operation ID alone.
export function samePreparation(recordPreparation: string | undefined, attribution: string | undefined) {
  return recordPreparation === undefined || attribution === undefined ||
    recordPreparation === attribution;
}

export const targetOf = (agent: Pick<Observation, "sessionId" | "activityKey">): CompactTarget =>
  ({ sessionId: agent.sessionId, activityKey: agent.activityKey ?? null });
// The one test that a conversation is still exactly the one work was accepted
// for: same host revision, Claude session and native activity.
export const unchanged = (expected: { revision: string | null; target: CompactTarget }, agent: Observation) =>
  expected.revision === agent.revision && expected.target.sessionId === agent.sessionId &&
  expected.target.activityKey === (agent.activityKey ?? null);
export const StoredOperationSchema = CompactOperationSchema.extend({
  ...identityFields,
  // The dispatch marker must be written by this time (see server/runtime/deadline.ts).
  sendBy: z.number().optional(),
  deliveryExpiresAt: z.number().optional(),
  reservationEndedAt: z.number().optional(),
  attempt: z.number().int().nonnegative().optional(),
  nextAttemptAt: z.number().optional(),
  // The worker that claimed it last; checkpoints from any earlier worker fail.
  owner: z.string().optional(),
  evidence: OperationEvidenceSchema.optional(),
});
export type StoredOperation = z.infer<typeof StoredOperationSchema>;
// An operation stored without a send deadline, an older record, has already
// passed it.
export const sendByOf = (operation: Pick<StoredOperation, "sendBy">): number =>
  operation.sendBy ?? 0;
// The deadline that applies to the operation's current phase.
export const deadlineOf = (operation: Pick<StoredOperation, "sendBy" | "evidence">): number =>
  operation.evidence?.dispatchStartedAt !== undefined
    ? observationEndBy(operation.evidence.dispatchStartedAt)
    : sendByOf(operation);
// Version 1 with additive fields: v1.0.2 drops what it does not know and keeps
// working. Bump the version only for a change older readers would misread.
export interface State {
  version: 1;
  disabled: string[];
  jobs: Job[];
  operations: StoredOperation[];
}
export interface StateStore {
  read(): Promise<State>;
  write(state: State): Promise<void>;
}
// A native request an earlier plugin instance left prepared, and what to do
// with it: null keeps it, otherwise it is retired as sent or unsent.
export type LeftoverRequest = { id: string; preparation?: string };
export type LeftoverDecision = (request: LeftoverRequest) => { sent: boolean } | null;
export interface DispatchGuard {
  expiresAt: number;
  allowed(): Promise<boolean>;
}
// The conversation reads, on whichever connection they were made for.
export interface Conversations {
  // Pages the host's agent listing and hands each listed agent's observation to
  // `observe` synchronously, to start it within its own time limit. Each
  // observation names the part it is reading. Resolves once every page is
  // read; rejects if the config read or a listing page fails. Each observation
  // settles on its own, so one slow or failing read does not hide the others.
  // Once the wait on the listing is over, no page is asked for and no
  // observation starts.
  list(observe: (agentId: string, start: () => Pending<Observation>) => void): Pending<void>;
  refresh(agentId: string): Pending<Observation | null>;
}
// What one attempt of a request has read beside Paseo's answer. A later answer
// within the attempt is observed with the same reads, and only what they lack is
// read then.
export interface Gathered {
  providers?: Promise<Record<string, unknown>>;
  reading?: Promise<ObserverReading>;
  queued?: Promise<boolean>;
}
// The conversation as Paseo answered it once.
export interface Reached {
  // Whether Paseo has ended its session, whatever else is true of it: nothing
  // may be changed or compacted there.
  readonly closed: boolean;
  // Its observation from this answer; the conversation is not asked for again.
  observe(gathered: Gathered): Pending<Observation>;
  // Whether it is a closed conversation the plugin shows, and so may tell the
  // history of.
  shown(gathered: Gathered): Pending<boolean>;
}
// What the account behind a request may do. Absent where every request has the
// plugin's one connection, which says nothing about an account.
export interface Authority extends ConversationAccess {
  // Independent reads to confirm that the account can reach this conversation and,
  // for `write`, still lets it write. The first gives the conversation it reached.
  checks(agentId: string, need: "read" | "write"): readonly (() => Pending<Reached | void>)[];
}
// What a request does on the connection of the account that made it, valid only
// until the request is answered. Manual work is sent through nothing else, so
// it cannot outlive its caller's authority. `compact`, like `automatic` below,
// returns an outcome only once the dispatch marker is written. Before it they
// throw: a Refusal when a reading shows sending would be wrong, anything else
// when it could not be checked.
export interface CallerGateway extends Conversations {
  // The conversation with exactly this ID as Paseo answers now, before anything
  // else is read of it; null when there is none.
  reach(agentId: string): Pending<Reached | null>;
  readonly authority?: Authority;
  // The providers that run Claude. Each call it takes is waited on through
  // `read`, so one that never answers does not hide how the other failed.
  providers(read: <T>(call: () => Pending<T>) => Promise<T>): Promise<{ id: string; label: string }[]>;
  compact(
    agentId: string,
    expected: Observation | undefined,
    execution: ExecutionContext
  ): Promise<CompactOutcome>;
}
// The plugin's own connection: observation, automatic work and recovery.
export interface Gateway extends Conversations {
  /** Automatic dispatch observes native activity; TTL may use the disclosed default. */
  readiness?: (expected: Observation, dueAt?: number) => Blocked | null;
  automatic: (
    expected: Observation,
    guard: DispatchGuard | undefined,
    execution: ExecutionContext
  ) => Promise<CompactOutcome>;
  inspect?: (operation: StoredOperation, read: InspectionRead) => Promise<CompactOutcome | null>;
  /** Retire a finished operation's native request; best effort. */
  release?: (operation: StoredOperation) => Promise<void>;
  /** Retire native requests an earlier plugin instance left prepared, as `decide` says; rejects with every
   * conversation's failure once all have been tried. */
  recover?: (decide: LeftoverDecision) => Promise<void>;
}
