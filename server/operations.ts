import { createHash, randomUUID } from "node:crypto";
import { finishedState, operationRowStatus, operationPending, type CompactOperation, type CompactReason,
  type CompactTarget, type ResultCode } from "../shared/rpc";
import { Refusal, readable, refusalReason, samePreparation, unchanged, type AttemptEvidence, type CompactOutcome,
  type ExecutionContext, type Gateway, type InspectionRead, type LeftoverRequest, type Observation,
  type OperationEvidence, type State, type StateStore, type StoredOperation } from "./model";
import type { Settings } from "../shared/settings";
import { SECOND_MS } from "../shared/units";
import { createLifetime, deadlineOf, INSPECT_TIMEOUT_MS, local, LocalTimeout, mapped, pending, readWithin,
  sendByOf, Stopped, waitEnded, WindowEnded, type Pending, type Timers } from "./deadline";
import { waitAll } from "./group";
import { automaticBlock } from "./policy";
import { causesOf, operationSubject, type Reporter } from "./report";

export function inputFingerprint(agentId: string, revision: string, target?: CompactTarget) {
  // Preserve omitted legacy target as part of caller intent. Never re-fingerprint
  // using a refreshed session when the caller retries a lost acknowledgement.
  return createHash("sha256").update(JSON.stringify([
    "manual", agentId, revision, target ? [target.sessionId, target.activityKey] : null,
  ])).digest("hex");
}

export function publicOperation(operation: StoredOperation): CompactOperation {
  const { id, agentId, revision, target, kind, state, createdAt, updatedAt, result } = operation;
  return { id, agentId, revision, target, kind, state, createdAt, updatedAt, result };
}

export function sameActivity(operation: Pick<CompactOperation, "agentId" | "revision" | "target">, agent: {
  agentId: string; revision: string | null; sessionId: string | null; activityKey?: string | null;
}) {
  if (operation.agentId !== agent.agentId) return false;
  // Missing legacy identities are conservative: retain the old revision guard.
  if (operation.target.sessionId && operation.target.sessionId !== agent.sessionId) return false;
  return operation.target.activityKey && agent.activityKey
    ? operation.target.activityKey === agent.activityKey
    : operation.revision === agent.revision;
}

// Only an expired request, or a failure without the persisted dispatch marker,
// proves that nothing was sent. Legacy history never recorded the marker.
// The plugin's settings could not be read before sending: a fault the worker
// retries until the send deadline.
export class SettingsUnavailable extends Error {
  override readonly name = "SettingsUnavailable";
  constructor() { super("Compact settings could not be read"); }
}
// A checkpoint from a worker that no longer holds `operationId`, or whose
// phase deadline has passed: its evidence is not saved.
export class OwnershipExpired extends Error {
  override readonly name = "OwnershipExpired";
  readonly operationId: string;
  constructor(operationId: string) {
    super("Compaction worker ownership expired");
    this.operationId = operationId;
  }
}
// The backoff before a request's next attempt, by the attempt that failed. Its
// jitter is read from the request and attempt, so one request's retry is the
// same every time, while requests whose faults began together do not all retry
// at once.
export function retryDelay(operationId: string, attempt: number): number {
  const jitter = createHash("sha256").update(`${operationId}:${attempt}`).digest()
    .readUInt32BE(0) % RETRY_JITTER_MS;
  return Math.min(RETRY_BASE_MS * 2 ** Math.max(0, attempt - 1) + jitter, MAX_RETRY_DELAY_MS);
}
export const mayHaveSent = (operation: StoredOperation) => operation.kind === "legacy" ||
  !(operation.state === "expired" || (operation.state === "failed" && operation.evidence?.dispatchStartedAt === undefined));

export function leftoverRetirement(request: LeftoverRequest, operation: StoredOperation | undefined): { sent: boolean } | null {
  // An operation no longer retained ended at least the retention period ago.
  if (!operation) return { sent: false };
  if (operationPending(operation)) {
    // Pending without the dispatch marker: the earlier instance never sent it,
    // and a retry prepares a fresh request.
    if (operation.evidence?.dispatchStartedAt === undefined) return { sent: false };
    // Possibly sent and still observed with the same preparation: the observer
    // needs the request to attribute its outcome. A side naming no preparation,
    // from an earlier release, is matched by the operation.
    const native = operation.evidence.native?.preparation;
    return samePreparation(request.preparation, native) ? null : { sent: true };
  }
  // Finished: retired as the worker's release would, sent once the marker exists.
  return { sent: operation.evidence?.dispatchStartedAt !== undefined };
}

