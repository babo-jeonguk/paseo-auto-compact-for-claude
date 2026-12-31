import assert from "node:assert/strict";
import { test } from "node:test";
import { createOperationWorker, leftoverRetirement, SettingsUnavailable } from "./operations";
import { OwnershipExpired, recoverOperations, retryDelay } from "./operation-transitions";
import { DAY_MS } from "../../shared/units";
import { createQueue } from "../../shared/queue";
import { waitAll } from "../runtime/group";
import { dueAt } from "./policy";
import { changes } from "../../tests/support/changes";
import { recorder, testClock, type Call } from "../../tests/support/test-clock";
import { retrySaves, type RetrySave } from "../../tests/support/retry-saves";
import { cleanupScope, type ScopeContext } from "../../tests/support/scope";
import { testReporter } from "../../tests/support/report";
import type { TestGateway } from "../../tests/support/requests";
import { anInstanceOf, assertSame } from "../../tests/support/same";
import { drainer } from "../../tests/support/drained";
import { gate, held, type Gate } from "../../tests/support/gate";
import { listOf, refreshOf, type RefreshFake } from "../../tests/support/pending";
import { present } from "../../tests/support/present";
import { DEFAULT_SETTINGS, type Settings } from "../../shared/settings";
import { HostTimeout, INSPECT_TIMEOUT_MS, local, LocalTimeout, pending, Stopped, WindowEnded, type Pending } from "../runtime/deadline";
import { AccountDenied, createReporter, type Reporter } from "../runtime/report";
import { ObserverFileFault, Refusal, refusalReason, REFUSAL_CODES, type CompactOutcome, type ExecutionContext, type Gateway, type Observation,
  type State, type StoredOperation } from "../state/model";

type Evidence = CompactOutcome | null | ((operation: StoredOperation) => CompactOutcome | null);
type Hook = (execution: ExecutionContext) => Promise<CompactOutcome>;

// A read of the operation's receipt that ends as `read` does.
const receiptRead = <T>(read: () => Promise<T>): Pending<T> => pending(local("receipt"), read());
// An attempt that never abandons its dispatch marker.
const unabandoned = new AbortController().signal;
// A report of the fixture's one operation, under its own subject.
const ofOperationA = (error: unknown) => ({ subject: "operation operation-a", error });

// The fakes of the gateway a test may replace through the fixture (`use`), so
// the worker's calls to them are recorded as the fixture's own are.
type Replaceable = "compact" | "refresh" | "inspect" | "release" | "automatic";
// `clockStep` steps the wall clock on by that much each time the worker reads
// it, with no elapsed time, so a decision that reads it twice gives its fields
// two times.
function fixture(t: ScopeContext, options: { agents?: string[]; clockStep?: number; until?: number } = {}) {
  // The worker's clock and timers, from a wall time of 1000; they move only
  // when a test moves them. Stored states, recorded events and calls, and
  // reports wake the tests waiting for them; an armed timer does not.
  const clock = testClock(1000);
  // Every call the worker makes to the fixture's fakes, whichever fake a test
  // put in place, with when it started and ended.
  const recorded: Call[] = [];
  const record = recorder(clock, recorded);
  const clockStep = options.clockStep ?? 0;
  const observations: Record<string, Observation> = {};
  for (const id of options.agents ?? ["a"]) {
    observations[id] = { agentId: id, revision: "rev", sessionId: id === "a" ? "native" : `native-${id}`,
      activityKey: id === "a" ? "activity" : `activity-${id}`,
      title: null, workspace: "/work", provider: "claude", tokens: 100, eligible: true, idle: true };
  }
  const sessionOf = (id: string) => observations[id].sessionId;
  const operation = (id: string, agentId: string): StoredOperation => ({
    id, agentId, revision: "rev",
    target: { sessionId: sessionOf(agentId), activityKey: observations[agentId].activityKey ?? null },
    kind: "manual", state: "requested", createdAt: clock.now(), updatedAt: clock.now(), result: null,
    inputFingerprint: `fingerprint-${id}`, sendBy: clock.now() + 180_000, attempt: 0,
  });
  let state: State = { version: 1, disabled: [], jobs: [],
    operations: (options.agents ?? ["a"]).map(id => operation(`operation-${id}`, id)) };
  let sends = 0, writesFail = false, readsFail = 0;
  const readFailure = new Error("EBUSY");
  const terminalFailure = new Error("disk full");
  let stale: State | null = null;
  const calls: string[] = [], events: string[] = [];
  const hooks = new Map<string, Hook>();
  let evidence: Evidence = null;
  const note = (event: string) => { events.push(event); clock.changed(); };
  // What the worker reports; a report wakes the tests waiting for it, and a
  // test fails on a report it never read.
  // The test's cleanup scope, which holds the steps the fixture holds.
  const scope = cleanupScope(t);
  const reporter = testReporter(scope, clock.changed);
  // Each retry the worker saves, noted as the state it lands commits.
  const retries = retrySaves(clock, recorded);
  const refresh = async (id: string): Promise<Observation | null> => observations[id] ?? null;
  const compact: TestGateway["compact"] = async (id, _expected, execution) => {
      calls.push(id);
      note(`${id}:send`);
      const hook = hooks.get(id);
      if (hook) {
        const outcome = await hook(execution);
        sends++;
        return outcome;
      }
      await execution.dispatch({}, unabandoned, Infinity);
      sends++;
      return { status: "completed", reason: "completed", detail: "matching evidence" };
  };
  const inspect: NonNullable<Gateway["inspect"]> = async operation => typeof evidence === "function" ? evidence(operation) : evidence;
  const gateway: TestGateway = {
    list: listOf(async observe => Object.values(observations).forEach(observation => observe(observation.agentId, () => Promise.resolve(observation)))),
    refresh: refreshOf(record.per, refresh),
    compact: record.per("send", compact),
    // Automatic work is sent as a manual request is; a test that needs the
    // dispatch guard asked replaces it (`automatic(f)`).
    automatic: (expected, _guard, execution) => record(`automatic ${expected.agentId}`, compact)(expected.agentId, expected, execution),
    inspect: (operation, read) => record(`inspect ${operation.id}`, inspect)(operation, read),
  };
  // The scheduler's state queue, as the worker gets it.
  const queue = createQueue();
  // A held transaction is held before it is applied (`queued`), or applied and
  // then held before it returns to the worker; `skip` transactions pass before it.
  let holdUpdate: { skip: number; queued: boolean; held: Gate } | null = null;
  const holding = async (queued: boolean) => {
    const hold = holdUpdate;
    if (!hold || hold.queued !== queued || hold.skip-- !== 0) return;
    holdUpdate = null;
    await hold.held.pass();
  };
  // The first transaction whose change makes the state match `when` is held
  // before it is committed, or after when `after`, or fails with `error` there.
  let committing: { when: (next: State) => boolean; held?: Gate; after?: boolean; error?: Error } | null = null;
  // Each transaction is recorded as `update`, from when the worker asks for it
  // to when the worker gets its result.
  const transaction = record("update", (change: (state: State) => unknown) => queue.run(async () => {
      await holding(true);
      const next = structuredClone(state);
      const value = change(next);
      const commit = committing?.when(next) ? committing : null;
      if (commit) {
        committing = null;
        if (!commit.after) await commit.held?.pass();
        if (commit.error && !commit.after) throw commit.error;
      }
      if (writesFail && next.operations[0].state === "succeeded") throw terminalFailure;
      retries.note(state, next);
      state = next;
      clock.changed();
      if (commit?.after && commit.error) throw commit.error;
      if (commit?.after) await commit.held?.pass();
      await holding(false);
      return value;
    }));
  const update = <T>(change: (state: State) => T): Promise<T> => {
    // The very promise the worker awaits, so a hook acts on what it gets.
    const result = transaction(change) as Promise<T>;
    updated?.(result);
    return result;
  };
  // Shown each transaction's result as the worker gets it.
  let updated: ((result: Promise<unknown>) => void) | null = null;
  // The next state read waits for its release before it reads.
  let readHold: ReturnType<typeof gate> | null = null;
  let readVia: ((read: () => Promise<State>) => Promise<State>) | null = null;
  let accepted = false;
  // The first worker accepted the manual requests stored so far, and their
  // callers wait for as long as it lets them; a later one is a restart.
  // Each worker a test makes stops when the test ends, however it ends, so no
  // timer it armed runs on into the next test.
  const make = (settings = async (): Promise<Settings | null> => ({ ...DEFAULT_SETTINGS }), log: Reporter = reporter) => {
    // Registered first, so a test body still running after its test ended
    // cannot start a worker the scope would not stop.
    let worker: ReturnType<typeof createOperationWorker> | undefined;
    scope.defer(() => worker?.stop());
    worker = createOperationWorker({ gateway,
    store: { read: record("read", async () => {
        const hold = readHold;
        readHold = null;
        if (hold) await hold.pass();
        if (readsFail > 0) { readsFail--; throw readFailure; }
        if (stale) { const value = stale; stale = null; return structuredClone(value); }
        const own = async () => structuredClone(state);
        return readVia ? readVia(own) : own();
      }), write: record("write", async (next: State) => { retries.note(state, next); state = next; clock.changed(); }) },
    update, settings: record("settings", settings),
    now: () => { const at = clock.now(); clock.stepWall(clockStep); return at; }, timers: clock.timers, reporter: log });
    if (!accepted) for (const { id, kind } of state.operations) if (kind === "manual") worker.admit(id, gateway, options.until ?? Infinity);
    accepted = true;
    return worker;
  };
  return { scope, make, get errors() { return reporter.errors; }, reporter, calls, events,
    // Read-only: a test replaces a fake through `use`.
    gateway: gateway as Readonly<TestGateway>,
    // Puts `fake` in place of the gateway's `name`, recorded as the fixture's
    // own fakes are; only the function given is wrapped, so an optional
    // capability is present exactly when the fixture or a test supplies it.
    use<K extends Replaceable>(name: K, fake: K extends "refresh" ? RefreshFake : NonNullable<TestGateway[K]>) {
      const replaced: Partial<TestGateway> = name === "compact" ? { compact: record.per("send", fake as TestGateway["compact"]) }
        : name === "refresh" ? { refresh: refreshOf(record.per, fake as RefreshFake) }
        : name === "inspect" ? { inspect: (operation, read) =>
          record(`inspect ${operation.id}`, fake as NonNullable<Gateway["inspect"]>)(operation, read) }
        : name === "release" ? { release: operation =>
          record(`release ${operation.id}`, fake as NonNullable<Gateway["release"]>)(operation) }
        : { automatic: (expected, guard, execution) =>
          record(`automatic ${expected.agentId}`, fake as NonNullable<Gateway["automatic"]>)(expected, guard, execution) };
      Object.assign(gateway, replaced);
    },
    // The fixture's own fakes, unrecorded, for a replacement that delegates to
    // them, so one call is recorded once.
    own: { compact, refresh, inspect },
    clock,
    recorded,
    startsOf: record.startsOf,
    started: record.started,
    nextStart: record.nextStart,
    // Operation `id`'s `nth` retry save, once it has committed.
    retrySaved: (id = "operation-a", nth = 0) => retries.saved(id, nth),
    // A retry's wake-up from its save: the worker's pass reads the state once
    // before an attempt (its claim is a transaction of its own), and nothing
    // else reads it in that turn.
    wakesAt: (save: RetrySave, attempt: string) => retries.wakesAt(save, attempt, { beforeAttempt: 1, inTurn: 1 }),
    // Waits until the condition holds after a stored state, recorded event or call, or report.
    until: clock.until,
    record: note,
    timers: clock.timers,
    get agent() { return observations.a; },
    get operation() { return state.operations[0]; },
    operationById(id: string) {
      const found = state.operations.find(entry => entry.id === id);
      assert.ok(found, `missing ${id}`);
      return found;
    },
    get snapshot() { return structuredClone(state); },
    readStaleOnce(value: State) { stale = structuredClone(value); },
    get sends() { return sends; },
    set evidence(value: Evidence) { evidence = value; },
    hook(id: string, work: Hook | null) { if (work) hooks.set(id, work); else hooks.delete(id); },
    set failTerminal(value: boolean) { writesFail = value; },
    set failReads(count: number) { readsFail = count; },
    readFailure,
    terminalFailure,
    // The wall clock the worker reads.
    get time() { return clock.now(); },
    // Holds the next transaction, or the one `skip` transactions later, after
    // it is applied, or before when `queued`; `reached` resolves then.
    holdNextUpdate(skip = 0, queued = false): Held {
      const held = gate(scope);
      holdUpdate = { skip, queued, held };
      return held;
    },
    // Passes every state read through `via`.
    useRead(via: (read: () => Promise<State>) => Promise<State>) { readVia = via; },
    // Holds the next state read before it reads.
    holdRead(): Held { readHold = gate(scope); return readHold; },
    // Holds the first transaction that would commit a state matching `when`,
    // before it commits, or once it has when `after`; `reached` resolves then.
    // With `error`, one held before it commits fails with it once released.
    holdCommit(when: (next: State) => boolean, after = false, error?: Error): Held {
      const held = gate(scope);
      committing = { when, held, after, error };
      return held;
    },
    // Fails the first transaction that would commit a state matching `when`.
    failCommit(error: Error, when: (next: State) => boolean, landed = false) { committing = { when, error, after: landed }; },
    // Calls `hook` with each transaction's result as the worker gets it.
    onUpdate(hook: ((result: Promise<unknown>) => void) | null) { updated = hook; },
    recover() { recoverOperations(state, clock.now()); },
  };
}

