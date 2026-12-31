import { operationPending } from "../../shared/rpc";
import { deadlineOf, readable, refusalReason, samePreparation, sendByOf, unchanged, type AttemptEvidence, type CallerGateway, type CompactOutcome,
  type ExecutionContext, type Gateway, type InspectionRead, type LeftoverRequest, type Observation,
  type State, type StateStore, type StoredOperation } from "../state/model";
import type { Settings } from "../../shared/settings";
import { createLifetime, INSPECT_TIMEOUT_MS, local, mapped, pending, readUntil, elapsedEnd, WindowEnded, Stopped, waitEnded, type Pending,
  type Timers } from "../runtime/deadline";
import { waitAll } from "../runtime/group";
import { createOperationFailures } from "./operation-failures";
import { createOperationTransitions, expiredUnsent, inspectionRecord, MAX_RETRY_DELAY_MS, pendingRetryAt,
  type Ending } from "./operation-transitions";
import { automaticBlock } from "./policy";
import { operationSubject, type AccountDenied, type Reporter } from "../runtime/report";

// The plugin's settings could not be read before sending: a fault the worker
// retries until the send deadline.
export class SettingsUnavailable extends Error {
  override readonly name = "SettingsUnavailable";
  constructor() { super("Compact settings could not be read"); }
}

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

// What a submission came to: the operation finished meanwhile, Paseo refused
// the caller, before or at the send, or the outcome is still to be observed.
export type Submitted =
  | { kind: "finished"; operation: StoredOperation }
  | { kind: "refused"; error: AccountDenied }
  | { kind: "observed" };
const OBSERVED: Submitted = { kind: "observed" };
// One accepted Compact now, from before its record is saved until its command
// is submitted. It holds the only connection that may send the request, so a
// request without one, such as an earlier instance's, is never sent.
export interface Submission {
  // Resolves once the request needs its caller no longer.
  readonly settled: Promise<Submitted>;
  // Ends the submission. Work not yet marked as possibly sent never is.
  withdraw(): void;
}