// Jobs keep the fields v1.0.2 reads, so a rollback neither replays an attempted
// reservation nor blocks a retry of one that sent nothing. The scheduler applies
// this to every state it writes; nothing else writes these job fields.
export function syncJobs(state: State) {
  for (const job of state.jobs) {
    const operation = job.operationId ? state.operations.find(entry => entry.id === job.operationId) : undefined;
    if (!operation) continue;
    job.status = operationRowStatus(operation);
    job.detail = operation.result?.message ?? "Compaction requested; waiting for completed compaction boundary";
    if (mayHaveSent(operation)) job.attemptedAt ??= operation.createdAt;
    else delete job.attemptedAt;
  }
  return state;
}

// Retries of a fault before the marker; the send deadline bounds how many.
const MAX_RETRY_DELAY_MS = 30 * SECOND_MS;
// The first retry waits a second, doubling with each attempt.
const RETRY_BASE_MS = SECOND_MS;
// Spreads requests whose faults began together, such as several conversations
// after one outage, by up to half a second, as the random value did.
const RETRY_JITTER_MS = 500;

type Ending = CompactOutcome | "expired";
function resultOf(ending: Ending, dispatched: boolean): { code: ResultCode; message: string; reason: CompactReason } {
  if (ending === "expired")
    return { code: "expired_before_dispatch", message: "Compaction request expired before dispatch", reason: "expired" };
  const code = ending.status === "completed" ? "completed" : ending.status === "unknown" ? "unknown"
    : dispatched ? "failed_after_dispatch" : "failed_before_dispatch";
  return { code, message: ending.detail, reason: ending.reason };
}
const stateOf = (ending: Ending): StoredOperation["state"] =>
  finishedState(ending === "expired" ? "expired" : ending.status);

export function recoverOperations(state: State, now: number) {
  for (const operation of state.operations) {
    if (!operationPending(operation)) continue;
    operation.state = operation.evidence?.dispatchStartedAt !== undefined ? "observing" : "requested";
    delete operation.owner;
    operation.updatedAt = now;
  }
}

// A record's evidence with what an attempt found: the stored evidence, then the
// attempt's, with invalidation either already holds. The dispatch marker's
// time is never what an attempt brings: the stored one is kept, or its
// absence, and only dispatch's own transaction ever sets it.
function merge(stored: StoredOperation["evidence"], incoming: AttemptEvidence): OperationEvidence {
  const merged: OperationEvidence = { ...stored, ...incoming,
    invalidated: !!stored?.invalidated || !!incoming.invalidated };
  if (incoming.boundary === false && incoming.turnId === undefined) delete merged.turnId;
  if (stored?.dispatchStartedAt === undefined) delete merged.dispatchStartedAt;
  else merged.dispatchStartedAt = stored.dispatchStartedAt;
  return merged;
}