// `sendBy` is optional for records written before it existed; such a request
// has no time left to start sending, as its phase deadline already says.
// The backoff spreads conversations whose faults began together, as a random
// delay did, and is the same every time for one request's attempt.
test("a retry's backoff is the same for one request and attempt, doubles within its bounds, and differs across requests", () => {
  // The agreed backoff: a 1-second base, doubled each attempt, plus up to half
  // a second of jitter, capped at 30 seconds. These requests' first jitter
  // falls on each edge of its range.
  assert.equal(retryDelay("operation-571", 1), 1_000, "no jitter: the base alone");
  assert.equal(retryDelay("operation-443", 1), 1_499, "the widest jitter: the base plus 499 ms");
  assert.equal(retryDelay("operation-a", 5), 16_214, "the fifth wait: 16 seconds plus its jitter");
  assert.equal(retryDelay("operation-a", 6), 30_000, "capped at 30 seconds");
  for (let attempt = 1; attempt <= 8; attempt++) {
    const delay = retryDelay("operation-a", attempt);
    assert.equal(retryDelay("operation-a", attempt), delay, `attempt ${attempt}: the same every time`);
    const base = 1_000 * 2 ** (attempt - 1);
    assert.ok(delay >= Math.min(base, 30_000) && delay < base + 500 && delay <= 30_000, `attempt ${attempt}: ${delay}`);
  }
  const first = new Set(Array.from({ length: 20 }, (_, index) => retryDelay(`operation-${index}`, 1)));
  assert.ok(first.size > 1, "requests whose faults began together do not all retry at once");
});

test("a retry decision saves one time for its wake-up and its update, the backoff after it", async (t) => {
  const f = fixture(t, { clockStep: 1 });
  const worker = f.make(async () => null);
  await worker.reconcile();
  assert.equal(f.operation.state, "requested");
  const { nextAttemptAt, updatedAt } = f.operation;
  // operation-a's first backoff: the 1-second base plus its 87 ms jitter.
  assert.equal((nextAttemptAt ?? 0) - updatedAt, 1_087);
  worker.stop();
  f.reporter.assertReports([ofOperationA(anInstanceOf(SettingsUnavailable))],
    "the request's cause is reported when the worker stops before it expires");
});

test("a retry whose save is held wakes at the time it was saved for, not a backoff after the save", async (t) => {
  const f = fixture(t), worker = f.make(async () => null);
  const held = f.holdCommit(retrying);
  const run = worker.reconcile();
  await held.reached;
  const atHold = f.recorded.length;
  // The save takes 400 ms.
  await f.clock.to(400);
  assert.deepEqual(f.recorded.slice(atHold).filter(call => call.name === "read"), [], "no pass reads the state while the save is held");
  held.release();
  await run;
  // operation-a's first backoff: the 1-second base plus its 87 ms jitter.
  assert.equal(f.operation.nextAttemptAt, 1000 + 1_087, "saved for the decision's time plus the backoff");
  await f.wakesAt(await f.retrySaved(), "settings");
  worker.stop();
  f.reporter.assertReports([ofOperationA(anInstanceOf(SettingsUnavailable))],
    "the request's cause is reported when the worker stops before it expires");
});

test("a retry whose save lands after it was due wakes at once", async (t) => {
  const f = fixture(t), worker = f.make(async () => null);
  const held = f.holdCommit(retrying);
  const run = worker.reconcile();
  await held.reached;
  const atHold = f.recorded.length;
  // The save takes 100 ms longer than operation-a's first backoff (1_087 ms).
  await f.clock.to(1_187);
  assert.deepEqual(f.recorded.slice(atHold).filter(call => call.name === "read"), [], "no pass reads the state while the save is held");
  held.release();
  await run;
  assert.equal(f.operation.nextAttemptAt, 1000 + 1_087);
  // The wake-up runs at once, at the unchanged clock 1_187.
  await f.wakesAt(await f.retrySaved(), "settings");
  worker.stop();
  f.reporter.assertReports([ofOperationA(anInstanceOf(SettingsUnavailable))],
    "the request's cause is reported when the worker stops before it expires");
});

test("a dispatch marker that reaches the worker after the send deadline is refused, and the request expires unsent", async (t) => {
  const f = fixture(t);
  let refused: unknown;
  f.use("compact", async (_id, _expected, execution) => {
    f.clock.stepWall(180_000); // the wall time this fake spends, within one moment of the timers
    try {
      await execution.dispatch({}, unabandoned, Infinity);
    } catch (error) {
      refused = error;
      throw error;
    }
    f.record("a:sent");
    return { status: "completed", reason: "completed", detail: "matching evidence" };
  });
  await f.make().reconcile();
  assertSame(refused, anInstanceOf(OwnershipExpired, { operationId: "operation-a" }));
  assert.equal(f.operation.evidence?.dispatchStartedAt, undefined, "the marker was never written");
  assert.equal(f.operation.state, "expired");
  assert.equal(f.events.includes("a:sent"), false, "nothing was sent");
  f.reporter.assertReports([ofOperationA(refused)]);
});

test("a wall clock correction cannot revive a manual submission at its elapsed end", async t => {
  const f = fixture(t, { until: 100 });
  const worker = f.make();
  f.clock.stepWall(-500);
  await f.clock.to(100);
  await worker.reconcile();
  assert.equal(f.operation.state, "expired");
  assert.deepEqual(f.startsOf("refresh a"), []);
});

test("the dispatch marker and its save carry the one time the worker admitted it at", async (t) => {
  // Each read moves the clock on, and the admission's read is the last moment
  // of the send window: a second read would be at the send deadline itself.
  const f = fixture(t, { clockStep: 1 });
  let saved: StoredOperation | undefined, current: boolean[] = [], deadline: number | undefined;
  const sendBy = f.operation.sendBy ?? 0, cutoff = sendBy - 1 + 180_000;
  f.hook("a", async execution => {
    f.clock.stepWall(sendBy - 1 - f.time); // the wall time this fake spends, within one moment of the timers
    deadline = await execution.dispatch({ turnId: "turn-a" }, unabandoned, Infinity);
    saved = structuredClone(f.operation);
    current = [execution.current(sendBy), execution.current(cutoff - 1), execution.current(cutoff)];
    return { status: "completed", reason: "completed", detail: "matching evidence" };
  });
  await f.make().reconcile();
  assert.equal(saved?.state, "observing");
  assert.equal(saved.evidence?.dispatchStartedAt, sendBy - 1, "stamped with the time the admission read");
  assert.equal(saved.evidence?.turnId, "turn-a", "the evidence is saved with it");
  assert.equal(saved.updatedAt, sendBy - 1, "the save is stamped with the same time");
  assert.equal(deadline, cutoff, "the attempt learns the observation deadline of the record it marked");
  assert.deepEqual(current, [true, true, false],
    "once admitted, the attempt is current past the send deadline, until the observation deadline from its marker");
});

for (const ended of ["abort", "expiry"])
  test(`a queued marker is refused on ${ended} before its transaction starts`, async (t) => {
    const f = fixture(t), worker = f.make();
    // The deadline that ended the gateway's wait on the admission.
    const reason = new HostTimeout("agent");
    let refused: unknown;
    f.hook("a", async execution => {
      const queued = f.holdNextUpdate(0, true), abandon = new AbortController();
      const admitting = execution.dispatch({ turnId: "turn-a" }, abandon.signal, f.clock.timers.now() + 1);
      await queued.reached;
      if (ended === "abort") abandon.abort();
      else await f.clock.tick(1);
      queued.release();
      refused = await admitting.then(() => "admitted", (error: unknown) => error);
      throw reason;
    });
    await worker.reconcile();
    assertSame(refused, anInstanceOf(Stopped), "refused as a wait its caller ended, never a fault of its own");
    assert.equal(f.operation.evidence?.dispatchStartedAt, undefined, "the marker was never written");
    assert.equal(f.operation.evidence?.turnId, undefined, "nothing it carried was saved");
    assert.equal(f.operation.state, "requested", "an attempt that sent nothing is retried");
    worker.stop();
    f.reporter.assertReports([ofOperationA(reason)], "the deadline that ended the wait stays the request's cause");
  });

test("a second dispatch marker for an attempt already marked is refused and keeps the first", async (t) => {
  const f = fixture(t);
  let first: number | undefined, refused: unknown;
  f.hook("a", async execution => {
    await execution.dispatch({}, unabandoned, Infinity);
    first = f.operation.evidence?.dispatchStartedAt;
    f.clock.stepWall(1000); // the wall time this fake spends, within one moment of the timers
    refused = await execution.dispatch({ turnId: "turn-a" }, unabandoned, Infinity).then(() => null, (error: unknown) => error);
    return { status: "completed", reason: "completed", detail: "matching evidence" };
  });
  await f.make().reconcile();
  assertSame(refused, anInstanceOf(OwnershipExpired, { operationId: "operation-a" }));
  assert.equal(f.operation.evidence?.dispatchStartedAt, first, "the first marker's time is kept");
  assert.equal(f.operation.evidence?.turnId, undefined, "nothing the refused marker carried was saved");
  assert.equal(f.operation.state, "succeeded");
});

test("the worker decides whether an attempt is current on the time its gate hands it", async (t) => {
  const f = fixture(t);
  let answers: boolean[] = [];
  f.use("compact", async (_id, _expected, execution) => {
    answers = [execution.current(f.time), execution.current(execution.sendBy)];
    await execution.dispatch({}, unabandoned, Infinity);
    return { status: "completed", reason: "completed", detail: "matching evidence" };
  });
  await f.make().reconcile();
  assert.deepEqual(answers, [true, false], "current before the send deadline, not at it, whatever the worker's clock reads");
  assert.equal(f.operation.state, "succeeded");
});

test("a request stored without a send deadline expires unsent", async (t) => {
  const f = fixture(t);
  delete f.operation.sendBy;
  await f.make().reconcile();
  assert.equal(f.operation.state, "expired");
  assert.equal(f.operation.result?.code, "expired_before_dispatch");
  assert.equal(f.operation.result?.reason, "expired");
  assert.equal(f.sends, 0);
});

test("durable requested work is dispatched after restart with the original identity", async (t) => {
  const f = fixture(t); f.recover();
  const deadline = f.operation.sendBy;
  await f.make().reconcile();
  assert.equal(f.sends, 1);
  assert.equal(f.operation.state, "succeeded");
  assert.equal(f.operation.sendBy, deadline);
});

test("dispatch marker recovery observes without resending and uses matching evidence", async (t) => {
  const f = fixture(t);
  f.operation.state = "dispatching";
  f.operation.evidence = { dispatchStartedAt: 1000 };
  f.recover();
  assert.equal(f.operation.state, "observing");
  const worker = f.make();
  await worker.reconcile();
  assert.equal(f.operation.state, "observing");
  assert.equal(f.sends, 0);
  f.evidence = { status: "completed", reason: "completed", detail: "matching persisted evidence" };
  await worker.reconcile();
  assert.equal(f.operation.state, "succeeded");
  assert.equal(f.sends, 0);
});

test("an older run's inspection that fails after a newer run finished the operation is still reported", async (t) => {
  const scope = cleanupScope(t);
  const f = fixture(t);
  f.operation.state = "observing";
  f.operation.evidence = { dispatchStartedAt: 1000 };
  const held = gate(scope);
  const late = new Error("EIO: receipt");
  f.use("inspect", (_operation, read) => read(() => receiptRead(async () => { await held.pass(); throw late; })));
  const worker = f.make();
  const first = f.clock.watch(worker.reconcile());
  await held.reached;
  const inspectAt = await f.started("inspect operation-a");
  await f.clock.endsAt(first, inspectAt + 5_000, "the reconcile, at the inspection window's end, with its read held");
  f.use("inspect", async () => ({ status: "completed", reason: "completed", detail: "matching evidence" }));
  await worker.reconcile();
  assert.equal(f.operation.state, "succeeded");
  held.release();
  await f.until(() => f.reporter.errors.includes(late));
  f.reporter.assertReports([ofOperationA(late)], "only the underlying failure of the timed-out read is reported");
});