// This module owns execution/recovery; the scheduler supplies its one state
// transaction queue, so claims, checkpoints and completions of concurrent
// conversations cannot race.
// What sending a request on its caller's connection takes.
type Sender = Pick<CallerGateway, "refresh" | "compact">;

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
  const transitions = createOperationTransitions(now);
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
  const failures = createOperationFailures(live, reportOperation);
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
      const end = timers.now() + INSPECT_TIMEOUT_MS;
      await window(gateway.release(operation), end, fault);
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
  let lastConnected = true;
  // Runs this worker has in flight, keyed by operation, so a second reconcile
  // never starts the same operation twice.
  const active = new Map<string, Promise<void>>();
  // One retry wake-up per operation: another conversation's fault cannot cancel
  // or delay this operation's retry.
  const retries = new Map<string, unknown>();
  // The submissions whose callers are still waiting, keyed by operation.
  const submissions = new Map<string, { caller: Sender; until: number; settle(submitted: Submitted): void }>();
  // Admits request `id` before its record can be read, so that no pass finds
  // it without its caller. `until` is on the elapsed clock.
  function admit(id: string, caller: Sender, until: number): Submission {
    let settle: (submitted: Submitted) => void = () => {};
    const settled = new Promise<Submitted>(resolve => {
      settle = submitted => { submissions.delete(id); resolve(submitted); };
    });
    submissions.set(id, { caller, until, settle });
    return { settled, withdraw: () => settle(OBSERVED) };
  }
  // Only automatic work is the plugin's own to send.
  const sendable = (record: Pick<StoredOperation, "id" | "kind">) => record.kind === "automatic" ||
    timers.now() < (submissions.get(record.id)?.until ?? -Infinity);
  // `owner` takes a failure of the terminal write that outlived its wait, and
  // `fault` a failure of the release, both the run's.
  async function finish(id: string, ending: Ending, owner: (error: unknown) => void, fault: (error: unknown) => void) {
    outcomes.set(id, ending);
    const finished = await update(state => transitions.finish(state, id, ending), owner);
    outcomes.delete(id);
    found.delete(id);
    failures.terminalWriteReturned(id, finished && ending === "expired" ? "expired" : "forget");
    submissions.get(id)?.settle(finished ? { kind: "finished", operation: finished } : OBSERVED);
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
    let claimed = false;
    const subject = operationSubject(candidate.id);
    const reportError = (error: unknown) => options.reporter.report(subject, error);
    const runFailures = failures.attempt(candidate.id);
    const { late } = runFailures;
    // Every finish of this run reports through `late`.
    const finishRun = (id: string, ending: Ending) => finish(id, ending, late, reportError);
    // Marked work: one inspection, then its result. Without one, only an
    // inspection that began once the observation deadline had come closes it.
    // Claimed marked work and a live attempt that ended unknown at its deadline
    // both settle through here.
    async function reconcileMarked(stored: StoredOperation) {
      const operation = inspectionRecord(stored, found.get(stored.id));
      const last = now() >= deadlineOf(operation);
      let result: CompactOutcome | null = null;
      const inspect = gateway.inspect;
      if (inspect && (connected || operation.evidence?.boundary || last)) {
        const inspectUntil = timers.now() + INSPECT_TIMEOUT_MS;
        const read: InspectionRead = async work => {
          try {
            return await readUntil(work, inspectUntil, timers, late, lifetime.signal, Infinity);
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
      if (candidate.evidence?.dispatchStartedAt !== undefined || sendable(candidate)) {
        const at = now();
        const due = pendingRetryAt(candidate, outcomes.has(candidate.id), at);
        if (due !== null) {
          // The saved record says when the retry is due, also when no wake-up
          // was armed for it: its save may have landed without this worker
          // knowing, or an earlier instance may have written it.
          armRetry(candidate.id, due);
          return;
        }
        // Expiry and retained local outcomes can progress even before host attach.
        if (!connected && !outcomes.has(candidate.id) && !candidate.evidence?.boundary && at < deadlineOf(candidate)) return;
      }
      const claim = await update(state => transitions.claim(state, candidate.id, outcomes.get(candidate.id), sendable), late);
      if (claim.kind === "none") return;
      claimed = true;
      if (claim.kind === "finish") return await finishRun(candidate.id, claim.ending);
      if (claim.kind === "inspect") {
        await reconcileMarked(claim.record);
        return;
      }
      const operation = claim.request;
      const submission = submissions.get(operation.id);
      // The caller may have gone since the claim.
      if (!sendable(operation)) return await finishRun(operation.id, "expired");
      const conversations = submission?.caller ?? gateway;
      // Sending must start by this time; observation then has its own deadline.
      const sendBy = sendByOf(operation);
      const at = now();
      if (expiredUnsent(operation, at)) return await finishRun(operation.id, "expired");
      const sendUntil = () => operation.kind === "automatic" ? Infinity
        : submission && submissions.get(operation.id) === submission ? submission.until : -Infinity;
      const preMarkerEnd = () => Math.min(elapsedEnd(sendBy, now, timers), sendUntil());
      const read = <T>(work: () => Pending<T>) =>
        readUntil(work, preMarkerEnd(), timers, late, lifetime.signal);
      // Reading nothing is not evidence of change: an unreadable host, observer
      // or setting is thrown as a fault and retried; only a reading that shows a
      // change ends the attempt.
      const [agent, config] = await waitAll([
        read(() => mapped(conversations.refresh(operation.agentId), readable)),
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
      // How this request is sent: a manual one on its caller's connection, and
      // automatic work on the plugin's own, guarded by the same policy the
      // scheduler used.
      const send = (target: Observation, execution: ExecutionContext) => submission
        ? submission.caller.compact(target.agentId, target, execution)
        : gateway.automatic(target, { expiresAt: Math.min(operation.deliveryExpiresAt ?? Infinity, sendBy), allowed }, execution);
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
            if (observeUntil === null && timers.now() >= sendUntil()) throw new WindowEnded();
            return transitions.checkpoint(state, operation.id, evidence);
          }, late);
      };
      const execution = {
        id: operation.id, sendBy: sendBy,
        // The gateway asks this right before sending and again after the
        // dispatch marker, so a stopped worker sends nothing. It reads no clock
        // itself: the gate's own time decides.
        current: (at: number) => live() && at < (observeUntil ?? sendBy),
        sendUntil,
        submitted: (refused?: AccountDenied) => submission?.settle(refused ? { kind: "refused", error: refused } : OBSERVED),
        fault: late,
        cleanupFault: reportError,
        checkpoint,
        dispatch: async (evidence: AttemptEvidence, abandoned: AbortSignal, admitUntil: number) => {
          observeUntil = await update(state => {
            if (timers.now() >= Math.min(admitUntil, sendUntil())) throw new Stopped();
            return transitions.mark(state, operation.id, evidence, abandoned);
          }, late);
          return observeUntil;
        },
      };
      // Before the dispatch marker the gateway throws instead; see below.
      if (timers.now() >= preMarkerEnd()) return await finishRun(operation.id, "expired");
      const outcome = await wait(send(agent, execution), late);
      if (outcome.status === "unknown") {
        const saved = (await wait(begin(() => store.read()), late)).operations.find(entry => entry.id === operation.id);
        if (saved?.evidence?.dispatchStartedAt !== undefined && !saved.evidence.invalidated) {
          // Ambiguous delivery continues through evidence reconciliation,
          // which needs no caller.
          submission?.settle(OBSERVED);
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
      const caught = runFailures.caught(error);
      const { refusal, denial } = caught;
      // A caller whose account Paseo refused hears that at once, whatever the
      // record becomes.
      if (denial) submissions.get(candidate.id)?.settle({ kind: "refused", error: denial });
      if (!claimed || outcomes.has(candidate.id)) return caught.conclude("report");
      const id = candidate.id;
      // A refusal among the causes is the classification itself.
      let next: ReturnType<typeof transitions.afterFault>;
      try {
        next = await update(state => transitions.afterFault(state, id, refusal, sendable), late);
      } catch (writeError) {
        // The classification is not known to be saved, so nothing carries the
        // run's cause on. If it did land, the next pass arms its wake-up.
        reportError(writeError);
        return caught.conclude("report");
      }
      if (next.kind === "not-classified") {
        // Marked, or no longer this worker's: nothing more is sent for it.
        submissions.get(id)?.settle(OBSERVED);
        return caught.conclude("report");
      }
      try {
        if (next.kind === "refused") {
          caught.conclude("refused");
          return await finishRun(id, { status: "failed", reason: refusalReason(next.refusal.code),
            detail: next.refusal.message });
        }
        caught.conclude("carry");
        if (next.kind === "expired") return await finishRun(id, "expired");
        // This operation wakes itself for its retry; other conversations keep running.
        armRetry(id, next.at);
      } catch (writeError) { reportError(writeError); }
    } finally {
      runFailures.end();
    }
  }
  return { reconcile, admit, stop() {
    lifetime.end();
    for (const timer of retries.values()) timers.clearTimeout(timer);
    retries.clear();
    for (const submission of [...submissions.values()]) submission.settle(OBSERVED);
    failures.stop();
  },
  // Resolves once the runs in flight now have ended, including those a stopped
  // worker is still finishing, so a caller can see what they left behind.
  idle: () => waitAll([...active.values()]).then(() => {}) };
}