// This module owns execution/recovery; the scheduler supplies its one state
// transaction queue, so claims, checkpoints and completions of concurrent
// conversations cannot race.
export function createOperationWorker(options: {
  store: StateStore;
  update<T>(change: (state: State) => T): Promise<T>;
  gateway: Gateway;
  settings(): Promise<Settings | null>;
  now(): number;
  timers: Timers;
  reporter: Reporter;
}) {
  const { store, gateway, settings, now, timers } = options;
  const owner = randomUUID();
  // A failure about one request names that operation; one about this worker's
  // shared work (its lifetime, a retry pass, the scan of pending work) names
  // "operations". A stopped worker's run can still meet a fault of work it
  // already issued; the reporter keeps the stop itself quiet.
  const reportOperation = (id: string, error: unknown) => options.reporter.report(operationSubject(id), error);
  const reportShared = (error: unknown) => options.reporter.report("operations", error);
  // The worker's one lifetime, which stop() ends. Every await of a run waits on
  // it — reads, state transactions, the dispatch call — as the gateway's waits
  // take the gateway's signal, and a read starts only while it lasts. Every
  // side effect (a state write, a native request's release, a retry's wake-up,
  // and a send, which the gateway asks `current()` about) is fenced while it
  // lasts; a report is not, since a fault of work already issued still matters.
  const lifetime = createLifetime(timers, reportShared);
  const { live, wait, begin, window } = lifetime;
  // State writes: a stopped worker's transaction changes nothing and fails,
  // checked when it runs, since the queue can hold it past stop(); the caller's
  // wait on it also ends at once. A run passes its own owner for a rejection
  // that arrives after that wait ended.
  const update = <T>(change: (state: State) => T, owner: (error: unknown) => void = reportShared) =>
    wait(options.update(state => { if (!live()) throw new Stopped(); return change(state); }), owner);
  // Retiring a finished operation's native request. A stopped worker starts no
  // retirement, because its durable writes have closed (the plugin's stop closes
  // them first); a request left prepared is retired by the next instance's
  // startup recovery, and until then the observer checks at most one /compact
  // against it. The wait's own deadline or stop is expected; any other failure
  // goes to the run's own reporter, whether it arrives while the wait is open
  // or after it ended.
  const release = async (operation: StoredOperation, report: (error: unknown) => void) => {
    if (!live() || !operation.evidence?.native || !gateway.release) return;
    const fault = (error: unknown) => {
      if (!waitEnded(error)) report(error);
    };
    try {
      await window(gateway.release(operation), INSPECT_TIMEOUT_MS, fault);
    } catch (error) { fault(error); }
  };
  // Outcomes whose terminal write failed; they are written again, never re-earned.
  // A write whose own check could not read the file can still have landed. Its
  // record then reads finished, and only what follows a saved outcome is left.
  const outcomes = new Map<string, Ending>();
  // The evidence this worker's attempt at each request last asked to save. That
  // save can still wait in the queue, or fail, so sent work is reconciled with
  // it: a boundary the attempt withdrew proves nothing, whatever is stored.
  const found = new Map<string, AttemptEvidence>();
  // The cause each request carries toward its expiry: the fault its last run
  // ended with. The next run's cause replaces it, since only the fault that
  // finally ends a request is reported; a run whose retry is not known to be
  // saved reports its own at once and leaves this one. It is reported once,
  // when the request expires or when this worker stops first and leaves the
  // request to the next instance. Kept across a failed save. `cause` is null
  // when what the run met is already in the log. `provisional` while the last
  // run may still meet a failure that takes its place: nothing is left to
  // report, it only marks a wait's end, or it is an earlier run's, kept because
  // this one only ran out of time.
  type Cause = { error: unknown } | null;
  const causes = new Map<string, { cause: Cause; provisional: boolean }>();
  // From its classification on, a run's cause is its request's. A stopped
  // worker carries nothing to a later expiry, so it reports it at once.
  const handOver = (id: string, cause: Cause) => {
    const earlier = causes.get(id);
    if (cause?.error instanceof WindowEnded && earlier) causes.set(id, { cause: earlier.cause, provisional: true });
    else if (live()) causes.set(id, { cause, provisional: cause === null || waitEnded(cause.error) });
    else if (cause) reportOperation(id, cause.error);
  };
  // A failure the run's work met takes the place of a provisional cause; any
  // other can no longer become the cause, and is reported at once. Local work
  // that did not finish is always reported at once, so it leaves nothing to
  // report in the place it takes, which a later failure can still take.
  const carry = (id: string, error: unknown) => {
    const timedOut = error instanceof LocalTimeout;
    const replaces = causes.get(id)?.provisional === true && !waitEnded(error);
    if (replaces) causes.set(id, timedOut ? { cause: null, provisional: true } : { cause: { error }, provisional: false });
    if (!replaces || timedOut) reportOperation(id, error);
  };
  let lastConnected = true;
  // Runs this worker has in flight, keyed by operation, so a second reconcile
  // never starts the same operation twice.
  const active = new Map<string, Promise<void>>();
  // One retry wake-up per operation: another conversation's fault cannot cancel
  // or delay this operation's retry.
  const retries = new Map<string, unknown>();
  // Pending work this worker claimed and still holds.
  const held = (operation: StoredOperation | undefined): operation is StoredOperation =>
    !!operation && operationPending(operation) && operation.owner === owner;
  function settle(operation: StoredOperation, ending: Ending) {
    operation.state = stateOf(ending);
    operation.result = resultOf(ending, operation.evidence?.dispatchStartedAt !== undefined);
    operation.updatedAt = now();
    delete operation.owner;
  }
  // Sending must start by sendBy, and automatic work within its delivery window.
  const expiredUnsent = (operation: StoredOperation, at: number) =>
    at >= sendByOf(operation) || at > (operation.deliveryExpiresAt ?? Infinity);
  // `owner` takes a failure of the terminal write that outlived its wait, and
  // `fault` a failure of the release, both the run's.
  async function finish(id: string, ending: Ending, owner: (error: unknown) => void, fault: (error: unknown) => void) {
    outcomes.set(id, ending);
    const finished = await update(state => {
      const operation = state.operations.find(entry => entry.id === id);
      if (held(operation)) settle(operation, ending);
      else if (!operation || operationPending(operation)) return null;
      return structuredClone(operation);
    }, owner);
    outcomes.delete(id);
    found.delete(id);
    // Read once the terminal write has landed, so a fault met during it counts.
    const cause = causes.get(id)?.cause;
    causes.delete(id);
    if (finished && ending === "expired" && cause) reportOperation(id, cause.error);
    if (finished) await release(finished, fault);
  }
  // One owner of this worker's retry wake-ups. A retry saved by a worker that
  // has stopped since schedules nothing, and a newer wake-up replaces the old
  // one so a conversation's retry is neither doubled nor delayed by another.
  function armRetry(id: string, nextAttemptAt: number) {
    if (!live()) return;
    const previous = retries.get(id);
    if (previous !== undefined) timers.clearTimeout(previous);
    // The delay is what is left of the saved time, so a save that took long
    // does not push the retry back. No retry is saved further ahead than the
    // longest backoff, so more than that means the wall clock stepped back: the
    // pass this wakes finds the retry not due and arms it again. Waiting the
    // whole difference could exceed what a timer can hold, which Node runs at
    // once, over and over.
    const remaining = Math.min(Math.max(0, nextAttemptAt - now()), MAX_RETRY_DELAY_MS);
    const timer = timers.setTimeout(() => {
      retries.delete(id);
      reconcile(lastConnected).catch(reportShared);
    }, remaining);
    retries.set(id, timer);
  }
  // Every reconcile scans all pending work: conversations run independently and
  // a second call must not start an operation already running. Callers wait only
  // for runs they started; a request saved during a run is picked up by the next
  // reconcile the scheduler makes after saving it.
  async function reconcile(connected = true) {
    lastConnected = connected;
    // A state read that fails rejects: the caller (the tick, the retry
    // wake-up, Compact now or startup) reports it once.
    const state = await wait(begin(() => store.read()));
    const started: Promise<void>[] = [];
    for (const candidate of state.operations.filter(entry => operationPending(entry) || outcomes.has(entry.id))) {
      if (active.has(candidate.id)) continue;
      const task = run(candidate, connected)
        .catch(error => reportOperation(candidate.id, error))
        .finally(() => active.delete(candidate.id));
      active.set(candidate.id, task);
      started.push(task);
    }
    await waitAll(started);
  }
  async function run(candidate: StoredOperation, connected: boolean) {
    let claimed: StoredOperation | undefined;
    const subject = operationSubject(candidate.id);
    const reportError = (error: unknown) => options.reporter.report(subject, error);
    // A fault this attempt's work meets after a wait on it ended joins the run
    // while it is going, and its request once the run handed its cause over;
    // after the run ended, it is reported at once. A refusal is a condition the
    // run classifies itself; the reporter keeps the plugin's own stop quiet. A
    // failure of the attempt's cleanup never explains its outcome, so it is
    // reported when it happens.
    let ended = false;
    let handed: string | null = null;
    let sawLocal = false;
    const joined: unknown[] = [];
    // Local work that did not finish is reported as it arrives: a stuck disk can
    // hold every later save of this run too.
    const noteLocal = (failure: LocalTimeout) => {
      reportError(failure);
      sawLocal = true;
    };
    // A group of failures counts as its separate failures.
    const late = (error: unknown) => {
      for (const failure of causesOf(error)) {
        if (failure instanceof Refusal) continue;
        if (failure instanceof LocalTimeout) {
          if (ended || handed === null) noteLocal(failure);
          else carry(handed, failure);
          continue;
        }
        if (ended) reportError(failure);
        else if (handed !== null) carry(handed, failure);
        else joined.push(failure);
      }
    };
    // Every finish of this run reports through `late`.
    const finishRun = (id: string, ending: Ending) => finish(id, ending, late, reportError);
    // Marked work: one inspection, then its result. Without one, only an
    // inspection that began once the observation deadline had come closes it.
    // Claimed marked work and a live attempt that ended unknown at its deadline
    // both settle through here.
    async function reconcileMarked(stored: StoredOperation) {
      const attempt = found.get(stored.id);
      const operation = attempt ? { ...stored, evidence: merge(stored.evidence, attempt) } : stored;
      const last = now() >= deadlineOf(operation);
      let result: CompactOutcome | null = null;
      const inspect = gateway.inspect;
      if (inspect && (connected || operation.evidence?.boundary || last)) {
        const inspectUntil = timers.now() + INSPECT_TIMEOUT_MS;
        const timeLeft = () => inspectUntil - timers.now();
        const read: InspectionRead = async work => {
          if (timeLeft() <= 0) return null;
          try {
            const value = await window(begin(work), timeLeft(), late);
            return timeLeft() > 0 ? value : null;
          } catch (error) {
            if (!waitEnded(error)) reportError(error);
            return null;
          }
        };
        try {
          result = await wait(begin(() => inspect(operation, read)), late);
        } catch (error) { reportError(error); }
        if (!live()) return;
      }
      if (result) return await finishRun(operation.id, result);
      if (last) return await finishRun(operation.id,
        { status: "unknown", reason: "unconfirmed", detail: "Compaction deadline passed without matching completion evidence; no automatic retry" });
    }
    try {
      {
        const at = now(), due = candidate.nextAttemptAt ?? 0;
        if (!outcomes.has(candidate.id) && at < due && at < deadlineOf(candidate)) {
          // The saved record says when the retry is due, also when no wake-up
          // was armed for it: its save may have landed without this worker
          // knowing, or an earlier instance may have written it.
          armRetry(candidate.id, due);
          return;
        }
        // Expiry and retained local outcomes can progress even before host attach.
        if (!connected && !outcomes.has(candidate.id) && !candidate.evidence?.boundary && at < deadlineOf(candidate)) return;
      }
      // Startup recovery clears owners, so a claim only ever replaces an earlier
      // worker of this process; that worker's later checkpoints then fail.
      const operation = await update(state => {
        const current = state.operations.find(entry => entry.id === candidate.id);
        if (!current) return null;
        if (!operationPending(current)) return outcomes.has(current.id) ? structuredClone(current) : null;
        const at = now();
        // A snapshot read before a fault must not skip the wait that fault wrote.
        if (!outcomes.has(current.id) && at < (current.nextAttemptAt ?? 0) &&
            at < deadlineOf(current)) return null;
        current.owner = owner;
        current.updatedAt = at;
        if (current.evidence?.dispatchStartedAt === undefined && !outcomes.has(current.id)) {
          current.state = "dispatching";
          current.attempt = (current.attempt ?? 0) + 1;
        }
        return structuredClone(current);
      }, late);
      if (!operation) return;
      claimed = operation;
      const remembered = outcomes.get(operation.id);
      if (remembered) return await finishRun(operation.id, remembered);
      if (operation.evidence?.dispatchStartedAt !== undefined) {
        await reconcileMarked(operation);
        return;
      }
      // Sending must start by this time; observation then has its own deadline.
      const sendBy = sendByOf(operation);
      const at = now();
      if (expiredUnsent(operation, at)) return await finishRun(operation.id, "expired");
      const read = <T>(work: () => Pending<T>) =>
        readWithin(lifetime.read(work), sendBy - now(), timers, late, lifetime.signal);
      // Reading nothing is not evidence of change: an unreadable host, observer
      // or setting is thrown as a fault and retried; only a reading that shows a
      // change ends the attempt.
      const [agent, config] = await waitAll([
        read(() => mapped(gateway.refresh(operation.agentId), readable)),
        read(() => pending(local("settings"), settings())),
      ]);
      if (!config) throw new SettingsUnavailable();
      const allowed = async () => {
        const [latest, state] = await waitAll([
          read(() => pending(local("settings"), settings())),
          read(() => pending(local("state"), store.read())),
        ]);
        if (!latest) throw new SettingsUnavailable();
        const at = now();
        return !!agent && operation.reservationEndedAt !== undefined &&
          at <= (operation.deliveryExpiresAt ?? Infinity) &&
          automaticBlock({ agentId: operation.agentId, endedAt: operation.reservationEndedAt,
            settings: latest, disabled: state.disabled, now: at, agent }) === null;
      };
      // How this request is sent. Automatic work goes through the gateway's
      // observer-aware dispatch, guarded by the same policy the scheduler used.
      const send = operation.kind !== "automatic"
        ? (target: Observation, execution: ExecutionContext) => gateway.compact(target.agentId, target, execution)
        : (target: Observation, execution: ExecutionContext) => gateway.automatic(target,
          { expiresAt: Math.min(operation.deliveryExpiresAt ?? Infinity, sendBy), allowed }, execution);
      if (!agent?.eligible)
        return await finishRun(operation.id,
          { status: "failed", reason: "conversation_unavailable", detail: "Session, activity or policy changed before dispatch" });
      if (!agent.idle)
        return await finishRun(operation.id,
          { status: "failed", reason: "conversation_busy", detail: "Session, activity or policy changed before dispatch" });
      if (!unchanged(operation, agent))
        return await finishRun(operation.id,
          { status: "failed", reason: "conversation_changed", detail: "Session, activity or policy changed before dispatch" });
      if (operation.kind === "automatic" && !await allowed())
        return await finishRun(operation.id,
          { status: "failed", reason: "automation_changed", detail: "Session, activity or policy changed before dispatch" });
      let observeUntil: number | null = null;
      const checkpoint = async (evidence: AttemptEvidence) => {
          found.set(operation.id, evidence);
          await update(state => {
            const current = state.operations.find(entry => entry.id === operation.id);
            const at = now();
            // The time fence protects unsent work only: once marked, holding
            // the request is enough to save a revocation or final verification.
            if (!held(current) ||
                (current.evidence?.dispatchStartedAt === undefined && at >= sendByOf(current)))
              throw new OwnershipExpired(operation.id);
            current.evidence = merge(current.evidence, evidence);
            current.updatedAt = at;
          }, late);
      };
      const execution = {
        id: operation.id, sendBy: sendBy,
        // The gateway asks this right before sending and again after the
        // dispatch marker, so a stopped worker sends nothing. It reads no clock
        // itself: the gate's own time decides.
        current: (at: number) => live() && at < (observeUntil ?? sendBy),
        fault: late,
        cleanupFault: reportError,
        checkpoint,
        // The dispatch marker's one owner: admitted and stamped in one
        // transaction, from the one time that transaction reads.
        // The attempt is then current until the marked record's own deadline,
        // the one recovery and reconciliation also use.
        dispatch: async (evidence: AttemptEvidence, abandoned: AbortSignal) => {
          observeUntil = await update(state => {
            if (abandoned.aborted) throw new Stopped();
            const current = state.operations.find(entry => entry.id === operation.id);
            const at = now();
            if (!held(current) || current.evidence?.dispatchStartedAt !== undefined || at >= deadlineOf(current))
              throw new OwnershipExpired(operation.id);
            current.evidence = { ...merge(current.evidence, evidence), dispatchStartedAt: at };
            current.state = "observing";
            // Retry timing belongs to unsent work.
            delete current.nextAttemptAt;
            current.updatedAt = at;
            return deadlineOf(current);
          }, late);
          return observeUntil;
        },
      };
      // Before the dispatch marker the gateway throws instead; see below.
      const outcome = await wait(send(agent, execution), late);
      if (outcome.status === "unknown") {
        const saved = (await wait(begin(() => store.read()), late)).operations.find(entry => entry.id === operation.id);
        if (saved?.evidence?.dispatchStartedAt !== undefined && !saved.evidence.invalidated) {
          // Ambiguous delivery continues through evidence reconciliation.
          if (now() < deadlineOf(saved)) return;
          return await reconcileMarked(saved);
        }
      }
      await finishRun(operation.id, outcome);
    } catch (error) {
      // The one place an error before the dispatch marker is classified. A
      // refusal ends the attempt with nothing sent. A fault keeps the durable
      // record and is retried until the send deadline, then expires unsent;
      // only the fault that ends it is reported, and that of a run whose retry
      // is not known to be saved. The decision is made on the
      // stored record, never on the copy taken at claim: work whose marker was
      // written during this run is not ours to expire, and is never resent.
      // Local work that did not finish is reported as soon as it is met,
      // before this run's classification can be held by the same work.
      for (const failure of causesOf(error)) {
        if (failure instanceof LocalTimeout) noteLocal(failure);
      }
      // The run's cause: its own fault, or the first failure its work met in
      // place of a wait's own end, which then only marks the wait's end. A
      // refusal is a condition, never a cause. Local work that did not finish
      // is already reported and leaves nothing (null) to hand over. Every
      // other failure the run met can no longer become a cause, so it is
      // reported now, as is the cause of a run that does not hand it to its
      // request: dropping either would hide a defect.
      // A combined read can group a refusal with other failures; the refusal
      // still decides the attempt, and those failures still reach their owner.
      const refusal = causesOf(error).find((cause): cause is Refusal => cause instanceof Refusal);
      const settle = (): Cause => {
        const met = [...causesOf(error).filter(failure => !(failure instanceof Refusal) && !(failure instanceof LocalTimeout)),
          ...joined.splice(0)];
        const at = met.findIndex(fault => !waitEnded(fault));
        if (at >= 0) {
          met.forEach((fault, index) => { if (index !== at && !waitEnded(fault)) reportError(fault); });
          return { error: met[at] };
        }
        return !sawLocal && met.length ? { error: met[0] } : null;
      };
      const report = () => {
        const settled = settle();
        if (settled) reportError(settled.error);
      };
      if (!claimed || outcomes.has(claimed.id)) return report();
      const id = claimed.id;
      // A refusal among the causes is the classification itself.
      let next: "not-classified" | Refusal | "expired" | number;
      try {
        next = await update(state => {
          const current = state.operations.find(entry => entry.id === id);
          if (!held(current) || current.evidence?.dispatchStartedAt !== undefined) return "not-classified" as const;
          if (refusal) return refusal;
          const at = now();
          if (expiredUnsent(current, at)) return "expired" as const;
          // Never wait past the send deadline. Once this is saved, the wake-up
          // is armed for what is left until the saved time, at once if it has
          // passed, and the periodic pass checks the saved time again.
          const delay = Math.min(retryDelay(current.id, current.attempt ?? 1), sendByOf(current) - at);
          current.state = "requested";
          current.nextAttemptAt = at + delay;
          delete current.owner;
          current.updatedAt = at;
          return current.nextAttemptAt;
        }, late);
      } catch (writeError) {
        // The classification is not known to be saved, so nothing carries the
        // run's cause on. If it did land, the next pass arms its wake-up.
        reportError(writeError);
        return report();
      }
      if (next === "not-classified") return report();
      try {
        // A refusal is not a fault, but a fault that joined it still is: with no
        // cause handed over, every other failure is reported as the run ends.
        if (next instanceof Refusal) {
          const settled = settle();
          if (settled && !waitEnded(settled.error)) reportError(settled.error);
          return await finishRun(id, { status: "failed", reason: refusalReason(next.code), detail: next.message });
        }
        // Handed over before the terminal write, so a failed save keeps it for
        // the expiry written again later. It is reported if the request
        // expires, and never again by this run.
        handOver(id, settle());
        handed = id;
        if (next === "expired") return await finishRun(id, "expired");
        // This operation wakes itself for its retry; other conversations keep running.
        armRetry(id, next);
      } catch (writeError) { reportError(writeError); }
    } finally {
      ended = true;
      for (const fault of joined.splice(0)) reportError(fault);
    }
  }
  return { reconcile, stop() {
    lifetime.end();
    for (const timer of retries.values()) timers.clearTimeout(timer);
    retries.clear();
    // Requests waiting here go on in the next instance, which never sees the
    // causes they carry, so they are reported now under their operations.
    for (const [id, { cause }] of causes) if (cause) reportOperation(id, cause.error);
    causes.clear();
  },
  // Resolves once the runs in flight now have ended, including those a stopped
  // worker is still finishing, so a caller can see what they left behind.
  idle: () => waitAll([...active.values()]).then(() => {}) };
}