test("a recovery read started late in the shared inspection window gets only what is left of it", async (t) => {
  const f = fixture(t);
  f.operation.state = "observing";
  f.operation.evidence = { dispatchStartedAt: f.time };
  // Past the 3-minute observation, so recovery decides on what it reads now.
  await f.clock.jump(180_000);
  const firstRead = gate(f.scope);
  const verifyingRead = gate(f.scope);
  f.use("inspect", async (_operation, read) => {
    await read(() => receiptRead(firstRead.pass));
    return read(() => receiptRead(async () => {
      await verifyingRead.pass();
      return { status: "completed", reason: "completed", detail: "matching evidence" };
    }));
  });
  const worker = f.make();
  const inspection = f.clock.watch(worker.reconcile());
  await firstRead.reached;
  const inspectAt = await f.started("inspect operation-a");
  // The first read spends 4 of the window's 5 seconds.
  await f.clock.to(inspectAt + 4_000);
  firstRead.release();
  await verifyingRead.reached;
  await f.clock.endsAt(inspection, inspectAt + 5_000, "the reconcile, at the shared window's end, with the second read held");
  assert.equal(f.operation.result?.code, "unknown", "a result after the shared deadline cannot complete recovery");
  assert.equal(f.sends, 0);
  verifyingRead.release();
  f.reporter.assertReports([]);
});

test("unconfirmed send remains observable until its fixed deadline, never retried", async (t) => {
  const f = fixture(t);
  f.use("compact", async (_id, _expected, execution) => {
    await execution.dispatch({}, unabandoned, Infinity);
    return { status: "unknown", reason: "unconfirmed", detail: "send timed out" };
  });
  const worker = f.make();
  await worker.reconcile();
  assert.equal(f.operation.state, "observing");
  await f.clock.jump(179_999); await worker.reconcile();
  assert.equal(f.operation.state, "observing");
  await f.clock.jump(1); await worker.reconcile();
  assert.equal(f.operation.state, "unknown");
  assert.equal(f.operation.result?.reason, "unconfirmed");
  assert.equal(f.operation.attempt, 1);
});

test("requested work expires disconnected without dispatch", async (t) => {
  const f = fixture(t), worker = f.make();
  await worker.reconcile(false);
  assert.equal(f.operation.state, "requested");
  await f.clock.jump(180_001); await worker.reconcile(false);
  assert.equal(f.operation.state, "expired");
  assert.equal(f.sends, 0);
});

test("terminal persistence is retried in process and from evidence after restart", async (t) => {
  for (const restart of [false, true]) {
    const f = fixture(t); let worker = f.make();
    f.failTerminal = true;
    await worker.reconcile();
    assert.equal(f.operation.state, "observing");
    assert.equal(f.sends, 1);
    f.reporter.assertReports([ofOperationA(f.terminalFailure)]);
    f.failTerminal = false;
    if (restart) {
      worker.stop(); f.recover(); worker = f.make();
      f.evidence = { status: "completed", reason: "completed", detail: "durable native receipt + boundary" };
    }
    await worker.reconcile();
    assert.equal(f.operation.state, "succeeded");
    assert.equal(f.sends, 1);
  }
});

test("faults before the dispatch marker are retried with persisted backoff until the send deadline, then expire unsent", async (t) => {
  const f = fixture(t), worker = f.make();
  const disconnected = new Error("disconnected");
  f.use("refresh", async () => { throw disconnected; });
  await worker.reconcile();
  assert.equal(f.operation.state, "requested");
  assert.equal(f.operation.attempt, 1);
  await worker.reconcile();
  assert.equal(f.operation.attempt, 1, "the backoff is persisted");
  while (f.operation.state === "requested") { await f.clock.jump(30_500); await worker.reconcile(); }
  assert.equal(f.operation.state, "expired");
  assert.equal(f.operation.result?.code, "expired_before_dispatch");
  assert.ok(f.operation.attempt > 3, "the send deadline, not a count, bounds the retries");
  assert.equal(f.sends, 0);
  f.reporter.assertReports([ofOperationA(disconnected)], "only the fault that ended the request is reported");
  worker.stop();
});

test("a fault that clears before the send deadline still sends, however many attempts it took", async (t) => {
  const f = fixture(t), worker = f.make();
  const refresh = f.own.refresh;
  let faults = 6;
  f.use("refresh", async id => { if (faults-- > 0) throw new Error("Claude observer could not be read"); return refresh(id); });
  while (f.operation.state === "requested") { await f.clock.jump(20_000); await worker.reconcile(); }
  assert.equal(f.operation.state, "succeeded");
  assert.equal(f.sends, 1);
  worker.stop();
});

test("the worker wakes itself for a retry instead of waiting for the next tick", async (t) => {
  const f = fixture(t), worker = f.make();
  const compact = f.own.compact;
  f.use("compact", async () => { throw new Error("observer preparation timed out"); });
  await worker.reconcile();
  assert.equal(f.operation.state, "requested");
  const save = await f.retrySaved();
  // operation-a's first backoff: the 1-second base plus its 87 ms jitter,
  // before the next 10-second scheduler tick.
  assert.equal(save.at, 1_087);
  f.use("compact", compact);
  await f.wakesAt(save, "send a");
  await f.until(() => f.operation.state === "succeeded");
  assert.equal(f.sends, 1);
});

test("a retry whose saved time a clock correction moved far ahead is checked again within the longest backoff, and attempted once it is due", async (t) => {
  const f = fixture(t), worker = f.make();
  const compact = f.own.compact;
  f.use("compact", async () => { throw new Error("observer preparation timed out"); });
  await worker.reconcile();
  await f.retrySaved();
  f.use("compact", compact);
  // Further than a timer can wait: Node runs a longer one after a millisecond.
  const correction = 30 * DAY_MS;
  f.clock.stepWall(-correction);
  await worker.reconcile();
  for (const at of [30_000, 60_000]) {
    assert.deepEqual(f.clock.timers.dueTimes, [at], "one wake-up, the longest backoff ahead");
    await f.clock.to(at);
    assert.deepEqual(f.startsOf("send a"), [0], "not due by the wall clock");
  }
  f.clock.stepWall(correction);
  await f.clock.to(90_000);
  assert.deepEqual(f.startsOf("send a"), [0, 90_000]);
  assert.equal(f.operation.state, "succeeded");
  assert.deepEqual(f.clock.timers.dueTimes, []);
});

test("sent work is inspected at once after the clock steps back, whatever retry time it had before it was sent", async (t) => {
  const f = fixture(t), worker = f.make();
  f.hook("a", async () => { throw new Error("observer preparation timed out"); });
  await worker.reconcile();
  const retry = await f.retrySaved();
  f.hook("a", async execution => {
    await execution.dispatch({}, unabandoned, Infinity);
    return { status: "unknown", reason: "unconfirmed", detail: "send unconfirmed" };
  });
  await f.clock.to(retry.at);
  assert.equal(f.operation.state, "observing", "the retry sent it");
  assert.equal(f.operation.nextAttemptAt, undefined, "the marker's save removes the unsent work's retry time");
  f.clock.stepWall(-1_500); // before the time the retry was due
  f.evidence = { status: "completed", reason: "completed", detail: "matching native receipt" };
  await worker.reconcile();
  assert.equal(f.operation.state, "succeeded");
  assert.equal(f.sends, 1);
  assert.deepEqual(f.clock.timers.dueTimes, [], "no retry is armed for sent work");
});

test("a retry due in the send deadline's last millisecond is attempted, and the request expires at the deadline with no attempt", async (t) => {
  const f = fixture(t), worker = f.make();
  const preparation = new Error("observer preparation timed out");
  f.use("compact", async () => { throw preparation; });
  f.operation.sendBy = f.time + 10_000;
  f.operation.nextAttemptAt = f.time + 9_999;
  await f.clock.to(9_999);
  await worker.reconcile();
  assert.deepEqual(f.startsOf("send a"), [9_999], "attempted a millisecond before the send deadline");
  assert.equal(f.operation.state, "requested", "still retryable");
  assert.equal(f.clock.elapsedAt(present(f.operation.nextAttemptAt, "the retry's time")), 10_000,
    "the retry waits no later than the send deadline");
  // The last millisecond is a tick, which runs only what is due by then: an
  // attempt at the deadline that re-arms its wake-up fails the checks below
  // instead of running on.
  await f.clock.tick(1);
  await f.clock.drained();
  assert.equal(f.operation.state, "expired", "the wake-up at the send deadline expires the request");
  assert.equal(f.operation.result?.code, "expired_before_dispatch");
  assert.deepEqual(f.startsOf("send a"), [9_999], "no attempt starts at the send deadline");
  f.reporter.assertReports([ofOperationA(preparation)], "the fault that ended the request is reported once");
});

type Held = { reached: Promise<void>; release(): void };
type Fixture = ReturnType<typeof fixture>;
const NATIVE = { id: "operation-a", launchId: "launch", generation: "gen-1", sessionId: "native", revision: 1 };
// Sends as the gateway does: an attempt whose worker has stopped before its
// send deadline ends with Stopped before the dispatch marker and stops at it
// after, and "a:sent" is recorded only when the send itself happens.
async function send(f: Fixture, execution: ExecutionContext, native = false) {
  if (!execution.current(f.time)) throw new Stopped();
  await execution.dispatch(native ? { native: NATIVE } : {}, unabandoned, Infinity);
  if (!execution.current(f.time)) return { status: "unknown" as const, reason: "unconfirmed" as const, detail: "Worker stopped at dispatch boundary" };
  f.record("a:sent");
  return { status: "completed" as const, reason: "completed" as const, detail: "matching evidence" };
}
// An automatic reservation the policy allows now: its idle delay has passed
// and the conversation is over the threshold. The gateway asks the dispatch
// guard again right before sending.
const automatic = (f: Fixture) => {
  f.operation.kind = "automatic";
  f.operation.reservationEndedAt = f.time - dueAt(0, DEFAULT_SETTINGS);
  f.agent.tokens = DEFAULT_SETTINGS.threshold;
  f.use("automatic", async (agent, guard, execution) => {
    if (guard && !await guard.allowed()) throw new Refusal("Reservation cancelled or session changed before send", "reservation_cancelled");
    return f.own.compact(agent.agentId, agent, execution);
  });
};
// A hold armed from inside an earlier step of the run, so it holds the first
// such step after that one, however many came before.
function later(hold: () => Held) {
  let held: Held | undefined;
  const armed = changes();
  // Reached once the hold is armed and its step reached.
  const reached = (async () => {
    await armed.until(() => held !== undefined);
    await present(held, "the armed hold").reached;
  })();
  return { arm() { held = hold(); armed.changed(); }, held: { reached, release: () => held?.release() } };
}
// Observable steps of the first operation's record, for holding the
// transaction that saves them.
const expired = (next: State) => next.operations[0].state === "expired";
const retrying = (next: State) => next.operations[0].state === "requested" && next.operations[0].nextAttemptAt !== undefined;

// Each await of a run, held: what the worker reaches while the test holds it.
// `met` is a fault the run met before the stop: work already issued, so the
// stop does not make it expected, and it is reported once.
const stopPoints: Record<string, (f: Fixture) => { worker: ReturnType<Fixture["make"]>; held: Held; met?: Error }> = {
  "the scan of pending work": f => ({ worker: f.make(), held: f.holdRead() }),
  "the claim, queued behind another transaction": f => ({ worker: f.make(), held: f.holdNextUpdate(0, true) }),
  "the claim": f => ({ worker: f.make(), held: f.holdNextUpdate() }),
  "a read of the host before sending": f => {
    const held = gate(f.scope), refresh = f.own.refresh;
    f.use("refresh", async id => { await held.pass(); return refresh(id); });
    return { worker: f.make(), held };
  },
  "a read of the settings before sending": f => {
    const held = gate(f.scope);
    return { worker: f.make(async () => { await held.pass(); return { ...DEFAULT_SETTINGS }; }), held };
  },
  "the dispatch guard's settings read": f => {
    automatic(f);
    const held = gate(f.scope);
    let reads = 0;
    return { worker: f.make(async () => { if (++reads === 2) await held.pass(); return { ...DEFAULT_SETTINGS }; }), held };
  },
  "the dispatch guard's state read": f => {
    automatic(f);
    const read = later(() => f.holdRead());
    let reads = 0;
    // The guard reads the settings, then the state.
    return { worker: f.make(async () => { if (++reads === 2) read.arm(); return { ...DEFAULT_SETTINGS }; }), held: read.held };
  },
  "the gateway's dispatch guard": f => {
    automatic(f);
    const held = gate(f.scope);
    let reads = 0;
    return { worker: f.make(async () => { if (++reads === 3) await held.pass(); return { ...DEFAULT_SETTINGS }; }), held };
  },
  "the send": f => {
    const held = gate(f.scope);
    f.hook("a", async execution => { await held.pass(); return send(f, execution); });
    return { worker: f.make(), held };
  },
  "the dispatch marker's admission, queued behind another transaction": f => {
    const admission = later(() => f.holdNextUpdate(0, true));
    f.hook("a", execution => { admission.arm(); return send(f, execution); });
    return { worker: f.make(), held: admission.held };
  },
  "the dispatch marker's write": f => {
    const write = later(() => f.holdNextUpdate());
    f.hook("a", execution => { write.arm(); return send(f, execution); });
    return { worker: f.make(), held: write.held };
  },
  "the sent call's outcome": f => {
    const held = gate(f.scope);
    f.hook("a", async execution => { const outcome = await send(f, execution); await held.pass(); return outcome; });
    return { worker: f.make(), held };
  },
  "the state read after an unknown outcome": f => {
    const read = later(() => f.holdRead());
    f.hook("a", async execution => {
      await execution.dispatch({}, unabandoned, Infinity);
      read.arm();
      return { status: "unknown", reason: "unconfirmed", detail: "Compaction completion unconfirmed" };
    });
    return { worker: f.make(), held: read.held };
  },
  "the outcome's write": f => {
    const write = later(() => f.holdNextUpdate());
    f.hook("a", async execution => {
      const outcome = await send(f, execution, true);
      write.arm();
      return outcome;
    });
    return { worker: f.make(), held: write.held };
  },
  "the native request's release": f => {
    const held = gate(f.scope);
    f.hook("a", execution => send(f, execution, true));
    f.use("release", async operation => { f.record(`${operation.id}:released`); await held.pass(); });
    return { worker: f.make(), held };
  },
  "an inspection after the dispatch marker": f => {
    f.operation.state = "observing";
    f.operation.evidence = { dispatchStartedAt: f.time };
    const held = gate(f.scope);
    f.use("inspect", (_operation, read) => read(() => receiptRead(async () => {
      await held.pass();
      return { status: "completed", reason: "completed", detail: "matching evidence" };
    })));
    return { worker: f.make(), held };
  },
  "a fault's retry write": f => {
    const held = f.holdCommit(retrying, true);
    const met = new Error("disconnected");
    f.hook("a", async () => { throw met; });
    return { worker: f.make(), held, met };
  },
  "the expiry's write after a fault": f => {
    // The classification finds the send deadline passed; held once the expiry is written.
    const held = f.holdCommit(expired, true);
    const met = new Error("disconnected");
    f.hook("a", async () => { f.clock.stepWall(180_000); throw met; }); // the wall time this fake spends, within one moment of the timers
    return { worker: f.make(), held, met };
  },
};

// One test each, so a run that outlives its stop fails at the runner's bound
// on its own.
for (const [at, stopAt] of Object.entries(stopPoints)) {
  test(`a worker stopped at ${at} ends the run at once, writes, sends, releases and arms nothing, and reports only a fault met before`, async (t) => {
    const f = fixture(t);
    const drained = drainer();
    f.use("release", async operation => { f.record(`${operation.id}:released`); });
    const { worker, held, met } = stopAt(f);
    const run = worker.reconcile();
    await held.reached;
    // Taken before stop(), so what stop() itself did counts too.
    const state = JSON.stringify(f.snapshot), events = f.events.length;
    worker.stop();
    assert.equal(f.timers.pending, 0, `${at}: stopping ends every wait and clears its timer`);
    // The run ends while its step is still held; one still waiting fails here,
    // at the runner's bound. A scan stopped at its state read ends with the stop.
    const outcome = await run.then(() => null, (error: unknown) => error);
    assert.ok(outcome === null || outcome instanceof Stopped, `${at}: the run ends by stopping, not ${String(outcome)}`);
    await worker.idle();
    held.release();
    // What the released step does next has run once the queued callbacks have.
    await drained();
    assert.equal(JSON.stringify(f.snapshot), state, `${at}: nothing is written`);
    assert.deepEqual(f.events.slice(events), [], `${at}: nothing is sent or released`);
    f.reporter.assertReports(met ? [ofOperationA(met)] : [], `${at}: besides the stop, only a fault the run met before it is reported, once`);
    assert.equal(f.timers.pending, 0, `${at}: no wait or wake-up is armed`);
  });
}

// The run resumes a turn after its claim lands, and a stop can come in between,
// as one from a callback queued behind the claim does.
test("a worker stopped as its claim lands starts no host or settings read", async (t) => {
  const f = fixture(t);
  const reads: string[] = [];
  f.use("refresh", async id => { reads.push(`host ${id}`); return f.agent; });
  const worker = f.make(async () => { reads.push("settings"); return { ...DEFAULT_SETTINGS }; });
  // The stop, kept so the test awaits it.
  let stopping: Promise<void> | undefined;
  f.onUpdate(result => {
    f.onUpdate(null);
    // Queued once the run waits on the claim, so the stop comes after the
    // claim lands and before the run goes on.
    queueMicrotask(() => { stopping = result.then(() => worker.stop()); });
  });
  await worker.reconcile();
  await worker.idle();
  await present(stopping, "the stop queued behind the claim");
  assert.equal(f.operation.state, "dispatching", "the claim landed");
  assert.deepEqual(reads, [], "no read started after the stop");
  assert.deepEqual([f.sends, f.timers.pending], [0, 0]);
  f.reporter.assertReports([]);
});

test("a gateway fault before the dispatch marker is retried; nothing is sent until it passes", async (t) => {
  const f = fixture(t), worker = f.make();
  const compact = f.own.compact;
  f.use("compact", async () => { throw new Error("observer preparation timed out"); });
  await worker.reconcile();
  assert.equal(f.operation.state, "requested");
  assert.equal(f.operation.attempt, 1);
  f.reporter.assertReports([], "a fault that is retried is not reported");
  f.use("compact", compact);
  await f.clock.jump(2000); await worker.reconcile();
  assert.equal(f.operation.state, "succeeded");
  assert.equal(f.sends, 1);
});

test("a stale read cannot skip a faulted operation's retry wait", async (t) => {
  const f = fixture(t), worker = f.make();
  const stale = f.snapshot;
  const compact = f.own.compact;
  f.use("compact", async () => { throw new Error("observer preparation timed out"); });
  await worker.reconcile();
  assert.equal(f.operation.state, "requested");
  const attempt = f.operation.attempt;
  assert.ok(present(f.operation.nextAttemptAt, "the retry's time") > 1000, "the fault scheduled a retry");
  const calls = f.calls.length;
  f.use("compact", compact);
  // This reconcile's snapshot predates the fault, so only the claim can see the wait.
  f.readStaleOnce(stale);
  await worker.reconcile();
  assert.equal(f.calls.length, calls, "the stale snapshot cannot start the retry early");
  assert.equal(f.operation.attempt, attempt, "the faulted attempt is not claimed twice");
  assert.equal(f.operation.state, "requested");
  await f.clock.jump(2000);
  await worker.reconcile();
  assert.equal(f.operation.state, "succeeded");
  assert.equal(f.operation.attempt, present(attempt, "the faulted attempt") + 1);
  worker.stop();
});

test("a refusal ends the attempt without retry and records that nothing was sent", async (t) => {
  for (const [reason, code] of [["Claude is still working", "claude_working"],
    ["Compaction already running for this conversation", "compaction_running"],
    ["Claude observer unavailable", "observer_other_session"]] as const) {
    const f = fixture(t), worker = f.make();
    f.use("compact", async () => { throw new Refusal(reason, code); });
    await worker.reconcile();
    assert.equal(f.operation.state, "failed", reason);
    assert.equal(f.operation.result?.code, "failed_before_dispatch", reason);
    assert.equal(f.operation.result.reason, refusalReason(code), reason);
    assert.equal(f.operation.evidence?.dispatchStartedAt, undefined, reason);
    f.reporter.assertReports([], "a refusal is not reported as a fault");
  }
});

test("a failure after the dispatch marker is recorded as sent", async (t) => {
  const f = fixture(t), worker = f.make();
  f.use("compact", async (_id, _expected, execution) => {
    await execution.dispatch({}, unabandoned, Infinity);
    return { status: "failed", reason: "compaction_failed", detail: "Compact turn failed" };
  });
  await worker.reconcile();
  assert.equal(f.operation.state, "failed");
  assert.equal(f.operation.result?.code, "failed_after_dispatch");
});

test("a new worker takes over the claim and fences the earlier one", async (t) => {
  const f = fixture(t);
  f.operation.owner = "earlier-worker";
  await f.make().reconcile();
  assert.equal(f.sends, 1);
  assert.equal(f.operation.state, "succeeded");
  assert.equal(f.operation.owner, undefined);
});

test("stopped workers cannot publish late results over recovered operations", async (t) => {
  const f = fixture(t), first = f.make();
  // The send, held once it has started, and the outcome the test then gives it.
  const sending = gate(f.scope), outcome = held<CompactOutcome>(f.scope);
  f.use("compact", async (_id, _expected, execution) => {
    await execution.dispatch({}, unabandoned, Infinity);
    await sending.pass();
    return outcome.promise;
  });
  const running = first.reconcile();
  await sending.reached;
  first.stop(); f.recover();
  const second = f.make();
  f.evidence = { status: "failed", reason: "compaction_failed", detail: "native rejection" };
  await second.reconcile();
  sending.release();
  outcome.resolve({ status: "completed", reason: "completed", detail: "stale worker" });
  await running;
  assert.equal(f.operation.state, "failed");
});

test("restarts cannot extend the send deadline", async (t) => {
  const f = fixture(t);
  f.operation.state = "dispatching";
  f.operation.attempt = 7;
  await f.clock.jump(180_000);
  f.recover();
  await f.make().reconcile();
  assert.equal(f.operation.state, "expired");
  assert.equal(f.sends, 0);
});

test("checkpointed evidence can finish recovery before host attachment", async (t) => {
  const f = fixture(t);
  f.operation.evidence = { dispatchStartedAt: 1000, boundary: true, turnId: "our-turn" };
  f.operation.state = "observing";
  f.evidence = { status: "completed", reason: "completed", detail: "durable evidence" };
  await f.make().reconcile(false);
  assert.equal(f.operation.state, "succeeded");
  assert.equal(f.sends, 0);
});

test("a send late in its window is observed until exactly 3 minutes after its dispatch marker, and evidence until then completes it", async (t) => {
  for (const evidence of [false, true]) {
    const f = fixture(t);
    f.operation.sendBy = 1000 + 10_000; // e.g. the end of an automatic delivery window
    const sending = gate(f.scope);
    f.use("compact", async (_id, _expected, execution) => {
      await sending.pass();
      await execution.dispatch({}, unabandoned, Infinity);
      return { status: "unknown", reason: "unconfirmed", detail: "send unconfirmed" };
    });
    const worker = f.make();
    const first = worker.reconcile();
    await sending.reached;
    // The send reaches its dispatch marker 9 seconds in, a second before its send deadline.
    await f.clock.to(9_000);
    sending.release();
    await first;
    const dispatchedAt = present(f.operation.evidence?.dispatchStartedAt, "the dispatch marker");
    assert.equal(dispatchedAt, 10_000);
    await f.clock.to(f.clock.elapsedAt(dispatchedAt + 179_999));
    await worker.reconcile();
    assert.equal(f.operation.state, "observing", "past the send deadline, still within 3 minutes of the marker");
    if (evidence) {
      // Matching evidence in the last millisecond of observation, long after the send deadline.
      f.evidence = { status: "completed", reason: "completed", detail: "matching native receipt" };
      await worker.reconcile();
      assert.equal(f.operation.state, "succeeded", "evidence after the send deadline still completes the send");
      continue;
    }
    await f.clock.to(f.clock.elapsedAt(dispatchedAt + 180_000));
    await worker.reconcile();
    assert.equal(f.operation.state, "unknown", "observation ends 3 minutes after the marker");
  }
});

test("once sent, a checkpoint is saved past the observation deadline while the worker still holds the request", async (t) => {
  const f = fixture(t);
  let current: boolean | undefined;
  f.use("compact", async (_id, _expected, execution) => {
    const deadline = await execution.dispatch({}, unabandoned, Infinity);
    f.clock.stepWall(deadline - f.time);
    current = execution.current(f.time);
    // The end of a verification, or the withdrawal of a boundary, already under way.
    await execution.checkpoint({ boundary: true, turnId: "turn-a" });
    return { status: "completed", reason: "completed", detail: "matching evidence" };
  });
  await f.make().reconcile();
  assert.equal(current, false, "no new check starts at the deadline");
  assert.equal(f.operation.state, "succeeded");
  assert.equal(f.operation.evidence?.boundary, true);
  f.reporter.assertReports([]);
});

test("an attempt that ends unknown once its observation deadline has come is inspected before it is closed, in the same pass", async (t) => {
  for (const [left, evidence, expected] of [[1, true, "observing"], [0, true, "succeeded"], [-1, true, "succeeded"], [0, false, "unknown"]] as const) {
    const f = fixture(t);
    f.use("compact", async (_id, _expected, execution) => {
      f.clock.stepWall(await execution.dispatch({}, unabandoned, Infinity) - left - f.time);
      return { status: "unknown", reason: "unconfirmed", detail: "live observation ended" };
    });
    if (evidence) f.evidence = { status: "completed", reason: "completed", detail: "matching native receipt" };
    await f.make().reconcile();
    const what = `${left} ms left, ${evidence ? "with" : "without"} evidence`;
    assert.equal(f.operation.state, expected, what);
    assert.equal(f.startsOf("inspect operation-a").length, left > 0 ? 0 : 1, what);
    assert.equal(f.startsOf("send a").length, 1, what);
  }
});

test("sent work is closed only by an inspection that began once its observation deadline had come", async (t) => {
  const f = fixture(t), worker = f.make();
  f.operation.state = "observing";
  f.operation.evidence = { dispatchStartedAt: f.time };
  const inspecting = gate(f.scope);
  f.use("inspect", async () => { await inspecting.pass(); return null; });
  await f.clock.jump(179_999);
  const early = worker.reconcile();
  await inspecting.reached;
  await f.clock.jump(1);
  inspecting.release();
  await early;
  assert.equal(f.operation.state, "observing", "what was recorded after that inspection read is still to be seen");
  f.use("inspect", async () => ({ status: "completed", reason: "completed", detail: "recorded in the last millisecond" }));
  await worker.reconcile();
  assert.equal(f.operation.state, "succeeded");
});

test("an attempt whose evidence was invalidated ends with its own reason, without another inspection", async (t) => {
  const f = fixture(t);
  f.use("compact", async (_id, _expected, execution) => {
    const deadline = await execution.dispatch({}, unabandoned, Infinity);
    await execution.checkpoint({ invalidated: true });
    f.clock.stepWall(deadline - f.time);
    return { status: "unknown", reason: "observer_changed", detail: "observer changed" };
  });
  f.evidence = { status: "completed", reason: "completed", detail: "matching native receipt" };
  await f.make().reconcile();
  assert.equal(f.operation.state, "unknown");
  assert.equal(f.operation.result?.reason, "observer_changed");
  assert.equal(f.startsOf("inspect operation-a").length, 0);
});

test("sent work is inspected at its observation deadline without a host too, since Claude's refusal is a local record", async (t) => {
  const f = fixture(t), worker = f.make();
  f.operation.state = "observing";
  f.operation.evidence = { dispatchStartedAt: f.time };
  f.evidence = { status: "failed", reason: "query_restarted", detail: "Claude query restarted" };
  await f.clock.jump(179_999);
  await worker.reconcile(false);
  assert.equal(f.operation.state, "observing", "until then it waits for the host");
  assert.equal(f.startsOf("inspect operation-a").length, 0);
  await f.clock.jump(1);
  await worker.reconcile(false);
  assert.equal(f.operation.result?.code, "failed_after_dispatch");
  assert.equal(f.operation.result?.reason, "query_restarted");
});

test("observation ends unknown a fixed time after the dispatch marker", async (t) => {
  const f = fixture(t);
  f.use("compact", async (_id, _expected, execution) => {
    await execution.dispatch({}, unabandoned, Infinity);
    return { status: "unknown", reason: "unconfirmed", detail: "send unconfirmed" };
  });
  const worker = f.make();
  await worker.reconcile();
  await f.clock.jump(179_999); await worker.reconcile();
  assert.equal(f.operation.state, "observing");
  await f.clock.jump(1); await worker.reconcile();
  assert.equal(f.operation.state, "unknown");
});

test("an unreadable observer or settings is retried, never read as a changed session", async (t) => {
  for (const fault of ["observer", "settings"] as const) {
    const f = fixture(t);
    if (fault === "observer") f.use("refresh", async () => ({ ...f.agent, activityKey: null, observer: { kind: "torn", directory: "/unused" } }));
    const worker = fault === "settings" ? f.make(async () => null) : f.make();
    await worker.reconcile();
    assert.equal(f.operation.state, "requested", fault);
    assert.equal(f.operation.attempt, 1, fault);
    assert.equal(f.operation.result, null, fault);
    assert.equal(f.sends, 0, fault);
    worker.stop();
    f.reporter.assertReports([ofOperationA(fault === "settings" ? anInstanceOf(SettingsUnavailable)
      : anInstanceOf(ObserverFileFault, { code: "mid_write" }))], `${fault}: the request's cause is reported when the worker stops`);
  }
});

// Settings that cannot be read are a fault of their own type: retried, and the
// cause of the request's expiry once its send deadline passes.
test("unreadable settings are retried as their own fault and are the cause an expired request reports", async (t) => {
  const f = fixture(t);
  const worker = f.make(async () => null);
  await worker.reconcile();
  assert.equal(f.operation.state, "requested");
  await f.clock.jump(180_000);
  await worker.reconcile();
  assert.equal(f.operation.state, "expired");
  assert.equal(f.sends, 0);
  f.reporter.assertReports([ofOperationA(anInstanceOf(SettingsUnavailable, { name: "SettingsUnavailable" }))]);
});

test("a checkpoint after the worker's ownership expired fails with its own type, naming the operation", async (t) => {
  const f = fixture(t);
  let refused: unknown;
  f.use("compact", async (_id, _expected, execution) => {
    f.clock.stepWall(180_000); // the wall time this fake spends, within one moment of the timers
    refused = await execution.checkpoint({ boundary: false }).then(() => null, (error: unknown) => error);
    throw refused;
  });
  await f.make().reconcile();
  assertSame(refused, anInstanceOf(OwnershipExpired, { name: "OwnershipExpired", operationId: "operation-a" }));
  assert.equal(f.operation.evidence?.dispatchStartedAt, undefined, "the marker was never written");
  assert.equal(f.operation.state, "expired");
  f.reporter.assertReports([ofOperationA(refused)]);
});

test("a finished operation retires its native request, so it cannot claim a later /compact", async (t) => {
  const f = fixture(t);
  const released: string[] = [];
  f.use("release", async operation => { released.push(`${operation.id}:${operation.state}`); });
  f.operation.evidence = { native: { id: "operation-a", launchId: "launch", generation: "generation",
    sessionId: "native", revision: 1 }, dispatchStartedAt: 1000 };
  f.operation.state = "observing";
  await f.clock.jump(180_000);
  await f.make().reconcile();
  assert.equal(f.operation.state, "unknown");
  assert.deepEqual(released, ["operation-a:unknown"]);
});

test("a fault after the dispatch marker never expires the work as unsent, even past the send deadline", async (t) => {
  const f = fixture(t);
  f.use("compact", async (_id, _expected, execution) => {
    f.clock.stepWall(100_000); // the wall time this fake spends, within one moment of the timers
    await execution.dispatch({}, unabandoned, Infinity);
    f.clock.stepWall(90_000); // past the send deadline (181 s), inside the observation (281 s)
    f.failReads = 1; // the worker's own read after the outcome fails
    return { status: "unknown", reason: "unconfirmed", detail: "send unconfirmed" };
  });
  await f.make().reconcile();
  assert.equal(f.operation.state, "observing", "marked work is observed, not expired");
  assert.equal(f.operation.result, null);
  f.reporter.assertReports([ofOperationA(f.readFailure)]);
});

test("conversations run independently: a held send does not delay another conversation", async (t) => {
  const f = fixture(t, { agents: ["a", "b"] });
  const heldA = held<void>(f.scope);
  f.hook("a", async execution => {
    await execution.dispatch({}, unabandoned, Infinity);
    f.record("a:marker");
    await heldA.promise;
    f.record("a:release");
    return { status: "completed", reason: "completed", detail: "A completed" };
  });
  const running = f.make().reconcile();
  await f.until(() => f.operationById("operation-b").state === "succeeded");
  assert.equal(f.operationById("operation-a").state, "observing");
  assert.equal(f.sends, 1, "only B has completed its send while A is held");
  assert.ok(f.events.includes("b:send"), "B is sent while A is still held");
  assert.ok(!f.events.includes("a:release"), "A has not been released yet");
  heldA.resolve();
  await running;
  assert.equal(f.operationById("operation-a").state, "succeeded");
  assert.equal(f.sends, 2, "exactly one send per operation");
  assert.deepEqual(f.calls.toSorted(), ["a", "b"]);
});

test("a fault in one conversation is retried without delaying another conversation", async (t) => {
  const f = fixture(t, { agents: ["a", "b"] });
  f.hook("a", async () => { throw new Error("observer preparation timed out"); });
  const worker = f.make();
  await worker.reconcile();
  assert.equal(f.operationById("operation-b").state, "succeeded");
  assert.equal(f.operationById("operation-a").state, "requested");
  assert.ok(present(f.operationById("operation-a").nextAttemptAt, "A's retry time") > 1000, "A's retry is scheduled in the future");
  assert.equal(f.operationById("operation-a").evidence?.dispatchStartedAt, undefined, "A sent nothing before its marker");
  assert.equal(f.sends, 1, "only B was sent");
  const retryAt = present(f.operationById("operation-a").nextAttemptAt, "A's retry time");
  const save = await f.retrySaved("operation-a");
  // operation-a's first backoff: the 1-second base plus its 87 ms jitter.
  assert.equal(save.at, 1_087);
  f.hook("a", null);
  // A's retry wakes itself at its saved time.
  await f.wakesAt(save, "send a");
  await f.until(() => f.operationById("operation-a").state === "succeeded");
  assert.equal(f.operationById("operation-a").evidence?.dispatchStartedAt, retryAt, "sent on its retry, at the saved time");
  assert.equal(f.sends, 2, "A is sent once on its retry");
});

test("an ambiguous send stays observable without delaying another conversation", async (t) => {
  const f = fixture(t, { agents: ["a", "b"] });
  f.hook("a", async execution => {
    await execution.dispatch({}, unabandoned, Infinity);
    return { status: "unknown", reason: "unconfirmed", detail: "send timed out" };
  });
  const worker = f.make();
  await worker.reconcile();
  assert.equal(f.operationById("operation-a").state, "observing");
  assert.equal(f.operationById("operation-b").state, "succeeded");
  assert.equal(f.operationById("operation-a").attempt, 1);
  await f.clock.jump(60_000);
  await worker.reconcile();
  assert.equal(f.operationById("operation-a").state, "observing");
  assert.equal(f.calls.filter(id => id === "a").length, 1, "ambiguous work is never resent");
});

test("overlapping checkpoints and completions of two conversations keep both evidences and results", async (t) => {
  const f = fixture(t, { agents: ["a", "b"] });
  const heldA = held<void>(f.scope), heldB = held<void>(f.scope);
  f.hook("a", async execution => {
    await execution.dispatch({ turnId: "turn-a" }, unabandoned, Infinity);
    f.record("a:checkpointed");
    await heldA.promise;
    return { status: "completed", reason: "completed", detail: "A completed" };
  });
  f.hook("b", async execution => {
    await execution.dispatch({ boundary: true }, unabandoned, Infinity);
    f.record("b:checkpointed");
    await heldB.promise;
    return { status: "completed", reason: "completed", detail: "B completed" };
  });
  const running = f.make().reconcile();
  await f.until(() => f.events.includes("a:checkpointed") && f.events.includes("b:checkpointed"));
  assert.equal(f.operationById("operation-a").state, "observing");
  assert.equal(f.operationById("operation-b").state, "observing");
  heldA.resolve();
  await f.until(() => f.operationById("operation-a").state === "succeeded");
  assert.equal(f.operationById("operation-b").state, "observing", "B is still held");
  heldB.resolve();
  await running;
  assert.equal(f.operationById("operation-a").state, "succeeded");
  assert.equal(f.operationById("operation-b").state, "succeeded");
  assert.deepEqual(f.operationById("operation-a").evidence,
    { dispatchStartedAt: f.time, turnId: "turn-a", invalidated: false });
  assert.deepEqual(f.operationById("operation-b").evidence,
    { dispatchStartedAt: f.time, boundary: true, invalidated: false });
  assert.equal(f.operationById("operation-a").result?.code, "completed");
  assert.equal(f.operationById("operation-b").result?.code, "completed");
});

test("concurrent reconciles start each operation only once", async (t) => {
  const f = fixture(t);
  const send = held<void>(f.scope);
  f.hook("a", async execution => {
    await execution.dispatch({}, unabandoned, Infinity);
    await send.promise;
    return { status: "completed", reason: "completed", detail: "completed" };
  });
  const worker = f.make();
  const first = worker.reconcile(), second = worker.reconcile();
  // Both reconciles have passed the claim point by the time the run observes.
  await f.until(() => f.operation.state === "observing");
  assert.equal(f.calls.filter(id => id === "a").length, 1);
  send.resolve();
  await waitAll([first, second]);
  assert.equal(f.operation.state, "succeeded");
  assert.equal(f.calls.filter(id => id === "a").length, 1);
});

test("restart recovers operations in different phases independently", async (t) => {
  const f = fixture(t, { agents: ["a", "b", "c"] });
  const b = f.operationById("operation-b"), c = f.operationById("operation-c");
  b.state = "dispatching";
  b.evidence = { dispatchStartedAt: 1000 };
  c.state = "observing";
  c.evidence = { dispatchStartedAt: 1000 - 180_001 };
  f.evidence = operation => operation.id === "operation-b"
    ? { status: "completed", reason: "completed", detail: "matching persisted evidence" } : null;
  f.recover();
  assert.equal(f.operationById("operation-b").state, "observing");
  assert.equal(f.operationById("operation-c").state, "observing");
  await f.make().reconcile();
  assert.equal(f.operationById("operation-a").state, "succeeded");
  assert.equal(f.operationById("operation-b").state, "succeeded");
  assert.equal(f.operationById("operation-c").state, "unknown");
  assert.equal(f.operationById("operation-c").result?.code, "unknown");
  assert.deepEqual(f.calls, ["a"], "only the requested operation was sent");
  assert.equal(f.sends, 1);
});

test("a stopped worker cannot publish late results for any of several operations", async (t) => {
  const f = fixture(t, { agents: ["a", "b"] });
  const outcomeA = held<CompactOutcome>(f.scope), outcomeB = held<CompactOutcome>(f.scope);
  f.hook("a", async execution => {
    await execution.dispatch({}, unabandoned, Infinity);
    f.record("a:checkpointed");
    return outcomeA.promise;
  });
  f.hook("b", async execution => {
    await execution.dispatch({}, unabandoned, Infinity);
    f.record("b:checkpointed");
    return outcomeB.promise;
  });
  const first = f.make();
  const running = first.reconcile();
  await f.until(() => f.events.includes("a:checkpointed") && f.events.includes("b:checkpointed"));
  first.stop();
  f.recover();
  f.evidence = () => ({ status: "failed", reason: "query_restarted", detail: "native rejection" });
  await f.make().reconcile();
  assert.equal(f.operationById("operation-a").state, "failed");
  assert.equal(f.operationById("operation-b").state, "failed");
  outcomeA.resolve({ status: "completed", reason: "completed", detail: "stale worker" });
  outcomeB.resolve({ status: "completed", reason: "completed", detail: "stale worker" });
  await running;
  assert.equal(f.operationById("operation-a").state, "failed");
  assert.equal(f.operationById("operation-b").state, "failed");
  assert.equal(f.operationById("operation-a").result?.reason, "query_restarted");
  assert.equal(f.operationById("operation-b").result?.reason, "query_restarted");
});

test("a confirmed query-restart refusal finishes as failed_after_dispatch after restart without resending", async (t) => {
  for (const kind of ["manual", "automatic"] as const) {
    const f = fixture(t);
    const released: string[] = [];
    f.use("release", async operation => { released.push(`${operation.id}:${operation.state}`); });
    f.operation.kind = kind;
    f.operation.state = "observing";
    f.operation.evidence = {
      dispatchStartedAt: 1000,
      native: { id: f.operation.id, launchId: "launch", generation: "gen-1", sessionId: "native", revision: 1 },
    };
    f.recover();
    f.evidence = { status: "failed", reason: "query_restarted", detail: "Claude query restarted before compaction ran" };
    await f.make().reconcile();
    assert.equal(f.operation.state, "failed", kind);
    assert.equal(f.operation.result?.code, "failed_after_dispatch", kind);
    assert.equal(f.operation.result.reason, "query_restarted", kind);
    assert.equal(f.sends, 0, `${kind}: reconciliation must not send again`);
    assert.deepEqual(released, [`${f.operation.id}:failed`], kind);
  }
});

test("a request an earlier instance left prepared is kept only while its operation may still be observed", () => {
  const base: StoredOperation = { id: "op", agentId: "a", revision: "rev", target: { sessionId: "native", activityKey: null },
    kind: "manual", state: "observing", createdAt: 1, updatedAt: 1, result: null, inputFingerprint: null };
  const native = { id: "op", launchId: "launch", generation: "generation", sessionId: "native", revision: 1 };
  const marked = (operation: Partial<StoredOperation>, preparation?: string): StoredOperation => ({ ...base, ...operation,
    evidence: { dispatchStartedAt: 1, native: { ...native, ...(preparation ? { preparation } : {}) } } });
  const unmarked = (operation: Partial<StoredOperation>): StoredOperation => ({ ...base, ...operation,
    evidence: { native: { ...native, preparation: "p" } } });
  const request = (preparation?: string) => ({ id: "op", ...(preparation ? { preparation } : {}) });
  // Possibly sent and still observed: the observer needs the request to attribute its outcome.
  assert.equal(leftoverRetirement(request("p"), marked({ state: "observing" }, "p")), null);
  assert.equal(leftoverRetirement(request(), marked({ state: "observing" })), null,
    "evidence from an earlier release names no preparation, so the request is kept");
  assert.equal(leftoverRetirement(request(), marked({ state: "observing" }, "p")), null,
    "a request from an earlier release names no preparation, so it is matched by its operation");
  // Another preparation of a possibly sent operation is not what it sent against.
  assert.deepEqual(leftoverRetirement(request("q"), marked({ state: "observing" }, "p")), { sent: true });
  // Pending without the marker: the earlier instance never sent it, and a retry prepares anew.
  for (const state of ["requested", "dispatching"] as const)
    assert.deepEqual(leftoverRetirement(request("p"), unmarked({ state })), { sent: false }, state);
  // Finished: retired as the worker's release would, sent once the marker exists.
  for (const state of ["succeeded", "failed", "unknown"] as const)
    assert.deepEqual(leftoverRetirement(request("p"), marked({ state, result: { code: "unknown", message: "m" } }, "p")),
      { sent: true }, state);
  assert.deepEqual(leftoverRetirement(request("p"), unmarked({ state: "expired",
    result: { code: "expired_before_dispatch", message: "m" } })), { sent: false });
  // An operation no longer retained ended at least the retention period ago.
  assert.deepEqual(leftoverRetirement(request("p"), undefined), { sent: false });
});

// Faults a gateway hands to the run that started its work, as a wait that
// already ended or a cleanup step would hand them.
test("a fault an attempt's work met explains the run's fault in place of the deadline that ended its wait", async (t) => {
  const f = fixture(t), worker = f.make();
  const late = new Error("EACCES: request.json");
  f.hook("a", async execution => {
    // The wait on the work ended at its deadline; the work then failed.
    execution.fault(late);
    throw new HostTimeout("agent");
  });
  await worker.reconcile();
  assert.equal(f.operation.state, "requested", "a fault before the marker is retried");
  f.reporter.assertReports([], "a retried fault is not reported");
  // Time moves past the send deadline at once, as a busy event loop finds
  // it: the retry's wake-up then runs once, and expires the request.
  await f.clock.tick(200_000);
  await f.until(() => f.operation.state === "expired");
  // The woken run has ended, its reports with it.
  await f.clock.drained();
  f.reporter.assertReports([ofOperationA(late)], "the fault that ended the request is the work's own, not the deadline");
  worker.stop();
});

test("a fault an attempt's work hands over while the run classifies its own fault is kept with it", async (t) => {
  const f = fixture(t), worker = f.make();
  let execution: ExecutionContext | undefined;
  f.hook("a", async current => { execution = current; throw new HostTimeout("agent"); });
  // Held as the classification saves the retry.
  const classifying = f.holdCommit(retrying);
  const run = worker.reconcile();
  await classifying.reached;
  const late = new Error("EACCES: request.json");
  assert.ok(execution, "the run handed the gateway its execution");
  execution.fault(late);
  classifying.release();
  await run;
  assert.equal(f.operation.state, "requested", "a fault before the marker is retried");
  f.reporter.assertReports([], "a retried fault is not reported");
  // Time moves past the send deadline at once, as a busy event loop finds
  // it: the retry's wake-up then runs once, and expires the request.
  await f.clock.tick(200_000);
  await f.until(() => f.operation.state === "expired");
  // The woken run has ended, its reports with it.
  await f.clock.drained();
  f.reporter.assertReports([ofOperationA(late)], "the fault the work met during classification ends the request, not the deadline");
  worker.stop();
});

test("a fault an attempt's work hands over while its expiry is saved still takes the deadline's place", async (t) => {
  const f = fixture(t), worker = f.make();
  let execution: ExecutionContext | undefined;
  f.hook("a", async current => {
    execution = current;
    // The wait ended at the send deadline, so the request expires.
    f.clock.stepWall(200_000); // the wall time this fake spends, within one moment of the timers
    throw new HostTimeout("agent");
  });
  // Held as the expiry's terminal write saves it.
  const expiring = f.holdCommit(expired);
  const run = worker.reconcile();
  await expiring.reached;
  const late = new Error("EACCES: request.json");
  assert.ok(execution, "the run handed the gateway its execution");
  execution.fault(late);
  expiring.release();
  await run;
  assert.equal(f.operation.state, "expired");
  f.reporter.assertReports([ofOperationA(late)], "the work's own fault ends the request, reported once");
  worker.stop();
});

test("a stop that interrupts a run's expiry still reports the fault its work met", async (t) => {
  const f = fixture(t), worker = f.make();
  const late = new Error("EACCES: request.json");
  f.hook("a", async execution => {
    execution.fault(late);
    f.clock.stepWall(200_000); // the wall time this fake spends, within one moment of the timers
    throw new HostTimeout("agent");
  });
  const expiring = f.holdCommit(expired);
  const run = worker.reconcile();
  await expiring.reached;
  worker.stop();
  expiring.release();
  await run;
  f.reporter.assertReports([ofOperationA(late)], "no later expiry will report it, so the run does");
});

for (const landed of [false, true]) test(`the fault that ends a request is still reported when the expiry's first save fails ${landed ? "after" : "before"} it landed`, async (t) => {
  const f = fixture(t), worker = f.make();
  const met = new Error("EACCES: request.json"), disk = new Error("EIO: state file");
  f.hook("a", async () => { f.clock.stepWall(200_000); throw met; }); // the wall time this fake spends, within one moment of the timers
  // The expiry's terminal write fails once.
  f.failCommit(disk, expired, landed);
  await worker.reconcile();
  f.reporter.assertReports([ofOperationA(disk)], "the failed save is reported");
  await worker.reconcile();
  assert.equal(f.operation.state, "expired");
  f.reporter.assertReports([ofOperationA(disk), ofOperationA(met)], "the expiry written again reports the fault that ended the request");
  worker.stop();
});

test("a fault an earlier run's work meets after that run ended is reported at once, even while a retry runs", async (t) => {
  const scope = cleanupScope(t);
  const f = fixture(t), worker = f.make();
  let earlier: ExecutionContext | undefined;
  f.hook("a", async execution => { earlier = execution; throw new Error("EBUSY"); });
  await worker.reconcile();
  assert.equal(f.operation.state, "requested");
  const held = gate(scope);
  f.hook("a", async execution => {
    assert.notEqual(execution, earlier, "each run is its own execution");
    await held.pass();
    return { status: "completed", reason: "completed", detail: "matching evidence" };
  });
  // The retry wakes itself when due.
  await f.clock.jump(2_000);
  await held.reached;
  const late = new Error("EIO: retirement of the earlier preparation");
  assert.ok(earlier, "the first run handed the gateway its execution");
  earlier.fault(late);
  earlier.fault(new Refusal("Claude is still working", "claude_working"));
  f.reporter.assertReports([ofOperationA(late)], "the earlier run's fault is its own and is reported; a refusal never is");
  held.release();
  await f.until(() => f.operation.state === "succeeded");
  // The woken run has ended, its reports with it.
  await f.clock.drained();
  f.reporter.assertReports([ofOperationA(late)]);
  worker.stop();
});

test("a cleanup failure is reported when it happens, and leaves the run's outcome alone", async (t) => {
  const f = fixture(t), worker = f.make();
  const cleanup = new Error("EIO: subscription release");
  f.hook("a", async execution => {
    execution.cleanupFault(cleanup);
    await execution.dispatch({}, unabandoned, Infinity);
    return { status: "completed", reason: "completed", detail: "matching evidence" };
  });
  await worker.reconcile();
  assert.equal(f.operation.state, "succeeded");
  f.reporter.assertReports([ofOperationA(cleanup)]);
  worker.stop();
});

test("a fault beside a retried run's own is reported at once, and the run's own if the request expires", async (t) => {
  const f = fixture(t), worker = f.make();
  const thrown = new Error("EBUSY"), beside = new Error("EACCES: request.json");
  f.hook("a", async execution => { execution.fault(beside); throw thrown; });
  await worker.reconcile();
  f.reporter.assertReports([ofOperationA(beside)], "it can no longer become the request's cause");
  // Time moves past the send deadline at once, as a busy event loop finds
  // it: the retry's wake-up then runs once, and expires the request.
  await f.clock.tick(200_000);
  await f.until(() => f.operation.state === "expired");
  // The woken run has ended, its reports with it.
  await f.clock.drained();
  f.reporter.assertReports([ofOperationA(beside), ofOperationA(thrown)]);
  worker.stop();
});

test("a cleanup failure is reported while its run is still going", async (t) => {
  const scope = cleanupScope(t);
  const f = fixture(t), worker = f.make();
  const cleanup = new Error("EIO: subscription release"), held = gate(scope);
  f.hook("a", async execution => {
    execution.cleanupFault(cleanup);
    await held.pass();
    await execution.dispatch({}, unabandoned, Infinity);
    return { status: "completed", reason: "completed", detail: "matching evidence" };
  });
  const run = worker.reconcile();
  await held.reached;
  f.reporter.assertReports([ofOperationA(cleanup)], "it never explains the attempt, so nothing waits for the run to end");
  held.release();
  await run;
  f.reporter.assertReports([ofOperationA(cleanup)]);
  worker.stop();
});

test("a failure the work meets while the expiry is saved is the cause, whatever an earlier run carried", async (t) => {
  const f = fixture(t), worker = f.make();
  const earlier = new Error("EIO: settings");
  f.hook("a", async () => { throw earlier; });
  await worker.reconcile();
  assert.equal(f.operation.state, "requested", "the earlier run's fault is retried");
  let execution: ExecutionContext | undefined;
  f.hook("a", async current => {
    execution = current;
    // The wait ended at the send deadline, so this run expires the request.
    f.clock.stepWall(200_000); // the wall time this fake spends, within one moment of the timers
    throw new HostTimeout("agent");
  });
  // The retry wakes itself when due; held as its expiry's terminal write saves it.
  const expiring = f.holdCommit(expired);
  await f.clock.jump(2_000);
  await expiring.reached;
  const late = new Error("EACCES: request.json");
  assert.ok(execution, "the run handed the gateway its execution");
  execution.fault(late);
  expiring.release();
  await f.until(() => f.operation.state === "expired");
  // The woken run has ended, its reports with it.
  await f.clock.drained();
  f.reporter.assertReports([ofOperationA(late)], "this run's own failure ends the request, the same as during classification");
  worker.stop();
});

test("a group of failures counts as its separate failures: one is the cause, the others are reported at once", async (t) => {
  const f = fixture(t), worker = f.make();
  const publication = new Error("EACCES: request.json"), removal = new Error("EPERM: request.json.tmp");
  f.hook("a", async () => {
    throw new AggregateError([publication, removal], "Durable replacement failed and its temporary file could not be removed");
  });
  await worker.reconcile();
  assert.equal(f.operation.state, "requested", "the fault is retried");
  f.reporter.assertReports([ofOperationA(removal)], "the failure beside the cause is reported at once");
  // The retry's own cause replaces it: only the fault that finally ends the request is reported.
  const deadline = new HostTimeout("agent");
  f.hook("a", async () => { throw deadline; });
  await f.clock.jump(2_000);
  await worker.reconcile();
  assert.equal(f.operation.state, "requested");
  worker.stop();
  f.reporter.assertReports([ofOperationA(removal), ofOperationA(deadline)], "the stop reports the cause the request carries; the reporter keeps a deadline quiet");
});

test("a cleanup failure of a retried run is reported once, whatever a later retry carries", async (t) => {
  const f = fixture(t), worker = f.make();
  const cleanup = new Error("EACCES: retiring the request"), deadline = new HostTimeout("agent"), busy = new Error("EBUSY");
  f.hook("a", async execution => { execution.cleanupFault(cleanup); throw busy; });
  await worker.reconcile();
  f.hook("a", async () => { throw deadline; });
  await f.clock.jump(2_000);
  await worker.reconcile();
  assert.equal(f.operation.state, "requested", "the deadline-only retry is retried again");
  worker.stop();
  f.reporter.assertReports([ofOperationA(cleanup), ofOperationA(deadline)],
    "the cleanup failure was reported when it happened; the stop reports the cause the request carries");
});

test("a read already issued when the worker stops still has its failure reported", async (t) => {
  const f = fixture(t), worker = f.make();
  // The host read, which the test fails once the worker has stopped.
  const reading = held<never>(f.scope);
  let started = false;
  f.use("refresh", () => { started = true; f.record("a:read"); return reading.promise; });
  const running = worker.reconcile();
  await f.until(() => started);
  worker.stop();
  await running;
  await worker.idle();
  const defect = new Error("EIO: host read");
  reading.reject(defect);
  await f.until(() => f.errors.includes(defect));
  f.reporter.assertReports([ofOperationA(defect)], "besides the stop itself, only the read's own failure is handed on");
  assert.equal(f.sends, 0);
});

test("a pre-send read that fails after its sibling already failed still reaches the error owner", async (t) => {
  const scope = cleanupScope(t);
  const f = fixture(t);
  const host = new Error("EIO: host read"), late = new Error("EACCES: settings");
  f.use("refresh", async () => { throw host; });
  const settings = gate(scope);
  const worker = f.make(async () => { await settings.pass(); throw late; });
  const run = worker.reconcile();
  await settings.reached;
  settings.release();
  await run;
  assert.equal(f.operation.state, "requested", "the fault is retried before the send deadline");
  f.reporter.assertReports([ofOperationA(late)], "the failure beside the run's cause is reported once");
  worker.stop();
  f.reporter.assertReports([ofOperationA(late), ofOperationA(host)], "the request's cause is reported when the worker stops before it expires");
});

test("a refusal grouped with a sibling's failure still ends the attempt at once, and the failure is reported", async (t) => {
  const scope = cleanupScope(t);
  for (const order of ["refusal first", "failure first"] as const) {
    const f = fixture(t);
    const refusal = new Refusal("Claude observer could not be set up in this session; reopen it", "observer_not_set_up");
    const failure = new Error("EACCES: settings");
    const first = gate(scope);
    f.use("refresh", async () => { if (order === "failure first") await first.pass(); throw refusal; });
    const worker = f.make(async () => { if (order === "refusal first") await first.pass(); throw failure; });
    const run = worker.reconcile();
    await first.reached;
    first.release();
    await run;
    assert.equal(f.operation.state, "failed", `${order}: a refusal is not retried`);
    assert.equal(f.operation.result?.code, "failed_before_dispatch", `${order}: nothing was sent`);
    assert.equal(f.operation.result?.reason, "observer_fault", `${order}: the refusal gives the reason`);
    f.reporter.assertReports([ofOperationA(failure)], `${order}: the failure beside it is reported once`);
  }
});

test("a reconcile whose state read fails rejects with it and reports nothing itself", async (t) => {
  const f = fixture(t);
  f.failReads = 1;
  await assert.rejects(f.make().reconcile(), error => error === f.readFailure);
  f.reporter.assertReports([], "its caller owns the failure, so it is logged once");
});

test("a finished operation's release that fails is reported under its operation; its own deadline is not", async (t) => {
  for (const release of ["fails", "outlasts its wait"] as const) {
    const f = fixture(t);
    const denied = new Error("EACCES: request.json");
    f.use("release", async () => {
      f.record("released");
      if (release === "fails") throw denied;
      await new Promise<never>(() => {});
    });
    f.operation.evidence = { native: { id: "operation-a", launchId: "launch", generation: "generation",
      sessionId: "native", revision: 1 }, dispatchStartedAt: 1000 };
    f.operation.state = "observing";
    await f.clock.jump(180_000);
    const run = f.clock.watch(f.make().reconcile());
    if (release === "outlasts its wait")
      await f.clock.endsAt(run, await f.started("release operation-a") + 5_000, "the reconcile, at the release's bound");
    await run.outcome;
    assert.equal(f.operation.state, "unknown", `${release}: the operation has ended either way`);
    f.reporter.assertReports(release === "fails" ? [ofOperationA(denied)] : [],
      `${release}: a request left prepared by a failed release is visible`);
  }
});

test("an observer fault on the dispatch read is the run's cause as itself, and a failed setup ends the attempt at once", async (t) => {
  const f = fixture(t);
  const eacces = Object.assign(new Error("EACCES: ledger"), { code: "EACCES" });
  f.use("refresh", async () => ({ ...f.agent, observer: { kind: "fault", error: eacces } }));
  const worker = f.make();
  await worker.reconcile();
  assert.equal(f.operation.state, "requested", "a fault is retried until the send deadline");
  await f.clock.jump(180_000);
  await worker.reconcile();
  assert.equal(f.operation.state, "expired");
  f.reporter.assertReports([ofOperationA(eacces)], "the request's cause is the underlying error itself");
  const g = fixture(t);
  g.use("refresh", async () => ({ ...g.agent, observer: { kind: "setup" } }));
  await g.make().reconcile();
  assert.equal(g.operation.state, "failed", "a session whose observer could not be set up is refused at once");
  assert.equal(g.operation.result?.code, "failed_before_dispatch");
  assert.equal(g.sends, 0);
});

test("a dispatch read that fulfills with an observer fault after its bound still reaches the run's owner", async (t) => {
  const scope = cleanupScope(t);
  const f = fixture(t);
  const eacces = new Error("EACCES: ledger");
  const held = gate(scope);
  f.use("refresh", async () => { await held.pass(); return { ...f.agent, observer: { kind: "fault", error: eacces } }; });
  const worker = f.make();
  const run = f.clock.watch(worker.reconcile());
  await held.reached;
  const readAt = await f.started("refresh a");
  await f.clock.endsAt(run, readAt + 5_000, "the run, at the dispatch read's bound");
  assert.equal(f.operation.state, "requested", "the read timed out and is retried");
  held.release();
  await f.until(() => f.errors.includes(eacces));
  f.reporter.assertReports([ofOperationA(eacces)], "the late fault is the work's own failure, handed over as it arrives");
  worker.stop();
  f.reporter.assertReports([ofOperationA(eacces), ofOperationA(anInstanceOf(HostTimeout, { step: "agent" }))],
    "the run's own cause, its read's deadline, is reported when the worker stops");
});

// One test per held read and time left, so each fails on its own.
for (const heldRead of ["refresh a", "settings"] as const) for (const left of [3_000, 60_000]) {
  const bound = left === 3_000 ? "the 3 seconds left before the send deadline" : "5 seconds";
  test(`a dispatch read (${heldRead}) with ${left} ms left before the send deadline waits at most ${bound}`, async (t) => {
    const f = fixture(t);
    f.operation.sendBy = f.time + left;
    // One read is held; the other answers, so the run's end is the held read's bound alone.
    const step = gate(f.scope);
    if (heldRead === "refresh a") f.use("refresh", async id => { await step.pass(); return f.own.refresh(id); });
    const worker = f.make(heldRead === "settings" ? async () => { await step.pass(); return { ...DEFAULT_SETTINGS }; } : undefined);
    const run = f.clock.watch(worker.reconcile());
    await step.reached;
    const readAt = await f.started(heldRead);
    await f.clock.endsAt(run, readAt + (left === 3_000 ? 3_000 : 5_000), `the run, at the ${heldRead} read's bound`);
    // Cut short by the send deadline, the read's end says nothing about it. At
    // its own limit, the plugin's own part is reported as it ends, and the
    // host's is the request's cause, reported as the worker stops.
    const settingsTimeout = ofOperationA(anInstanceOf(LocalTimeout, { step: "settings" }));
    f.reporter.assertReports(left === 60_000 && heldRead === "settings" ? [settingsTimeout] : [], "as the run ends");
    worker.stop();
    f.reporter.assertReports(left === 3_000 ? [] : heldRead === "settings" ? [settingsTimeout]
      : [ofOperationA(anInstanceOf(HostTimeout, { step: "agent" }))], "once the worker stopped");
  });
}

test("a finished operation's release that fails after its run ended is still reported under its operation", async (t) => {
  const scope = cleanupScope(t);
  const f = fixture(t);
  const denied = new Error("EACCES: request.json");
  const held = gate(scope);
  f.use("release", async () => { f.record("released"); await held.pass(); throw denied; });
  f.operation.evidence = { native: { id: "operation-a", launchId: "launch", generation: "generation",
    sessionId: "native", revision: 1 }, dispatchStartedAt: 1000 };
  f.operation.state = "observing";
  await f.clock.jump(180_000);
  const run = f.clock.watch(f.make().reconcile());
  await held.reached;
  await f.clock.endsAt(run, await f.started("release operation-a") + 5_000, "the reconcile, at the release's bound, with it held");
  held.release();
  await f.until(() => f.reporter.reports.length > 0);
  f.reporter.assertReports([ofOperationA(denied)]);
});

test("a conversation that changed before sending fails unsent with the reason for that change", async (t) => {
  const on = DEFAULT_SETTINGS, off = { ...DEFAULT_SETTINGS, enabled: false };
  const cases: [string, (f: Fixture) => void, Settings, string][] = [
    ["not eligible", f => { f.agent.eligible = false; }, on, "conversation_unavailable"],
    ["busy", f => { f.agent.idle = false; }, on, "conversation_busy"],
    ["another revision", f => { f.agent.revision = "another"; }, on, "conversation_changed"],
    ["automation off for an automatic reservation", f => { automatic(f); }, off, "automation_changed"],
  ];
  for (const [name, change, settings, reason] of cases) {
    const f = fixture(t);
    change(f);
    await f.make(async () => settings).reconcile();
    assert.equal(f.operation.result?.code, "failed_before_dispatch", name);
    assert.equal(f.operation.result?.reason, reason, name);
    assert.equal(f.sends, 0, name);
  }
});

test("a manual request whose caller Paseo refuses before sending ends unsent at once, and is no defect", async (t) => {
  const f = fixture(t);
  f.use("refresh", async () => {
    throw new AccountDenied();
  });
  await f.make().reconcile();
  assert.deepEqual([f.operation.state, f.operation.result?.code, f.operation.result?.reason],
    ["failed", "failed_before_dispatch", "conversation_unavailable"]);
  assert.equal(f.sends, 0);
  f.reporter.assertReports([]);
});

test("what fails of the caller's read once the attempt stopped waiting is reported, save Paseo's refusal of the caller", async (t) => {
  const denied = new AccountDenied();
  const unreadable = new Error("EIO");
  for (const [failure, reported] of [[denied, []], [new AggregateError([denied, unreadable]), [unreadable]], [unreadable, [unreadable]]] as const) {
    const f = fixture(t), held = gate(f.scope), worker = f.make();
    f.use("refresh", async () => { await held.pass(); throw failure; });
    const run = f.clock.watch(worker.reconcile());
    await held.reached;
    await f.clock.jump(INSPECT_TIMEOUT_MS);
    await run.outcome;
    worker.stop();
    held.release();
    await f.clock.drained();
    f.reporter.assertReported(all => all.map(({ error }) => error).filter(error => !(error instanceof HostTimeout)), [...reported]);
    assert.equal(f.sends, 0);
  }
});

test("a fault beside Paseo's refusal of the caller is reported, and the request still ends unsent", async (t) => {
  const f = fixture(t);
  const unreadable = new Error("EIO");
  f.use("refresh", async () => {
    throw new AccountDenied();
  });
  await f.make(async () => { throw unreadable; }).reconcile();
  assert.deepEqual([f.operation.state, f.operation.result?.code], ["failed", "failed_before_dispatch"]);
  assert.equal(f.sends, 0);
  f.reporter.assertReports([ofOperationA(unreadable)]);
});

test("every refusal code gives one public reason", () => {
  // Keyed by text so the table can name exactly the codes this release has;
  // the first assertion checks it names every one and nothing else.
  const expected: Record<string, string> = {
    compaction_running: "conversation_busy", session_busy: "conversation_busy", claude_working: "conversation_busy",
    session_unavailable: "conversation_unavailable", session_unidentified: "conversation_unavailable",
    session_ineligible: "conversation_unavailable",
    access_denied: "conversation_unavailable", session_changed: "conversation_changed",
    resume_required: "resume_required", settings_unreadable: "settings_unreadable",
    observer_unreadable: "observer_unreadable", observer_starting: "observer_unreadable",
    // No observer at all in this session: reopening it may load one.
    observer_unavailable: "observer_fault", observer_other_session: "observer_fault", observer_not_set_up: "observer_fault", observer_missing: "observer_fault",
    observer_fault: "observer_fault",
    reservation_cancelled: "automation_changed", policy_changed: "automation_changed",
    cache_window_passed: "automation_changed", idle_delay_exceeds_cache: "automation_changed",
    waiting_for_reply: "automation_changed", waiting_for_turn: "automation_changed",
    context_usage_unknown: "automation_changed",
  };
  assert.deepEqual([...new Set(REFUSAL_CODES)].sort(), Object.keys(expected).sort());
  for (const code of REFUSAL_CODES) assert.equal(refusalReason(code), expected[code], code);
});

// Local work that did not end within its limit is a failure of its own: a stuck
// disk can hold everything after it, the save of the retry included.
const timedOut = (step: LocalTimeout["step"]) => ofOperationA(anInstanceOf(LocalTimeout, { step }));

test("local work that timed out is reported before the retry it leads to is saved, and not again", async (t) => {
  const f = fixture(t), worker = f.make();
  const marker = new LocalTimeout("marker");
  f.hook("a", async () => { throw marker; });
  // The same stuck disk holds the classification's own save.
  const classifying = f.holdCommit(retrying);
  const run = worker.reconcile();
  await classifying.reached;
  f.reporter.assertReports([ofOperationA(marker)], "reported while the save is still held");
  classifying.release();
  await run;
  assert.equal(f.operation.state, "requested", "retried like any fault before the marker");
  worker.stop();
  f.reporter.assertReports([ofOperationA(marker)], "the stop has no cause left to report");
});

test("local work that timed out is reported although a later attempt succeeds", async (t) => {
  const f = fixture(t), worker = f.make();
  const state = new LocalTimeout("state");
  f.hook("a", async () => { throw state; });
  await worker.reconcile();
  f.hook("a", null);
  await f.clock.jump(2_000);
  await f.until(() => f.operation.state === "succeeded");
  await f.clock.drained();
  f.reporter.assertReports([ofOperationA(state)]);
});

test("a settings file that never answers is logged once for its request, through its retries and its expiry", async (t) => {
  const f = fixture(t);
  const lines: { subject: string; error: unknown }[] = [];
  const reporter = createReporter((subject, error) => lines.push({ subject, error }), { now: f.clock.timers.now });
  const worker = f.make(() => new Promise<never>(() => {}), reporter);
  const run = f.clock.watch(worker.reconcile());
  await f.clock.endsAt(run, await f.started("settings") + 5_000, "the first attempt, at its settings read's bound");
  assertSame(lines, [timedOut("settings")], "logged at the first timeout");
  // The host answers all the while, which ends no failure of the plugin's own.
  reporter.hostAnswered();
  await f.clock.jump(200_000);
  assert.equal(f.operation.state, "expired", "the request expires as before");
  assert.ok(f.startsOf("settings").length > 2, "after several more attempts");
  reporter.dispose();
  worker.stop();
  assertSame(lines, [timedOut("settings")], "one line for the request");
});

for (const stuck of ["settings", "state"] as const)
  test(`the policy check's ${stuck} read that times out before the send is reported by name`, async (t) => {
    const f = fixture(t);
    f.operation.kind = "automatic";
    f.operation.reservationEndedAt = f.time - 55 * 60_000;
    f.operation.deliveryExpiresAt = f.time + 180_000;
    // The run reads both once before it asks the policy, which reads them again.
    const reads = { settings: 0, state: 0 };
    const holding = gate(f.scope);
    const second = async (read: keyof typeof reads) => { if (++reads[read] === 2 && read === stuck) await holding.pass(); };
    const worker = f.make(async () => { await second("settings"); return DEFAULT_SETTINGS; });
    f.useRead(async read => { await second("state"); return read(); });
    const run = f.clock.watch(worker.reconcile());
    await holding.reached;
    const readAt = present(f.startsOf(stuck === "state" ? "read" : "settings")[1], "the policy's read");
    await f.clock.endsAt(run, readAt + 5_000, "the run, at the read's bound");
    f.reporter.assertReports([timedOut(stuck)]);
    assert.equal(f.operation.state, "requested");
  });

test("an attempt that only ran out of time leaves the fault an earlier attempt carries", async (t) => {
  const f = fixture(t), worker = f.make();
  const busy = new Error("EBUSY");
  f.hook("a", async () => { throw busy; });
  await worker.reconcile();
  f.hook("a", async () => { f.clock.stepWall(200_000); throw new WindowEnded(); });
  await f.clock.jump(2_000);
  await f.until(() => f.operation.state === "expired");
  await f.clock.drained();
  f.reporter.assertReports([ofOperationA(busy)], "the fault explains the expiry; running out of time does not");
});

// Whatever this run's own failure is and whenever it arrives, it takes the
// place of the fault an earlier run left, which only stood in for it.
for (const when of ["before the run is classified", "while its expiry is saved"] as const)
  for (const [name, own] of [["a failure", new Error("EIO: ledger")], ["a local timeout", new LocalTimeout("observer")]] as const)
    for (const ending of ["expiry", "stop"] as const)
      test(`${name} met ${when} by an attempt that ran out of time replaces an earlier attempt's fault, reported by the ${ending}`, async (t) => {
        const f = fixture(t), worker = f.make();
        f.hook("a", async () => { throw new Error("EBUSY: the earlier attempt's"); });
        await worker.reconcile();
        let execution: ExecutionContext | undefined;
        f.hook("a", async current => {
          execution = current;
          if (when === "before the run is classified") current.fault(own);
          f.clock.stepWall(200_000); // the wall time this fake spends, within one moment of the timers
          throw new WindowEnded();
        });
        const expiring = f.holdCommit(expired);
        await f.clock.jump(2_000);
        await expiring.reached;
        if (when === "while its expiry is saved") present(execution, "the run handed the gateway its execution").fault(own);
        f.reporter.assertReports(own instanceof LocalTimeout ? [ofOperationA(own)] : [],
          "a local timeout is logged at once; any other failure waits for the request to end");
        if (ending === "stop") worker.stop();
        expiring.release();
        await f.clock.drained();
        worker.stop();
        f.reporter.assertReports([ofOperationA(own)], "once, and never the earlier attempt's");
      });

test("a request that only ran out of time expires without a report", async (t) => {
  const f = fixture(t), worker = f.make();
  f.hook("a", async () => { f.clock.stepWall(200_000); throw new WindowEnded(); });
  await worker.reconcile();
  assert.equal(f.operation.state, "expired");
  f.reporter.assertReports([]);
});

test("a local timeout met while the retry is saved is reported at once, and a later failure becomes the request's cause", async (t) => {
  const f = fixture(t), worker = f.make();
  const state = new LocalTimeout("state"), late = new Error("EIO: state");
  let execution: ExecutionContext | undefined;
  f.hook("a", async current => { execution = current; throw new HostTimeout("agent"); });
  const classifying = f.holdCommit(retrying);
  const run = worker.reconcile();
  await classifying.reached;
  const { fault } = present(execution, "the run handed the gateway its execution");
  fault(state);
  fault(late);
  f.reporter.assertReports([ofOperationA(state)], "the later failure is this run's cause, carried as any other");
  classifying.release();
  await run;
  worker.stop();
  f.reporter.assertReports([ofOperationA(state), ofOperationA(late)], "neither again, nor the host timeout they replaced");
});

// A read that outlives its limit can still fail. Its failure is the request's
// cause like any other, on whichever side of the hand-over the two arrive.
for (const [when, early] of [["before the run is classified", 2], ["on either side of the hand-over", 1], ["while its expiry is saved", 0]] as const)
  for (const ending of ["expiry", "stop", "expiry written again"] as const)
    test(`a local timeout is logged at once and the failure after it by the ${ending}, when they arrive ${when}`, async (t) => {
      const f = fixture(t), worker = f.make();
      const own = [new LocalTimeout("observer"), new Error("EIO: ledger")], disk = new Error("EIO: state file");
      let execution: ExecutionContext | undefined;
      f.hook("a", async current => {
        execution = current;
        for (const failure of own.slice(0, early)) current.fault(failure);
        f.clock.stepWall(200_000); // the wall time this fake spends, within one moment of the timers
        throw new HostTimeout("agent");
      });
      const failing = ending === "expiry written again";
      const expiring = f.holdCommit(expired, false, failing ? disk : undefined);
      const run = worker.reconcile();
      await expiring.reached;
      const { fault } = present(execution, "the run handed the gateway its execution");
      for (const failure of own.slice(early)) fault(failure);
      const [timeout, failure] = own.map(ofOperationA);
      f.reporter.assertReports([timeout], "only the timeout, while the expiry is saved");
      if (ending === "stop") worker.stop();
      expiring.release();
      await run;
      if (failing) {
        f.reporter.assertReports([timeout, ofOperationA(disk)], "the failure is kept for the expiry written again");
        await worker.reconcile();
      }
      worker.stop();
      f.reporter.assertReports([timeout, ...failing ? [ofOperationA(disk)] : [], failure], "each once");
    });

for (const [name, failure, reported] of [
  ["a failure", new Error("EIO: settings"), (own: unknown, disk: unknown) => [disk, own]],
  ["a local timeout", new LocalTimeout("settings"), (own: unknown, disk: unknown) => [own, disk]],
] as const) test(`an attempt that ended with ${name} and whose retry was not saved leaves the fault an earlier attempt carries`, async (t) => {
  const f = fixture(t), worker = f.make();
  const earlier = new Error("EBUSY"), disk = new Error("EIO: state file");
  f.hook("a", async () => { throw earlier; });
  await worker.reconcile();
  f.hook("a", async () => { throw failure; });
  f.failCommit(disk, retrying);
  await f.clock.jump(2_000);
  await f.clock.drained();
  const own = reported(failure, disk).map(ofOperationA);
  f.reporter.assertReports(own, "the attempt's own failure and the failed save");
  worker.stop();
  f.reporter.assertReports([...own, ofOperationA(earlier)], "the earlier fault is still the request's");
});

test("a local timeout beside another failure is reported once, and the failure stays the request's cause", async (t) => {
  const f = fixture(t), worker = f.make();
  const state = new LocalTimeout("state"), denied = new Error("EACCES: settings");
  f.hook("a", async () => { throw new AggregateError([state, denied], "two reads failed"); });
  await worker.reconcile();
  f.reporter.assertReports([ofOperationA(state)], "the failure is carried as before");
  worker.stop();
  f.reporter.assertReports([ofOperationA(state), ofOperationA(denied)]);
});

test("a local timeout met after the send is reported while observation goes on", async (t) => {
  const f = fixture(t), worker = f.make();
  const receipt = new LocalTimeout("receipt"), observing = gate(f.scope);
  f.hook("a", async execution => {
    await execution.dispatch({}, unabandoned, Infinity);
    execution.fault(receipt);
    await observing.pass();
    return { status: "completed", reason: "completed", detail: "matching evidence" };
  });
  const run = worker.reconcile();
  await observing.reached;
  f.reporter.assertReports([ofOperationA(receipt)], "while the attempt runs");
  observing.release();
  await run;
  assert.equal(f.operation.state, "succeeded");
  f.reporter.assertReports([ofOperationA(receipt)]);
});
