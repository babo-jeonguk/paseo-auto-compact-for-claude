import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import {
  DEFAULT_SETTINGS,
  SettingsSchema,
  type Settings,
} from "../../shared/settings";
import { FULL_SCAN_INTERVAL_MS, TICK_INTERVAL_MS } from "./scheduler";
import { waitAll } from "../runtime/group";
import { ACCESS_CONFIRMED_MS, host, HostTimeout, local, LocalTimeout, INSPECT_TIMEOUT_MS, MANUAL_REQUEST_MS, pending, staged, Stopped, WindowEnded, type Timers } from "../runtime/deadline";
import { createGateway } from "../paseo/gateway";
import { observerFake } from "../../tests/support/builders";
import { hostAgent, paseoHost } from "../../tests/support/plugin-host";
import { dueAt } from "../compaction/policy";
import { AccountDenied, attributedCauses, causesOf as everyCause } from "../runtime/report";
import { HISTORY_RETENTION_MS, type OperationReceipts } from "../compaction/retention";
import { failuresOf } from "../../tests/support/failures";
import { listOf, refreshOf, type ListFake, type RefreshFake } from "../../tests/support/pending";
import { anInstanceOf, assertSame } from "../../tests/support/same";
import { undefinedHandleTimers } from "../../tests/support/timers";
import { drainer } from "../../tests/support/drained";
import { recorder, testClock, type Call } from "../../tests/support/test-clock";
import { retrySaves, type RetrySave } from "../../tests/support/retry-saves";
import { gate, held, type Gate } from "../../tests/support/gate";
import { present } from "../../tests/support/present";
import { causeChain } from "../../shared/causes";
import { cleanupScope, type ScopeContext } from "../../tests/support/scope";
import { testReporter, type Report } from "../../tests/support/report";
import { reachedAgent, requestsOf, schedulerWithCaller, type TestGateway } from "../../tests/support/requests";
import { type Blocked, type CommandResult, type CompactTarget } from "../../shared/rpc";
import { Refusal, type DispatchGuard, type ExecutionContext, type Gateway, type Observation, type State,
  type StateStore } from "../state/model";

// A conversation the fixture builds: it always has a revision, which a test
// acts on as it observed it.
type Conversation = Observation & { revision: string };
// The revision of a conversation as the scheduler reports it, which a test
// needs to act on what it read.
function revisionOf(agent: { agentId: string; revision: string | null }): string {
  return present(agent.revision, `conversation ${agent.agentId}'s revision`);
}
// The status the scheduler reports for a conversation a test made known to it.
async function sessionOf(s: ReturnType<typeof schedulerWithCaller>, agentId: string) {
  return present(await s.session(agentId), `conversation ${agentId}'s status`);
}
// Why a command changed nothing, or null when it changed something.
const refusalOf = (result: CommandResult) => result.changed ? null : result.refusal;
// The fakes of the gateway a test may replace through the fixture (`use`), so
// the scheduler's calls to them are recorded as the fixture's own are.
type Replaceable = "list" | "refresh" | "compact" | "automatic";
// The state store's functions a test may replace through the fixture (`use`).
type StoreFunction = keyof StateStore;
function fixture(t: ScopeContext) {
  // The scheduler's and its worker's clock and timers, which move only when a
  // test moves them; stored states, recorded calls and reports wake the tests
  // waiting for them, an armed timer does not.
  const clock = testClock();
  // Every call the scheduler makes to the fixture's fakes, whichever fake a
  // test put in place, with when it started and ended.
  const recorded: Call[] = [];
  const record = recorder(clock, recorded);
  // Each retry the scheduler's worker saves, noted as the state it lands is written.
  const retries = retrySaves(clock, recorded);
  let config: Settings | null = { ...DEFAULT_SETTINGS };
  let state: State = { version: 1, disabled: [], jobs: [], operations: [] };
  let calls = 0;
  const sent: string[] = [];
  const compactHolds = new Map<string, () => Promise<void>>();
  const refreshHolds = new Map<string, () => Promise<void>>();
  const listedHolds = new Map<string, () => Promise<void>>();
  // A held settings read, `skip` reads from when it was set.
  let settingsHold: { skip: number; hold: () => Promise<void> } | null = null;
  // A held state read: the first to start once `when` holds; it reads once released.
  let readHold: { when: () => boolean; held: Gate } | null = null;
  // The next state write, held once it has started; it lands once released.
  let writeHold: { held: Gate; carries?: State } | null = null;
  // Receipt removals and sweeps as they start, and the one held until released.
  const receiptCalls: string[] = [];
  const receiptHolds = new Map<string, Gate>();
  // Resource use the optimization promises to bound.
  const counts = {
    reads: 0, writes: 0, lists: 0, settings: 0, settingsEnded: 0, readiness: 0, refreshes: [] as string[],
    reset() {
      this.reads = 0; this.writes = 0; this.lists = 0; this.settings = 0; this.settingsEnded = 0;
      this.readiness = 0; this.refreshes = [];
    },
  };
  let listGate: Promise<void> | null = null;
  // Listings waiting at the gate `holdList` set, and listings running now and
  // at most at once, counted from each call's start to its return.
  let heldLists = 0, activeLists = 0, peakLists = 0;
  // Host reads and listed observations as they start and end, in order, so a
  // test checks from whole calls what ran while another still did.
  const hostCalls: string[] = [];
  // Resolves once nothing is left to run but what the test holds.
  const drained = drainer();
  // What the scheduler reports; a test fails on a report it never read.
  // The test's cleanup scope, which holds the steps the fixture holds.
  const scope = cleanupScope(t);
  const reporter = testReporter(scope, clock.changed);
  const agents: Conversation[] = [
    {
      agentId: "a",
      title: "Session",
      workspace: "/work",
      provider: "claude",
      revision: new Date(clock.now()).toISOString(),
      tokens: 210_000,
      eligible: true,
      idle: true,
      sessionId: "native-a",
    },
  ];
  // The fixture's own state store, unrecorded; the scheduler gets it through
  // `store`, which records each call to whichever store function is in place.
  const ownStore: StateStore = {
    read: async () => {
      counts.reads++;
      const hold = readHold;
      if (hold?.when()) { readHold = null; await hold.held.pass(); }
      return structuredClone(state);
    },
    write: async (next: State) => {
      counts.writes++;
      const hold = writeHold;
      if (hold) { writeHold = null; hold.carries = structuredClone(next); await hold.held.pass(); }
      retries.note(state, next);
      state = structuredClone(next);
      clock.changed();
    },
  };
  const storeInUse: StateStore = { ...ownStore };
  const store: StateStore = {
    read: record("read", () => storeInUse.read()),
    write: record("write", (next: State) => storeInUse.write(next)),
  };
  const compact: TestGateway["compact"] = async (agentId, _expected, execution) => {
    calls++;
    sent.push(agentId);
    execution.submitted();
    clock.changed();
    await compactHolds.get(agentId)?.();
    return { status: "completed", reason: "completed", detail: "same session, completed boundary" };
  };
  // What the gateway returns for a conversation: the host's answer is a copy,
  // while the observer reading is the plugin's own read, whose fault is the
  // very error the observer met.
  const observed = (agent: Observation): Observation =>
    ({ ...structuredClone(agent), ...(agent.observer ? { observer: agent.observer } : {}) });
  const refresh = async (id: string): Promise<Observation | null> => {
    counts.refreshes.push(id);
    hostCalls.push(`read ${id}`);
    clock.changed();
    try {
      await refreshHolds.get(id)?.();
      const agent = agents.find((a) => a.agentId === id);
      return agent ? observed(agent) : null;
    } finally {
      hostCalls.push(`read ${id} ended`);
    }
  };
  const list: ListFake = async (observe) => {
      counts.lists++;
      peakLists = Math.max(peakLists, ++activeLists);
      try {
        const listed = agents.map(observed);
        if (listGate) {
          heldLists++;
          clock.changed();
          await listGate;
          heldLists--;
        }
        for (const agent of listed) {
          hostCalls.push(`listed ${agent.agentId}`);
          observe(agent.agentId, async () => {
            try {
              await listedHolds.get(agent.agentId)?.();
              return agent;
            } finally {
              hostCalls.push(`listed ${agent.agentId} ended`);
            }
          });
        }
      } finally {
        activeLists--;
      }
  };
  // Records a listing, and each conversation it hands over as it does.
  const recordList = (fake: ListFake): Gateway["list"] =>
    listOf(record("list", (observe: Parameters<ListFake>[0]) =>
      fake((agentId, observation) => { record.event(`handover ${agentId}`); observe(agentId, observation); })));
  const ownAutomatic: Gateway["automatic"] = async (expected, _guard, execution) =>
    compact(expected.agentId, expected, execution);
  const gateway: TestGateway = {
    list: recordList(list),
    refresh: refreshOf(record.per, refresh),
    compact: record.per("send", compact),
    automatic: (expected: Observation, guard: DispatchGuard | undefined, execution: ExecutionContext) =>
      record(`automatic ${expected.agentId}`, ownAutomatic)(expected, guard, execution),
  };
  // Passed to the scheduler only by a test that asks for history cleanup.
  const receipts: OperationReceipts = {
    remove: record("remove", async (_agentId: string, operationId: string) => {
      receiptCalls.push(`remove ${operationId}`);
      clock.changed();
      await receiptHolds.get("remove")?.pass();
    }),
    sweep: record("sweep", async () => {
      receiptCalls.push("sweep");
      clock.changed();
      await receiptHolds.get("sweep")?.pass();
    }),
  };
  // Launch prunings as they start; the next one is held or fails when a test says so.
  let launchPrunes = 0;
  let launchPrune: { held?: Gate; error?: Error } = {};
  const pruneLaunches = record("prune", async () => {
    launchPrunes++;
    clock.changed();
    const next = launchPrune;
    launchPrune = {};
    await next.held?.pass();
    if (next.error) throw next.error;
  });
  // `clockStep` steps the wall clock on by that much each time the scheduler
  // reads it, with no elapsed time, so a decision that reads it twice gives its
  // fields two times.
  // Each scheduler a test makes stops when the test ends, however it ends, so no
  // timer it armed runs on into the next test.
  const make = (options: { receipts?: boolean; launches?: boolean; timers?: Timers; clockStep?: number } = {}) => {
    // Registered first, so a test body still running after its test ended
    // cannot start a scheduler the scope would not stop.
    let scheduler: ReturnType<typeof schedulerWithCaller> | undefined;
    scope.defer(() => scheduler?.stop());
    scheduler = schedulerWithCaller({
      store,
      reporter,
      ...options.receipts ? { receipts } : {},
      ...options.launches ? { pruneLaunches } : {},
      gateway,
      settings: record("settings", async () => {
        counts.settings++;
        const held = settingsHold;
        try {
          if (held && held.skip-- === 0) { settingsHold = null; await held.hold(); }
          return config;
        } finally {
          counts.settingsEnded++;
        }
      }),
      now: () => { const at = clock.now(); clock.stepWall(options.clockStep ?? 0); return at; },
      timers: options.timers ?? clock.timers,
    });
    return scheduler;
  };
  const addAgent = (id = "b") => {
    const agent = { ...agents[0], agentId: id, title: `Session ${id}`, sessionId: `native-${id}` };
    agents.push(agent);
    return agent;
  };
  return {
    scope,
    agents,
    // Read-only but for readiness: a test replaces a fake through `use`.
    gateway: gateway as Readonly<Omit<TestGateway, "readiness">> & Pick<Gateway, "readiness">,
    // Puts `fake` in place of the gateway's or the state store's `name`,
    // recorded as the fixture's own fakes are; only the function given is
    // wrapped, so an optional capability stays present or absent as before.
    use<K extends Replaceable | StoreFunction>(name: K,
      fake: K extends StoreFunction ? StateStore[K] : K extends "refresh" ? RefreshFake : K extends "list" ? ListFake
        : NonNullable<TestGateway[K & Replaceable]>) {
      if (name === "read" || name === "write") { Object.assign(storeInUse, { [name]: fake }); return; }
      const replaced: Partial<TestGateway> = name === "list" ? { list: recordList(fake as ListFake) }
        : name === "refresh" ? { refresh: refreshOf(record.per, fake as RefreshFake) }
        : name === "compact" ? { compact: record.per("send", fake as TestGateway["compact"]) }
        : { automatic: (expected, guard, execution) =>
          record(`automatic ${expected.agentId}`, fake as NonNullable<Gateway["automatic"]>)(expected, guard, execution) };
      Object.assign(gateway, replaced);
    },
    // The fixture's own fakes, unrecorded, for a replacement that delegates to
    // them, so one call is recorded once.
    own: { list, refresh, compact, automatic: ownAutomatic, read: ownStore.read, write: ownStore.write },
    clock,
    recorded,
    startsOf: record.startsOf,
    started: record.started,
    nextStart: record.nextStart,
    // Operation `id`'s `nth` retry save, once it has been written.
    retrySaved: (id: string, nth = 0) => retries.saved(id, nth),
    // A retry's wake-up from its save: the scheduler's pass reads the state
    // once, and its claim, a transaction, reads it again before the attempt; a
    // failed attempt's own classification reads it after, in the same turn.
    wakesAt: (save: RetrySave, attempt: string) => retries.wakesAt(save, attempt, { beforeAttempt: 2, inTurn: 3 }),
    // Read-only: a test replaces a store function through `use`.
    store: store as Readonly<StateStore>,
    make,
    addAgent,
    holdCompact(agentId: string, hold: () => Promise<void>) {
      compactHolds.set(agentId, hold);
    },
    holdRefresh(agentId: string, hold: () => Promise<void>) {
      refreshHolds.set(agentId, hold);
    },
    holdSettings(skip: number, hold: () => Promise<void>) {
      settingsHold = { skip, hold };
    },
    // Holds the first state read that starts once `when` holds, before it reads.
    holdRead(when = () => true): Gate {
      const held = gate(scope);
      readHold = { when, held };
      return held;
    },
    // Answers readiness checks with `check`, counting each one.
    readiness(check: NonNullable<Gateway["readiness"]>) {
      gateway.readiness = (...args) => { counts.readiness++; return check(...args); };
    },
    // Holds the next state write once it has started; `carries` is the state it
    // lands once released.
    holdWrite() {
      const hold: { held: Gate; carries?: State } = { held: gate(scope) };
      writeHold = hold;
      return { ...hold.held, carries: () => hold.carries };
    },
    // Holds the next receipt removal or sweep once it has started.
    holdReceipts(kind: "remove" | "sweep"): Gate {
      const held = gate(scope);
      receiptHolds.set(kind, held);
      return held;
    },
    receiptCalls,
    get launchPrunes() { return launchPrunes; },
    // Holds the next launch pruning once it has started.
    holdLaunchPrune(): Gate { const held = gate(scope); launchPrune = { held }; return held; },
    failLaunchPrune(error: Error) { launchPrune = { error }; },
    // What was reported so far; reading it is the test's check.
    get errors() { return reporter.errors; },
    reporter,
    // Hold one listed conversation's observation, not the listing itself.
    holdListed(agentId: string, hold: () => Promise<void>) {
      listedHolds.set(agentId, hold);
    },
    counts,
    // Waits until the condition holds after a stored state, recorded call or report.
    until: clock.until,
    timers: clock.timers,
    // Resolves once a listing waits at the gate `holdList` set.
    listingHeld: () => clock.until(() => heldLists > 0),
    // The most listings that ran at once.
    get peakLists() { return peakLists; },
    hostCalls,
    drained,
    // Hold agent listings (not refreshes) until released.
    holdList() {
      const listing = held<void>(scope);
      listGate = listing.promise;
      return () => { listGate = null; listing.resolve(); };
    },
    get config() {
      return config;
    },
    set config(value: Settings | null) {
      config = value;
    },
    get state() {
      return state;
    },
    get calls() {
      return calls;
    },
    get sent() {
      return sent;
    },
    // The wall clock the scheduler reads.
    get time() {
      return clock.now();
    },
  };
}


async function waitForStatus(f: ReturnType<typeof fixture>, status: State["jobs"][number]["status"]) {
  const agentId = f.state.jobs[0]?.agentId;
  assert.ok(agentId, "expected a job to wait for");
  await waitForAgentStatus(f, agentId, status);
}

function waitForAgentStatus(f: ReturnType<typeof fixture>, agentId: string,
  status: State["jobs"][number]["status"]) {
  return f.until(() => f.state.jobs.find((job) => job.agentId === agentId)?.status === status);
}


// An attempt that never abandons its dispatch marker.
const unabandoned = new AbortController().signal;

test("defaults remain 200,000 tokens and 55 minutes; invalid settings rejected", () => {
  assert.equal(DEFAULT_SETTINGS.threshold, 200_000);
  assert.equal(DEFAULT_SETTINGS.idleMinutes, 55);
  assert.equal(SettingsSchema.safeParse({ threshold: 0 }).success, false);
  assert.equal(SettingsSchema.safeParse({ idleMinutes: 1.5 }).success, false);
});

test("55-minute delay, one execution per ordinary revision, even if summary stays large", async (t) => {
  const f = fixture(t);
  const s = f.make();
  await s.ready;
  await s.observedTurn(f.agents[0]);
  await f.clock.jump(55 * 60_000 - 1);
  await s.tick();
  assert.equal(f.calls, 0);
  await f.clock.jump(1);
  await s.tick();
  assert.equal(f.calls, 1);
  await s.observedTurn(f.agents[0]);
  await s.tick();
  assert.equal(f.calls, 1);
  assert.equal(f.state.jobs[0].status, "completed");
});

test("threshold filtering and unknown context are distinct", async (t) => {
  const f = fixture(t);
  const s = f.make();
  await s.ready;
  f.agents[0].tokens = 199_999;
  assert.equal((await s.list()).length, 0);
  f.agents[0].tokens = null;
  const row = (await s.list())[0];
  assert.equal(row.tokens, null);
  assert.equal(row.status, "blocked");
  assert.equal(
    (await s.compactNow("a", f.agents[0].revision)).status,
    "running"
  );
  await waitForStatus(f, "completed");
  assert.equal(f.calls, 1);
});

test("manual compact ignores automatic context thresholds while automatic dispatch still requires known sufficient usage", async (t) => {
  for (const tokens of [0, 100, 330_876, null]) {
    const f = fixture(t);
    f.config = { ...present(f.config, "the settings"), threshold: 400_000 };
    f.agents[0].tokens = tokens;
    const s = f.make();
    await s.ready;
    await s.observedTurn(f.agents[0]);
    await f.clock.jump(55 * 60_000);
    await s.tick();
    assert.equal(f.calls, 0, `automatic dispatch must not run with ${tokens} tokens`);
    assert.equal((await s.compactNow("a", f.agents[0].revision)).status, "running");
    await waitForStatus(f, "completed");
    assert.equal(f.calls, 1);
  }
});

test("session off survives disappearing rows and scheduler restart", async (t) => {
  const f = fixture(t);
  let s = f.make();
  await s.ready;
  await s.observedTurn(f.agents[0]);
  await s.toggle("a", false);
  f.agents[0].tokens = 100;
  assert.equal((await s.list()).length, 0);
  s.stop();
  s = f.make();
  await s.ready;
  f.agents[0].tokens = 210_000;
  assert.equal((await s.list())[0].enabled, false);
  await f.clock.jump(55 * 60_000);
  await s.tick();
  assert.equal(f.calls, 0);
  await s.toggle("a", true);
  await s.tick();
  assert.equal(f.calls, 1);
});

test("conversation controls include small and unknown sessions but exclude ineligible sessions", async (t) => {
  const f = fixture(t);
  const s = f.make();
  await s.ready;
  f.agents[0].tokens = 100;
  assert.equal((await s.list()).length, 0);
  assert.equal((await s.session("a"))?.tokens, 100);
  await s.toggle("a", false);
  assert.equal((await s.session("a"))?.enabled, false);
  f.agents[0].tokens = null;
  assert.equal((await s.session("a"))?.tokens, null);
  f.agents[0].eligible = false;
  assert.equal(await s.session("a"), null);
  assert.equal(await s.session("missing"), null);
  assert.equal(f.calls, 0);
});

test("global and provider settings are rechecked before dispatch", async (t) => {
  for (const change of [
    { enabled: false },
    { disabledProviders: ["claude"] },
    { threshold: 300_000 },
  ]) {
    const f = fixture(t);
    const s = f.make();
    await s.ready;
    await s.observedTurn(f.agents[0]);
    f.config = { ...DEFAULT_SETTINGS, ...change };
    await f.clock.jump(55 * 60_000);
    await s.tick();
    assert.equal(f.calls, 0);
  }
});

test("delay edits recalculate reservations from observed turn end", async (t) => {
  const f = fixture(t);
  const s = f.make();
  await s.ready;
  await s.observedTurn(f.agents[0]);
  f.config = { ...DEFAULT_SETTINGS, idleMinutes: 10 };
  assert.equal((await s.list())[0].dueAt, f.time + 10 * 60_000);
  await f.clock.jump(10 * 60_000);
  await s.tick();
  assert.equal(f.calls, 1);
});

test("skip only this revision; new activity can schedule again", async (t) => {
  const f = fixture(t);
  const s = f.make();
  await s.ready;
  await s.observedTurn(f.agents[0]);
  const refused = await s.skip("a", "stale");
  assert.deepEqual([refused.changed, refused.changed ? null : refused.refusal, refused.row?.status],
    [false, "reservation_changed", "scheduled"], "a refusal returns the current row");
  const skipped = await s.skip("a", f.agents[0].revision);
  assert.deepEqual([skipped.changed, skipped.row?.status, skipped.row?.skipCause, skipped.row?.dueAt],
    [true, "skipped", "user", null], "a skip returns the row it saved");
  assert.equal(skipped.row?.undoSkip?.dueAt, f.time + 55 * 60_000);
  await f.clock.jump(55 * 60_000);
  await s.tick();
  assert.equal(f.calls, 0);
  f.agents[0].revision = new Date(f.time).toISOString();
  await s.observedTurn(f.agents[0]);
  await f.clock.jump(55 * 60_000);
  await s.tick();
  assert.equal(f.calls, 1);
  assert.equal((await s.list())[0].enabled, true);
});

test("closing a conversation suspends undo without consuming its matching skip", async t => {
  const f = fixture(t), s = f.make();
  await s.ready;
  const live = f.agents[0];
  await s.observedTurn(live);
  await s.skip("a", live.revision);
  const skip = present((await sessionOf(s, "a")).undoSkip, "a reversible skip");
  const before = structuredClone(f.state);
  const closed = requestsOf(s, { ...f.gateway, reach: () => pending(host("agent"),
    Promise.resolve(reachedAgent({ ...live, eligible: false, idle: false }, () => true))) });
  assert.equal(refusalOf(await closed.undoSkip("a", live.revision, skip.id)), "conversation_closed");
  assert.deepEqual(f.state, before);
  assert.equal((await s.undoSkip("a", live.revision, skip.id)).changed, true);
});

test("undo skip preserves the original time and executes only at that time", async (t) => {
  const f = fixture(t), s = f.make();
  await s.ready;
  await s.observedTurn(f.agents[0]);
  const original = present((await sessionOf(s, "a")).dueAt, "a due time");
  await f.clock.jump(5 * 60_000);
  await s.skip("a", f.agents[0].revision);
  const skipped = (await sessionOf(s, "a"));
  assert.equal(skipped.dueAt, null);
  assert.equal(skipped.undoSkip?.dueAt, original);
  assert.equal(skipped.enabled, true);
  const undone = await s.undoSkip("a", revisionOf(skipped), skipped.undoSkip.id);
  assert.deepEqual([undone.changed, undone.row?.status, undone.row?.dueAt, undone.row?.skipCause],
    [true, "scheduled", original, undefined], "undo returns the restored schedule it saved");
  assert.equal((await s.session("a"))?.dueAt, original);
  assert.equal((await s.session("a"))?.undoSkip, null);
  assert.equal(f.calls, 0);
  await f.clock.jump(original - f.time - 1);
  await s.tick();
  assert.equal(f.calls, 0);
  await f.clock.jump(1);
  await s.tick();
  assert.equal(f.calls, 1);
});

test("an old undo request cannot undo a later skip of the same reservation", async (t) => {
  const f = fixture(t), s = f.make();
  await s.ready;
  await s.observedTurn(f.agents[0]);
  const revision = f.agents[0].revision;
  await s.skip("a", revision);
  const first = present((await sessionOf(s, "a")).undoSkip, "the skip's undo").id;
  assert.equal((await s.undoSkip("a", revision, first)).changed, true);
  await s.skip("a", revision);
  const second = present((await sessionOf(s, "a")).undoSkip, "the skip's undo").id;
  assert.notEqual(second, first);
  assert.deepEqual(refusalOf(await s.undoSkip("a", revision, first)), "reservation_changed");
  assert.equal((await s.session("a"))?.status, "skipped");
  assert.equal((await s.undoSkip("a", revision, second)).changed, true);
  assert.deepEqual(refusalOf(await s.undoSkip("a", revision, second)), "reservation_changed");
  assert.deepEqual(refusalOf(await s.undoSkip("a", "another", second)), "reservation_changed");
  assert.equal(f.calls, 0);
});

test("expired, changed, busy, and attempted reservations cannot be unskipped", async (t) => {
  // A conversation read at another revision no longer has this reservation,
  // as skip says; every other change leaves a skip that cannot be reversed.
  type Fixture = ReturnType<typeof fixture>;
  const changes: Array<[(f: Fixture) => void | Promise<void>, "reservation_changed" | "undo_expired"]> = [
    [async (f: Fixture) => { await f.clock.jump(55 * 60_000); }, "undo_expired"],
    [(f: Fixture) => { f.agents[0].revision = "new-revision"; }, "reservation_changed"],
    [(f: Fixture) => { f.agents[0].sessionId = "other-session"; }, "undo_expired"],
    [(f: Fixture) => { f.agents[0].idle = false; }, "undo_expired"],
    [(f: Fixture) => { f.agents[0].eligible = false; }, "undo_expired"],
    [(f: Fixture) => { f.agents.splice(0); }, "undo_expired"],
    [(f: Fixture) => { present(f.config, "the settings").idleMinutes = 60; }, "undo_expired"],
    [(f: Fixture) => { f.config = null; }, "undo_expired"],
    [(f: Fixture) => { f.state.jobs[0].attemptedAt = f.time; }, "undo_expired"],
  ];
  for (const [change, refusal] of changes) {
    const f = fixture(t), s = f.make();
    await s.ready;
    await s.observedTurn(f.agents[0]);
    const revision = f.agents[0].revision;
    await s.skip("a", revision);
    const id = present((await sessionOf(s, "a")).undoSkip, "the skip's undo").id;
    await change(f);
    assert.equal(refusalOf(await s.undoSkip("a", revision, id)), refusal);
    assert.equal((await s.session("a"))?.undoSkip ?? null, null);
    assert.equal(f.state.jobs[0].status, "skipped");
    assert.equal(f.calls, 0);
  }
});

test("permission/activity invalidation permanently removes undo even without a new revision", async (t) => {
  const f = fixture(t), s = f.make();
  await s.ready;
  await s.observedTurn(f.agents[0]);
  await s.skip("a", f.agents[0].revision);
  const id = present((await sessionOf(s, "a")).undoSkip, "the skip's undo").id;
  await s.invalidate("a");
  const row = await sessionOf(s, "a");
  assert.deepEqual([row.status, row.skipCause, row.undoSkip], ["skipped", "changed", null]);
  assert.equal(refusalOf(await s.undoSkip("a", f.agents[0].revision, id)), "reservation_changed");
  assert.equal(f.state.jobs[0].skipCause, "changed");
});

test("undo persists across reload and never re-enables global, provider, or conversation policies", async (t) => {
  const f = fixture(t);
  let s = f.make();
  await s.ready;
  await s.observedTurn(f.agents[0]);
  await s.skip("a", f.agents[0].revision);
  const id = present((await sessionOf(s, "a")).undoSkip, "the skip's undo").id;
  s.stop();
  s = f.make();
  await s.ready;
  assert.equal((await s.session("a"))?.undoSkip?.id, id);
  await s.toggle("a", false);
  const settings = present(f.config, "the settings");
  settings.enabled = false;
  settings.disabledProviders = ["claude"];
  assert.equal((await s.undoSkip("a", f.agents[0].revision, id)).changed, true);
  assert.deepEqual(f.state.disabled, ["a"]);
  assert.equal(settings.enabled, false);
  assert.deepEqual(settings.disabledProviders, ["claude"]);
  assert.equal((await s.session("a"))?.status, "disabled");
  await f.clock.jump(55 * 60_000);
  await s.tick();
  assert.equal(f.calls, 0);
});

test("automatic cancellation and old skips without undo metadata are not restorable", async (t) => {
  const f = fixture(t), s = f.make();
  await s.ready;
  await s.observedTurn(f.agents[0]);
  await s.invalidate("a");
  assert.equal((await s.session("a"))?.undoSkip, null);
  assert.equal(refusalOf(await s.undoSkip("a", f.agents[0].revision, "invented")), "reservation_changed");
  f.state.jobs[0].detail = "This reservation skipped; session policy unchanged";
  assert.equal((await s.session("a"))?.undoSkip, null);
  assert.equal(refusalOf(await s.undoSkip("a", f.agents[0].revision, "invented")), "reservation_changed");
});

test("new prompt, permission/busy state, archive, missing session, and reduced context cancel dispatch", async (t) => {
  for (const change of [
    (f: ReturnType<typeof fixture>) => {
      f.agents[0].revision = new Date(f.time).toISOString();
    },
    (f: ReturnType<typeof fixture>) => {
      f.agents[0].idle = false;
    },
    (f: ReturnType<typeof fixture>) => {
      f.agents[0].eligible = false;
    },
    (f: ReturnType<typeof fixture>) => {
      f.agents.splice(0);
    },
    (f: ReturnType<typeof fixture>) => {
      f.agents[0].tokens = 100;
    },
  ]) {
    const f = fixture(t);
    const s = f.make();
    await s.ready;
    await s.observedTurn(f.agents[0]);
    await f.clock.jump(55 * 60_000);
    change(f);
    await s.tick();
    assert.equal(f.calls, 0);
    assert.equal(f.state.jobs[0].status, "skipped");
    assert.equal(f.state.jobs[0].skipCause, "changed");
  }
});

test("activity hook invalidates old reservation before due time", async (t) => {
  const f = fixture(t);
  const s = f.make();
  await s.ready;
  await s.observedTurn(f.agents[0]);
  await s.invalidate("a");
  await f.clock.jump(55 * 60_000);
  await s.tick();
  assert.equal(f.calls, 0);
});

test("cancelled reservations lose their displayed time and a new turn gets a new time", async (t) => {
  const f = fixture(t);
  const s = f.make();
  await s.ready;
  await s.observedTurn(f.agents[0]);
  assert.equal((await s.list())[0].dueAt, f.time + 55 * 60_000);
  await s.invalidate("a");
  const cancelled = (await s.list())[0];
  assert.equal(cancelled.status, "skipped");
  assert.equal(cancelled.enabled, true);
  assert.equal(cancelled.dueAt, null);
  // A busy overlay must not bring the cancelled time back.
  f.agents[0].idle = false;
  assert.equal((await s.list())[0].dueAt, null);
  f.agents[0].idle = true;
  await f.clock.jump(60_000);
  f.agents[0].revision = new Date(f.time).toISOString();
  await s.observedTurn(f.agents[0]);
  const next = (await s.list())[0];
  assert.equal(next.status, "scheduled");
  assert.equal(next.dueAt, f.time + 55 * 60_000);
});

test("expired and finished reservations have no displayed time", async (t) => {
  for (const status of [
    "expired",
    "skipped",
    "completed",
    "failed",
    "unknown",
    "running",
  ] as const) {
    const f = fixture(t);
    const s = f.make();
    await s.ready;
    await s.observedTurn(f.agents[0]);
    await f.store.write({
      ...f.state,
      jobs: [{ ...f.state.jobs[0], status }],
    });
    assert.equal((await s.list())[0].dueAt, null, status);
  }
});

test("late end event cannot schedule a newer still-running revision", async (t) => {
  const f = fixture(t);
  const s = f.make();
  await s.ready;
  f.agents[0].idle = false;
  await s.observedTurn(f.agents[0]);
  assert.equal(f.state.jobs.length, 0);
  f.agents[0].idle = true;
  f.agents[0].revision = new Date(f.time + 1).toISOString();
  await s.observedTurn(f.agents[0]);
  assert.equal(f.state.jobs.length, 0);
});

test("sleep past delivery window expires instead of replaying", async (t) => {
  const f = fixture(t);
  const s = f.make();
  await s.ready;
  await s.observedTurn(f.agents[0]);
  // A sleep steps the wall clock past the 55-minute delay and its 5-minute
  // delivery window, with no elapsed time.
  f.clock.stepWall(55 * 60_000 + 5 * 60_000 + 1);
  await s.tick();
  assert.equal(f.calls, 0);
  assert.equal(f.state.jobs[0].status, "expired");
});

test("restart preserves future schedules but expires already-due ones", async (t) => {
  const f = fixture(t);
  let s = f.make();
  await s.ready;
  await s.observedTurn(f.agents[0]);
  await f.clock.jump(60_000);
  s.stop();
  s = f.make();
  await s.ready;
  assert.equal(f.state.jobs[0].status, "scheduled");
  await f.clock.jump(54 * 60_000);
  s.stop();
  s = f.make();
  await s.ready;
  await s.tick();
  assert.equal(f.calls, 0);
  assert.equal(f.state.jobs[0].status, "expired");
});

test("ambiguous in-flight restart and failed compact never retry automatically", async (t) => {
  const f = fixture(t);
  let s = f.make();
  await s.ready;
  await s.observedTurn(f.agents[0]);
  // Sent, then the plugin restarts before any evidence arrives.
  let sends = 0;
  f.use("automatic", async (_agent, _guard, execution) => {
    sends++;
    await execution.dispatch({}, unabandoned, Infinity);
    return new Promise(() => {});
  });
  await f.clock.jump(55 * 60_000);
  const sending = s.tick();
  await f.until(() => f.state.operations[0]?.evidence?.dispatchStartedAt !== undefined);
  s.stop();
  // The worker ends its own run at the stop; the tick that started it ends then too.
  assert.equal(await sending, undefined);
  s = f.make();
  await s.ready;
  assert.equal(f.state.operations[0].state, "observing");
  await f.clock.jump(180_001);
  await s.tick();
  assert.equal(f.state.jobs[0].status, "unknown");
  await s.tick();
  assert.equal(sends, 1);
  assert.equal(f.calls, 0);
  assert.equal(
    (await s.compactNow("a", f.agents[0].revision)).status,
    "unknown"
  );
});

test("RPC acceptance or error cannot be promoted to completion by scheduler", async (t) => {
  for (const status of ["unknown", "failed"] as const) {
    const f = fixture(t);
    f.use("automatic", async () => ({
      status,
      reason: status === "failed" ? "compaction_failed" : "unconfirmed",
      detail: "No completed boundary",
    }));
    const s = f.make();
    await s.ready;
    await s.observedTurn(f.agents[0]);
    await f.clock.jump(55 * 60_000);
    await s.tick();
    await s.tick();
    assert.equal(f.state.jobs[0].status, status);
  }
});

test("list and policy edits remain responsive during a compaction; another conversation compacts independently", async (t) => {
  const f = fixture(t);
  f.addAgent("b");
  const step = gate(f.scope);
  f.holdCompact("a", async () => {
    await step.pass();
  });
  const s = f.make();
  await s.ready;
  const run = s.compactNow("a", f.agents[0].revision);
  await step.reached;
  assert.equal((await s.list())[0].status, "running");
  await s.toggle("b", false);
  const b = await s.compactNow("b", f.agents[1].revision);
  assert.equal(b.code, "accepted");
  assert.equal(b.status, "running");
  await waitForAgentStatus(f, "b", "completed");
  assert.deepEqual(f.sent, ["a", "b"], "b is sent while a is still held");
  assert.equal(f.state.jobs.find((job) => job.agentId === "a")?.status, "running");
  step.release();
  await run;
  await waitForAgentStatus(f, "a", "completed");
  assert.deepEqual(f.state.disabled, ["b"]);
});

test("a refused compaction does not affect another conversation's Compact now", async (t) => {
  const f = fixture(t);
  f.addAgent("b");
  const step = gate(f.scope);
  f.holdCompact("a", async () => {
    await step.pass();
    throw new Refusal("Claude is still working", "claude_working");
  });
  const s = f.make();
  await s.ready;
  const run = s.compactNow("a", f.agents[0].revision);
  await step.reached;
  const b = await s.compactNow("b", f.agents[1].revision);
  assert.equal(b.code, "accepted");
  await waitForAgentStatus(f, "b", "completed");
  assert.deepEqual(f.sent, ["a", "b"], "b is sent while a is still held");
  step.release();
  await run;
  await waitForAgentStatus(f, "a", "failed");
  assert.equal(
    f.state.operations.find((operation) => operation.agentId === "a")?.result?.code,
    "failed_before_dispatch"
  );
  assert.equal(f.state.jobs.find((job) => job.agentId === "b")?.status, "completed");
});

test("a second Compact now while a conversation is pending returns that operation", async (t) => {
  const f = fixture(t);
  const step = gate(f.scope);
  f.holdCompact("a", async () => { await step.pass(); });
  const s = f.make();
  await s.ready;
  const revision = f.agents[0].revision;
  await s.compactNow("a", revision, "request-a");
  await step.reached;
  const second = await s.compactNow("a", revision, "request-b");
  assert.equal(second.code, "existing");
  assert.equal(second.operationId, "request-a");
  assert.equal(second.status, "running");
  assert.deepEqual(f.sent, ["a"]);
  step.release();
  await waitForAgentStatus(f, "a", "completed");
});

test("an earlier intake cannot use a stale read after a newer request is saved", async (t) => {
  const f = fixture(t);
  const step = gate(f.scope);
  let held = false;
  f.holdRefresh("a", async () => {
    if (held) return;
    held = true;
    await step.pass();
  });
  const s = f.make();
  await s.ready;
  const revision = f.agents[0].revision;
  const first = s.compactNow("a", revision, "request-a");
  await step.reached;
  const secondRequest = s.compactNow("a", revision, "request-b");
  const secondResult = await secondRequest;
  step.release();
  const firstResult = await first;
  assert.equal(secondResult.code, "accepted");
  assert.equal(firstResult.code, "existing");
  assert.equal(firstResult.operationId, "request-b");
  assert.equal(f.state.operations.length, 1);
  await waitForStatus(f, "completed"); // the accepted request is sent after it answers
  assert.deepEqual(f.sent, ["a"]);
});

test("concurrent duplicate submissions return one operation and send once", async (t) => {
  const f = fixture(t);
  const step = gate(f.scope);
  let held = false;
  f.holdRefresh("a", async () => {
    if (held) return;
    held = true;
    await step.pass();
  });
  const s = f.make();
  await s.ready;
  const revision = f.agents[0].revision;
  const first = s.compactNow("a", revision, "request-a");
  await step.reached;
  const secondRequest = s.compactNow("a", revision, "request-a");
  const secondResult = await secondRequest;
  step.release();
  const firstResult = await first;
  assert.equal(secondResult.code, "accepted");
  assert.equal(firstResult.code, "existing");
  assert.equal(firstResult.operationId, secondResult.operationId);
  assert.equal(f.state.operations.length, 1);
  await waitForStatus(f, "completed"); // the accepted request is sent after it answers
  assert.deepEqual(f.sent, ["a"]);
});

test("a live read taken during intake decides the request, not an earlier snapshot", async (t) => {
  const f = fixture(t);
  const step = gate(f.scope);
  f.holdRefresh("a", async () => { await step.pass(); });
  const s = f.make();
  await s.ready;
  const request = s.compactNow("a", f.agents[0].revision, "request-a");
  await step.reached;
  f.agents[0].revision = new Date(f.time + 1_000).toISOString();
  step.release();
  const result = await request;
  assert.equal(result.code, "blocked");
  assert.equal(result.reason, "conversation_changed");
  assert.equal(f.state.operations.length, 0);
  assert.deepEqual(f.sent, []);
});

test("a slow host read for one conversation does not hold up other conversations", async (t) => {
  const f = fixture(t);
  f.addAgent("b");
  const step = gate(f.scope);
  f.holdRefresh("a", async () => { await step.pass(); });
  const s = f.make();
  await s.ready;
  const pending = s.compactNow("a", f.agents[0].revision);
  await step.reached;
  const work = waitAll([
    s.session("b"),
    s.toggle("b", false),
    s.operation("missing"),
    s.compactNow("b", f.agents[1].revision),
  ]);
  // Resolves while a's host read is held.
  const [session, changed, missing, compact] = await work;
  step.release();
  assert.equal(session?.agentId, "b");
  assert.deepEqual([changed.changed, changed.row?.enabled], [true, false], "the switch returns b's row");
  assert.equal(missing, null);
  assert.equal(compact.code, "accepted");
  await waitForAgentStatus(f, "b", "completed");
  assert.equal(f.sent.filter((agentId) => agentId === "b").length, 1);
  await pending;
});

test("the agreed periodic pass interval is ten seconds and the full scan interval one minute", () => {
  assert.equal(TICK_INTERVAL_MS, 10_000);
  assert.equal(FULL_SCAN_INTERVAL_MS, 60_000);
});

test("Compact now answers while the backend's send is still held", async (t) => {
  const f = fixture(t);
  const step = gate(f.scope);
  f.use("compact", async (_id, _agent, execution) => {
    execution.submitted();
    await step.pass();
    return { status: "completed", reason: "completed", detail: "Completed boundary" };
  });
  const scheduler = f.make();
  await scheduler.ready;

  // The backend stays held until the request has answered.
  const first = await scheduler.compactNow("a", f.agents[0].revision);
  step.release();
  await waitForStatus(f, "completed");

  assert.equal(first.status, "running");
  assert(first.operationId);
  assert.match(first.operationId, /^[0-9a-f-]{36}$/);
  assert.equal(f.state.jobs[0].operationId, first.operationId);
});

test("unreadable settings and stopped plugin never send", async (t) => {
  const f = fixture(t);
  const s = f.make();
  await s.ready;
  await s.observedTurn(f.agents[0]);
  f.config = null;
  await f.clock.jump(55 * 60_000);
  await s.tick();
  assert.equal(f.calls, 0);
  f.config = { ...DEFAULT_SETTINGS };
  s.stop();
  await assert.rejects(s.tick(), Stopped);
  assert.equal(f.calls, 0);
});

test("stopping the plugin while its worker reads the settings before sending leaves no wait armed", async (t) => {
  const f = fixture(t);
  const s = f.make();
  await s.ready;
  const step = gate(f.scope);
  // Compact now reads the settings once before it saves the request; the worker's read is the next.
  f.holdSettings(1, step.pass);
  const request = s.compactNow("a", f.agents[0].revision, "request-a");
  await step.reached;
  s.stop();
  await assert.rejects(request, Stopped);
  assert.equal(f.timers.pending, 0, "the worker's read and any bound around it end with the plugin");
  step.release();
  await s.idle();
  assert.equal(f.calls, 0);
  assert.equal(f.timers.pending, 0);
});

test("a Compact now whose first read ends late gives the reads after it only the rest of its 25 seconds", async (t) => {
  const f = fixture(t), s = f.make(); await s.ready;
  const queued = f.holdRead(), refresh = gate(f.scope);
  f.holdRefresh("a", refresh.pass);
  const request = f.clock.watch(s.compactNow("a", f.agents[0].revision, "request-a"));
  await queued.reached;
  await f.clock.to(24_000);
  queued.release();
  await refresh.reached;
  await assert.rejects(f.clock.endsAt(request, 25_000, "the request"), WindowEnded);
  refresh.release();
  await s.idle();
  assert.deepEqual([f.calls, f.state.operations], [0, []]);
});

test("a known short TTL or expired cache prevents automatic dispatch", async (t) => {
  const f = fixture(t);
  let blocked: Blocked | null = { reason: "idle_delay_exceeds_cache",
    detail: "Idle delay exceeds the 5-minute cache window (transcript)" };
  f.gateway.readiness = () => blocked;
  const scheduler = f.make();
  await scheduler.ready;
  await scheduler.observedTurn(f.agents[0]);
  await f.clock.jump(55 * 60000);
  await scheduler.tick();
  assert.equal(f.calls, 0);
  assert.equal(f.state.jobs[0].attemptedAt, undefined);
  assert.equal((await scheduler.list())[0].detail, blocked.detail);
  blocked = null;
  await scheduler.tick();
  assert.equal(f.calls, 1);
  assert.equal(f.state.jobs[0].status, "completed");
});

test("disconnected startup timers expire elapsed reservations without obtaining or using a host API", async (t) => {
  const f = fixture(t);
  const scheduler = f.make();
  await scheduler.ready;
  await scheduler.observedTurn(f.agents[0]);
  f.use("refresh", async () => {
    throw new Error("Host API must not be called");
  });
  await f.clock.jump(55 * 60000);
  await scheduler.tick(false);
  assert.equal(f.state.jobs[0].status, "scheduled");
  assert.equal(f.calls, 0);
  // Past the 5-minute delivery window.
  await f.clock.jump(5 * 60_000 + 1);
  await scheduler.tick(false);
  assert.equal(f.state.jobs[0].status, "expired");
  assert.equal(f.calls, 0);
});

test("a switch turned off during inspection holds the reservation; a changed delay or threshold blocks it", async (t) => {
  const cases: [string, Settings | null, "held" | "policy_changed"][] = [
    ["unreadable settings", null, "held"],
    ["automation off", { ...DEFAULT_SETTINGS, enabled: false }, "held"],
    ["the provider off", { ...DEFAULT_SETTINGS, disabledProviders: ["claude"] }, "held"],
    ["a higher threshold", { ...DEFAULT_SETTINGS, threshold: 999999 }, "policy_changed"],
    ["a longer delay", { ...DEFAULT_SETTINGS, idleMinutes: 56 }, "policy_changed"],
  ];
  for (const [name, config, expected] of cases) {
    const f = fixture(t);
    let changed = false;
    f.gateway.readiness = () => {
      if (!changed) { changed = true; f.config = config; }
      return null;
    };
    const scheduler = f.make();
    await scheduler.ready;
    await scheduler.observedTurn(f.agents[0]);
    await f.clock.jump(55 * 60000);
    await scheduler.tick();
    assert.equal(f.calls, 0, name);
    assert.equal(f.state.jobs[0].attemptedAt, undefined, name);
    const job = f.state.jobs[0];
    assert.deepEqual([job.status, job.blockedReason], expected === "held" ? ["scheduled", undefined] : ["blocked", "policy_changed"], name);
    if (expected !== "held") continue;
    // Turned back on within the delivery window, the held reservation runs.
    f.config = { ...DEFAULT_SETTINGS };
    await f.clock.jump(60_000);
    await scheduler.tick();
    await waitForStatus(f, "completed");
    assert.equal(f.calls, 1, `${name}: the held reservation runs once the switch is back on`);
  }
});

test("the provider switch holds a due reservation like the other switches, until its delivery window ends", async (t) => {
  for (const back of ["within the window", "after the window"] as const) {
    const f = fixture(t), s = f.make(); await s.ready;
    await s.observedTurn(f.agents[0]);
    f.config = { ...DEFAULT_SETTINGS, disabledProviders: ["claude"] };
    await f.clock.jump(55 * 60_000);
    await s.tick();
    assert.deepEqual([f.calls, f.state.jobs[0].status, f.state.jobs[0].skipCause], [0, "scheduled", undefined],
      `${back}: the switch holds the reservation`);
    assert.equal((await sessionOf(s, "a")).status, "disabled", `${back}: the row shows automation off`);
    await f.clock.jump(back === "within the window" ? 4 * 60_000 : 5 * 60_000 + 1);
    f.config = { ...DEFAULT_SETTINGS };
    await s.tick();
    if (back === "within the window") {
      await waitForStatus(f, "completed");
      assert.equal(f.calls, 1, back);
    } else {
      assert.deepEqual([f.calls, f.state.jobs[0].status], [0, "expired"], back);
    }
  }
});

test('a manual compact retains native activity identity and cannot reschedule its own ordinary work', async (t) => {
  const f = fixture(t);
  f.agents[0].activityKey = 'launch:generation:1';
  const scheduler = f.make(); await scheduler.ready;
  await scheduler.observedTurn(f.agents[0]);
  assert.equal((await scheduler.compactNow('a', f.agents[0].revision)).status, 'running');
  await waitForStatus(f, 'completed');
  f.agents[0].revision = new Date(f.time + 1).toISOString();
  await scheduler.observedTurn(f.agents[0], f.time + 2);
  assert.equal(f.state.jobs[0].status, 'completed');
  assert.equal(f.state.jobs[0].activityKey, 'launch:generation:1');
  assert.equal(f.calls, 1);
});

test('a changed native generation invalidates undo and prevents dispatch despite unchanged host revision', async (t) => {
  const f = fixture(t);
  f.agents[0].activityKey = 'launch:generation:1';
  const scheduler = f.make(); await scheduler.ready;
  await scheduler.observedTurn(f.agents[0]);
  await scheduler.skip('a', f.agents[0].revision);
  const skip = present(f.state.jobs[0].skip, "the job's skip");
  f.agents[0].activityKey = 'other:generation:1';
  assert.equal(refusalOf(await scheduler.undoSkip('a', f.agents[0].revision, skip.id)), "undo_expired");
  // Check an unskipped reservation as well.
  f.agents[0].activityKey = 'launch:generation:1';
  assert.equal((await scheduler.undoSkip('a', f.agents[0].revision, skip.id)).changed, true);
  f.agents[0].activityKey = 'other:generation:1';
  await f.clock.jump(55 * 60000);
  await scheduler.tick();
  assert.equal(f.calls, 0);
  assert.equal(f.state.jobs[0].status, 'skipped');
});

test("Compact now works whether automation is off globally, for the provider or for the conversation", async (t) => {
  for (const change of [
    { enabled: false },
    { disabledProviders: ["claude"] },
    { conversationOff: true },
  ]) {
    const f = fixture(t);
    const s = f.make();
    await s.ready;
    if ("conversationOff" in change) await s.toggle("a", false);
    else f.config = { ...DEFAULT_SETTINGS, ...change };
    assert.equal((await s.compactNow("a", f.agents[0].revision)).status, "running");
    await waitForStatus(f, "completed");
    assert.equal(f.calls, 1);
  }
});

test("a refused Compact now explains why", async (t) => {
  const f = fixture(t);
  const s = f.make();
  await s.ready;
  const revision = f.agents[0].revision;
  const reason = async (rev: string, target?: CompactTarget) => {
    const result = await s.compactNow("a", rev, randomUUID(), target);
    assert.equal(result.code, "blocked");
    return result.reason;
  };
  assert.equal(await reason("stale"), "conversation_changed");
  assert.equal(await reason(revision, { sessionId: "another", activityKey: null }), "conversation_changed");
  f.agents[0].idle = false;
  assert.equal(await reason(revision), "conversation_busy");
  f.agents[0].idle = true;
  f.agents[0].eligible = false;
  assert.equal(await reason(revision), "conversation_unavailable");
  f.agents[0].eligible = true;
  f.config = null;
  assert.equal(await reason(revision), "settings_unreadable");
  f.config = { ...DEFAULT_SETTINGS };
  f.agents[0].observer = { kind: "torn", directory: "/unused" };
  assert.equal(await reason(revision), "observer_unreadable");
  const fault = new Error("EACCES: ledger");
  f.agents[0].observer = { kind: "fault", error: fault };
  assert.equal(await reason(revision), "observer_fault");
  f.reporter.assertReports([{ subject: "conversation a", error: fault }], "the observer's fault is logged once read");
  assert.equal(f.calls, 0);
});

test("a later native turn without a new host message earns a reservation; the same activity never does", async (t) => {
  const f = fixture(t);
  f.agents[0].activityKey = "launch:generation:1";
  const s = f.make();
  await s.ready;
  await s.observedTurn(f.agents[0]);
  await s.invalidate("a");
  assert.equal(f.state.jobs[0].status, "skipped");
  await f.clock.jump(60_000);
  await s.observedTurn(f.agents[0], f.time);
  assert.equal(f.state.jobs[0].status, "skipped", "the same native activity is not rescheduled");
  f.agents[0].activityKey = "launch:generation:3";
  await s.observedTurn(f.agents[0], f.time);
  assert.equal(f.state.jobs[0].status, "scheduled");
  assert.equal(f.state.jobs[0].endedAt, f.time);
  await f.clock.jump(55 * 60_000);
  await s.tick();
  assert.equal(f.calls, 1);
});

test("lost acknowledgement retries return the same operation before live eligibility checks", async (t) => {
  const f = fixture(t), s = f.make();
  await s.ready;
  const step = gate(f.scope);
  let sends = 0;
  f.use("compact", async (_id, _agent, execution) => {
    sends++;
    execution.submitted();
    await step.pass();
    return { status: "completed", reason: "completed", detail: "Completed" };
  });
  const revision = f.agents[0].revision;
  const target = { sessionId: "native-a", activityKey: null };
  const accepted = await s.compactNow("a", revision, "request-a", target);
  await step.reached;
  f.agents[0].idle = false;
  f.config = null;
  f.use("refresh", async () => { throw new Error("duplicate must not refresh"); });
  const duplicate = await s.compactNow("a", revision, "request-a", target);
  assert.equal(duplicate.code, "existing");
  assert.equal(duplicate.operationId, accepted.operationId);
  assert.equal(duplicate.operation?.state, "dispatching");
  assert.equal(f.state.operations.length, 1);
  assert.equal(sends, 1);
  step.release();
  await waitForStatus(f, "completed");
  assert.equal((await s.compactNow("a", revision, "request-a", target)).operation?.state, "succeeded");
  assert.equal((await s.operation("request-a"))?.state, "succeeded");
});

test("operation IDs reject different caller input, including target identity", async (t) => {
  const f = fixture(t), s = f.make(); await s.ready;
  const revision = f.agents[0].revision;
  const target = { sessionId: "native-a", activityKey: null };
  await s.compactNow("a", revision, "request-a", target);
  await waitForStatus(f, "completed");
  for (const [agent, rev, scope] of [
    ["b", revision, target], ["a", "changed", target],
    ["a", revision, { ...target, activityKey: "changed" }],
    ["a", revision, { ...target, sessionId: "other" }],
    ["a", revision, undefined],
  ] as const) {
    const result = await s.compactNow(agent, rev, "request-a", scope);
    assert.equal(result.code, "idempotency_conflict");
    assert.equal(result.operationId, null);
  }
  assert.equal(f.calls, 1);
});

test("new requests reject stale native identity even when host revision is unchanged", async (t) => {
  const f = fixture(t), s = f.make(); await s.ready;
  f.agents[0].activityKey = "launch:generation:3";
  const result = await s.compactNow("a", f.agents[0].revision, "request-a",
    { sessionId: "native-a", activityKey: "launch:generation:1" });
  assert.equal(result.code, "blocked");
  assert.equal(f.calls, 0);
  assert.equal(f.state.operations.length, 0);
});

test("operation completion survives reservation replacement and remains queryable without the agent", async (t) => {
  const f = fixture(t), s = f.make(); await s.ready;
  const step = gate(f.scope);
  f.use("compact", async (_id, _agent, execution) => {
    execution.submitted();
    await step.pass();
    return { status: "completed", reason: "completed", detail: "Completed" };
  });
  await s.compactNow("a", f.agents[0].revision, "request-a");
  await step.reached;
  await f.clock.jump(1000);
  f.agents[0].revision = new Date(f.time).toISOString();
  await s.observedTurn(f.agents[0]);
  assert.equal(f.state.jobs[0].status, "scheduled");
  assert.equal((await s.session("a"))?.activeOperation?.id, "request-a");
  assert.equal((await s.session("a"))?.status, "running");
  step.release();
  await f.until(() => f.state.operations.find((op) => op.id === "request-a")?.state !== "dispatching");
  assert.equal((await s.operation("request-a"))?.state, "succeeded");
  assert.equal(f.state.jobs[0].status, "scheduled");
  assert.equal((await s.session("a"))?.latestOperation?.id, "request-a");
  f.agents.splice(0);
  assert.equal((await s.operation("request-a"))?.state, "succeeded");
  assert.equal(await s.operation("missing"), null);
});

test("failed acceptance persistence never sends and the same submission can be retried", async (t) => {
  const f = fixture(t), s = f.make(); await s.ready;
  const diskFull = new Error("disk full");
  f.use("write", async () => { throw diskFull; });
  await assert.rejects(s.compactNow("a", f.agents[0].revision, "request-a"), error => error === diskFull);
  assert.equal(f.calls, 0);
  assert.equal(f.state.operations.length, 0);
  f.use("write", f.own.write);
  assert.equal((await s.compactNow("a", f.agents[0].revision, "request-a")).code, "accepted");
  await waitForStatus(f, "completed");
  assert.equal(f.calls, 1);
});

test("restart observes a dispatched operation and an old worker cannot overwrite recovery", async (t) => {
  const f = fixture(t), first = f.make(); await first.ready;
  const step = gate(f.scope);
  f.use("compact", async (_id, _agent, execution) => {
    await execution.dispatch({}, unabandoned, Infinity);
    execution.submitted();
    await step.pass();
    return { status: "completed", reason: "completed", detail: "Late completion" };
  });
  const revision = f.agents[0].revision;
  await first.compactNow("a", revision, "request-a");
  await step.reached;
  first.stop();
  const second = f.make(); await second.ready;
  assert.equal((await second.compactNow("a", revision, "request-a")).operation?.state, "observing");
  await f.clock.jump(180_001);
  await second.reconcile();
  step.release();
  // The stopped worker's run has ended, so whatever it would write is written.
  await first.idle();
  assert.equal((await second.operation("request-a"))?.state, "unknown");
});

test("a different ID cannot repeat compaction of the same activity", async (t) => {
  const f = fixture(t), s = f.make(); await s.ready;
  f.agents[0].activityKey = "launch:generation:1";
  await s.compactNow("a", f.agents[0].revision, "request-a");
  await waitForStatus(f, "completed");
  assert.equal((await s.compactNow("a", f.agents[0].revision, "request-b")).operationId, "request-a");
  assert.equal(f.calls, 1);
  assert.equal(f.state.operations.length, 1);
});

test("a fresh native generation can compact despite an unchanged host revision", async (t) => {
  const f = fixture(t), s = f.make(); await s.ready;
  f.agents[0].activityKey = "launch:generation:1";
  await s.compactNow("a", f.agents[0].revision, "request-a");
  await waitForStatus(f, "completed");
  f.agents[0].activityKey = "launch:generation:2";
  const result = await s.compactNow("a", f.agents[0].revision, "request-b",
    { sessionId: "native-a", activityKey: "launch:generation:2" });
  assert.equal(result.code, "accepted");
  await waitForStatus(f, "completed");
  assert.equal(f.calls, 2);
  assert.equal(f.state.operations.length, 2);
});

test("Compact now can repeat an activity only when the earlier attempt provably sent nothing", async (t) => {
  for (const [state, evidence, accepted] of [
    ["expired", undefined, true],
    ["failed", undefined, true],
    ["failed", { dispatchStartedAt: 1 }, false],
    ["unknown", undefined, false],
    ["succeeded", undefined, false],
  ] as const) {
    const f = fixture(t), s = f.make(); await s.ready;
    f.agents[0].activityKey = "launch:generation:1";
    const target = { sessionId: "native-a", activityKey: "launch:generation:1" };
    f.state.operations.push({ id: "earlier", agentId: "a", revision: f.agents[0].revision, target,
      kind: "automatic", state, createdAt: f.time, updatedAt: f.time, inputFingerprint: null,
      result: { code: "x", message: "earlier attempt" }, ...(evidence ? { evidence } : {}) });
    const result = await s.compactNow("a", f.agents[0].revision, "request-b", target);
    assert.equal(result.code, accepted ? "accepted" : "existing", `${state} ${JSON.stringify(evidence)}`);
    if (accepted) { await waitForStatus(f, "completed"); assert.equal(f.calls, 1); }
    else assert.equal(f.calls, 0);
  }
});

test("automatic dispatch never repeats an activity, even one whose attempt sent nothing", async (t) => {
  const f = fixture(t), s = f.make(); await s.ready;
  f.agents[0].activityKey = "launch:generation:1";
  await s.observedTurn(f.agents[0]);
  f.state.operations.push({ id: "earlier", agentId: "a", revision: f.agents[0].revision,
    target: { sessionId: "native-a", activityKey: "launch:generation:1" }, kind: "automatic", state: "expired",
    createdAt: f.time, updatedAt: f.time, inputFingerprint: null,
    result: { code: "expired_before_dispatch", message: "Compaction request expired before dispatch" } });
  await f.clock.jump(55 * 60_000);
  await s.tick();
  assert.equal(f.calls, 0);
  assert.equal(f.state.jobs[0].operationId, "earlier");
  assert.equal(f.state.jobs[0].status, "expired");
});

test("every write derives the jobs' attempt fields from their operations", async (t) => {
  const f = fixture(t), s = f.make(); await s.ready;
  const step = gate(f.scope);
  f.use("compact", async (_id, _agent, execution) => {
    await execution.dispatch({}, unabandoned, Infinity);
    execution.submitted();
    await step.pass();
    return { status: "completed", reason: "completed", detail: "Completed" };
  });
  await s.compactNow("a", f.agents[0].revision, "request-a");
  await step.reached;
  assert.equal(f.state.jobs[0].status, "running");
  assert.equal(f.state.jobs[0].attemptedAt, f.state.operations[0].createdAt);
  step.release();
  await waitForStatus(f, "completed");
  assert.equal(f.state.jobs[0].detail, "Completed");
  // An attempt that sent nothing leaves no attemptedAt, which is what lets v1.0.2 retry it.
  const g = fixture(t), other = g.make(); await other.ready;
  g.use("compact", async () => ({ status: "failed", reason: "compaction_failed", detail: "Claude is still working" }));
  await other.compactNow("a", g.agents[0].revision, "request-a");
  await waitForStatus(g, "failed");
  assert.equal(g.state.jobs[0].attemptedAt, undefined);
  assert.equal(g.state.operations[0].result?.code, "failed_before_dispatch");
});

test("an unreadable observer keeps an automatic reservation instead of cancelling it", async (t) => {
  const f = fixture(t), s = f.make(); await s.ready;
  f.agents[0].activityKey = "launch:generation:1";
  await s.observedTurn(f.agents[0]);
  await f.clock.jump(55 * 60_000);
  const refresh = f.own.refresh;
  f.use("refresh", async id => {
    const agent = await refresh(id);
    assert.ok(agent, `${id} is a conversation the fixture has`);
    return { ...agent, activityKey: null, observer: { kind: "torn", directory: "/unused" } };
  });
  await s.tick();
  assert.equal(f.state.jobs[0].status, "scheduled");
  assert.equal(f.calls, 0);
  f.use("refresh", refresh);
  await s.tick();
  await waitForStatus(f, "completed");
  assert.equal(f.calls, 1);
});

test("a Compact now request arriving during a worker pass starts without waiting for the next tick", async (t) => {
  const f = fixture(t), s = f.make(); await s.ready;
  // A pass already in progress read the state just before the request was saved.
  const read = f.own.read;
  const step = gate(f.scope);
  let gated = false;
  f.use("read", async () => {
    const value = await read();
    if (!gated) { gated = true; await step.pass(); }
    return value;
  });
  const pass = s.reconcile();
  await step.reached;
  assert.equal((await s.compactNow("a", f.agents[0].revision, "request-a")).code, "accepted");
  step.release();
  await pass;
  await waitForStatus(f, "completed");
  assert.equal(f.calls, 1, "sent by the follow-up pass, with no tick");
});

test("unreadable settings during inspection keep an automatic reservation instead of reporting a change", async (t) => {
  const f = fixture(t), s = f.make(); await s.ready;
  await s.observedTurn(f.agents[0]);
  await f.clock.jump(55 * 60_000);
  f.gateway.readiness = () => { f.config = null; return null; };
  await s.tick();
  assert.equal(f.state.jobs[0].status, "scheduled");
  assert.equal(f.calls, 0);
  f.gateway.readiness = () => null;
  f.config = { ...DEFAULT_SETTINGS };
  await s.tick();
  await waitForStatus(f, "completed");
  assert.equal(f.calls, 1);
});

test("a scheduler stopped mid-request cannot put back state a newer instance replaced", async (t) => {
  const f = fixture(t), first = f.make(); await first.ready;
  const refresh = f.own.refresh;
  const step = gate(f.scope);
  f.use("refresh", async id => { await step.pass(); return refresh(id); });
  const stale = first.compactNow("a", f.agents[0].revision, "request-old");
  await step.reached;
  // The settings read beside the held host read has answered, so the stop
  // ends only the host read's wait.
  await f.drained();
  first.stop();
  f.use("refresh", refresh);
  const second = f.make(); await second.ready;
  await second.compactNow("a", f.agents[0].revision, "request-new");
  step.release();
  await assert.rejects(stale, Stopped);
  assert.deepEqual(f.state.operations.map(operation => operation.id), ["request-new"]);
});

test("a Compact now that cannot be prepared retries at its saved time and expires at its 10-second send deadline, unsent and retryable", async (t) => {
  const f = fixture(t), s = f.make(); await s.ready;
  const compact = f.own.compact;
  const preparation = new Error("observer preparation timed out");
  f.use("compact", async () => { throw preparation; });
  const revision = f.agents[0].revision;
  const acceptedAt = f.clock.timers.now();
  const request = s.compactNow("a", revision, "request-a");
  // The first attempt fails and saves its retry before the clock moves.
  const firstAt = await f.started("send a");
  const { createdAt, sendBy } = f.state.operations[0];
  assert.equal(present(sendBy, "the send deadline") - createdAt, 10_000, "a manual request must start sending within 10 seconds");
  assert.equal(firstAt, acceptedAt, "the first attempt starts at once");
  const save = await f.retrySaved("request-a");
  // request-a's first backoff: the 1-second base plus its 96 ms jitter.
  assert.equal(save.at, firstAt + 1_096, "the retry is saved for one backoff after the failed attempt");
  await f.wakesAt(save, "send a");
  // Later retries come before the deadline; the pass at the deadline expires
  // the request instead of sending it. The last millisecond is a tick, which
  // runs only what is due by then: a pass that attempted at the deadline and
  // re-armed its wake-up fails the checks below instead of running on.
  const deadline = f.clock.elapsedAt(present(sendBy, "the send deadline"));
  const expired = f.clock.watch(f.until(() => f.state.operations[0]?.state === "expired"));
  await f.clock.to(deadline - 1);
  assert.equal(expired.settled, false, "still retryable a millisecond before its send deadline");
  const sendsBefore = f.startsOf("send a").length;
  await f.clock.tick(1);
  await f.drained();
  assert.equal(expired.at, deadline, "the request's expiry, at its send deadline");
  assert.deepEqual(f.startsOf("send a").slice(sendsBefore), [], "no attempt starts at the send deadline");
  const operation = await s.operation("request-a");
  assert.equal(operation?.state, "expired");
  assert.equal(operation?.result?.code, "expired_before_dispatch");
  const answer = await request;
  assert.deepEqual([answer.code, answer.operation?.state], ["accepted", "expired"], "the request waited for its command and says it was never sent");
  f.reporter.assertReports([{ subject: "operation request-a", error: preparation }],
    "the fault that ended the request is reported once, under its operation");
  f.use("compact", compact);
  assert.equal((await s.compactNow("a", revision, "request-b")).code, "accepted", "nothing was sent, so it can be tried again");
  s.stop();
});

test("a session awaiting resume is refused at once and holds its reservation, without a request that would fail later", async (t) => {
  const f = fixture(t), s = f.make(); await s.ready;
  await s.observedTurn(f.agents[0]);
  f.agents[0].resumeRequired = true;
  const refused = await s.compactNow("a", f.agents[0].revision, "request-a");
  assert.equal(refused.status, "blocked");
  assert.equal(refused.reason, "resume_required");
  assert.equal(refused.operation, null);
  assert.equal((await s.session("a"))?.status, "blocked");
  await f.clock.jump(55 * 60_000);
  await s.tick();
  assert.equal(f.state.jobs[0].status, "blocked");
  assert.equal(f.state.jobs[0].blockedReason, "resume_required");
  assert.equal(f.state.operations.length, 0);
  assert.equal(f.calls, 0);
});

test("what already happened to an activity is answered before whether sending may start", async (t) => {
  const f = fixture(t), s = f.make(); await s.ready;
  f.agents[0].activityKey = "launch:generation:1";
  await s.observedTurn(f.agents[0]);
  const revision = f.agents[0].revision;
  assert.equal((await s.compactNow("a", revision, "request-a")).code, "accepted");
  await waitForStatus(f, "completed");
  // After a plugin reload the same, already compacted activity awaits a resume.
  f.agents[0].resumeRequired = true;
  for (const live of [{ resumeRequired: true }, { idle: false }]) {
    Object.assign(f.agents[0], live);
    const again = await s.compactNow("a", revision, `request-${JSON.stringify(live)}`);
    assert.equal(again.code, "existing", JSON.stringify(live));
    assert.equal(again.operationId, "request-a");
  }
  assert.equal(f.calls, 1);
});

// An eligible idle Claude conversation whose native turn ended at `endedAt`.
function nativeAgent(f: ReturnType<typeof fixture>, agentId: string, activity = "1", endedAt = f.time):
  Conversation & { observedEndedAt: number } {
  return {
    agentId, title: agentId, workspace: "/work", provider: "claude",
    revision: new Date(endedAt).toISOString(), tokens: 210_000, eligible: true, idle: true,
    sessionId: `native-${agentId}`, activityKey: `launch:${agentId}:${activity}`, observedEndedAt: endedAt,
  };
}
const reserved = (f: ReturnType<typeof fixture>) =>
  f.state.jobs.filter(job => job.status === "scheduled").map(job => job.agentId).sort();
const readsOf = (f: ReturnType<typeof fixture>, id: string) => f.counts.refreshes.filter(entry => entry === id);
// The order in which `calls` first appear in the host calls after the first
// `from`. Once every call has ended, a test checks from it that a call started
// only after another ended, including in the moment after a held one is released.
const firstAfter = (f: ReturnType<typeof fixture>, from: number, ...calls: string[]) =>
  f.hostCalls.slice(from).filter((call, index, all) => calls.includes(call) && all.indexOf(call) === index);
// What a wait fails with when the host has not answered the conversation's or
// the listing's call, and when the plugin's own part of a read has not ended.
const hostTimeout = anInstanceOf(HostTimeout, { step: "agent" }), listTimeout = anInstanceOf(HostTimeout, { step: "list" });
const localTimeout = (step: LocalTimeout["step"]) => anInstanceOf(LocalTimeout, { step });
test("a turn-ended event observes only that conversation, without listing every agent", async (t) => {
  const f = fixture(t);
  f.agents.splice(0, 1, nativeAgent(f, "a"), nativeAgent(f, "b"), nativeAgent(f, "c"));
  const s = f.make();
  await s.ready;
  f.counts.reset();
  await s.observe({ kind: "agent", agentId: "b" });
  assert.deepEqual(reserved(f), ["b"]);
  assert.equal(f.counts.lists, 0, "no agent listing for a single turn end");
  assert.deepEqual(f.counts.refreshes, ["b"]);
});

test("a conversation without observed native activity gets no reservation from observation", async (t) => {
  const f = fixture(t);
  const s = f.make();
  await s.ready;
  await s.observe({ kind: "agent", agentId: "a" });
  await s.observe({ kind: "full" });
  assert.equal(f.state.jobs.length, 0);
});

test("periodic observation scans every agent first, then only agents holding a reservation until a minute has passed", async (t) => {
  const f = fixture(t);
  f.agents.splice(0, 1, nativeAgent(f, "a"), nativeAgent(f, "b"), nativeAgent(f, "c"));
  const s = f.make();
  await s.ready;
  f.counts.reset();
  await s.observe({ kind: "periodic" });
  assert.equal(f.counts.lists, 1, "the first periodic pass is a full safety scan");
  assert.deepEqual(reserved(f), ["a", "b", "c"]);
  await s.invalidate("c");
  f.counts.reset();
  await f.clock.tick(10_000);
  await s.observe({ kind: "periodic" });
  assert.equal(f.counts.lists, 0, "no agent listing between full scans");
  assert.deepEqual(f.counts.refreshes.sort(), ["a", "b"], "only conversations that hold a reservation");
  await f.clock.tick(10_000);
  await s.invalidate("a");
  await s.invalidate("b");
  f.counts.reset();
  await s.observe({ kind: "periodic" });
  assert.equal(f.counts.lists, 0, "nothing to watch: no listing at all");
  assert.deepEqual(f.counts.refreshes, [], "nothing to watch: no read at all");
  await f.clock.tick(39_999);
  await s.observe({ kind: "periodic" });
  assert.deepEqual(f.startsOf("list"), [0], "no full scan a millisecond before a minute has passed");
  await f.clock.tick(1);
  await s.observe({ kind: "periodic" });
  assert.deepEqual(f.startsOf("list"), [0, 60_000], "a full safety scan every minute");
});

// The wall clock is the time stored state is compared with; how long a pass
// holds the next, or how long since the last safety scan, is elapsed time, so
// a wall clock that steps back delays neither.
test("a wall clock stepping back does not delay the next safety scan", async (t) => {
  const f = fixture(t);
  const s = f.make();
  await s.ready;
  await s.observe({ kind: "periodic" });
  assert.equal(f.counts.lists, 1, "the first periodic pass scans every agent");
  // A clock correction steps the wall clock back an hour.
  f.clock.stepWall(-60 * 60_000);
  await f.clock.tick(59_999);
  await s.observe({ kind: "periodic" });
  assert.equal(f.counts.lists, 1, "no scan a moment before a minute has elapsed");
  await f.clock.tick(1);
  await s.observe({ kind: "periodic" });
  assert.equal(f.counts.lists, 2, "a minute of elapsed time later, whatever the wall clock says");
});

test("a wall clock stepping back does not hold the next pass behind a listing that never ends", async (t) => {
  const f = fixture(t);
  const s = f.make();
  await s.ready;
  const release = f.holdList();
  const first = f.clock.watch(s.observe({ kind: "full" }));
  await f.listingHeld();
  const listedAt = await f.started("list");
  // A clock correction steps the wall clock back an hour.
  f.clock.stepWall(-60 * 60_000);
  await f.clock.endsAt(first, listedAt + 5_000, "the scan, at its listing's bound");
  f.reporter.assertReports([{ subject: "observation", error: listTimeout }]);
  const next = s.observe({ kind: "agent", agentId: "a" });
  await f.clock.endsAt(f.nextStart("refresh a"), listedAt + 60_000, "the next read, a minute of elapsed time after the scan started");
  await next;
  release();
});

test("Compact now accepts a request with one time: the reservation it ends and the operation's fields", async (t) => {
  const f = fixture(t);
  const s = f.make({ clockStep: 1 });
  await s.ready;
  // The acceptance write, before the worker moves the operation on.
  const held = f.holdWrite();
  const accepted = s.compactNow("a", f.agents[0].revision, "11111111-1111-4111-8111-111111111111");
  await held.reached;
  const written = held.carries();
  held.release();
  assert.equal((await accepted).status, "running");
  const operation = written?.operations.find(entry => entry.id === "11111111-1111-4111-8111-111111111111");
  const job = written?.jobs.find(entry => entry.agentId === "a");
  assert.ok(operation && job);
  assert.equal(operation.updatedAt, operation.createdAt);
  assert.equal(operation.sendBy, operation.createdAt + 10_000, "a manual request must start sending within 10 seconds");
  assert.equal(job.endedAt, operation.createdAt, "the reservation the request ends is that time too");
  assert.equal(operation.reservationEndedAt, operation.createdAt);
});

test("an automatic request must start sending within 3 minutes, or by the end of its 5-minute delivery window when sooner", async (t) => {
  for (const late of [0, 200_000]) {
    const f = fixture(t);
    const s = f.make();
    await s.ready;
    const endedAt = f.time;
    await s.observedTurn(f.agents[0]);
    // To the 55-minute delay, or 200 seconds into its delivery window.
    await f.clock.jump(55 * 60_000 + late);
    await s.tick();
    await waitForStatus(f, "completed");
    const operation = f.state.operations[0];
    assert.equal(operation.kind, "automatic");
    assert.equal(operation.createdAt, endedAt + 55 * 60_000 + late);
    assert.equal(operation.deliveryExpiresAt, endedAt + 55 * 60_000 + 300_000, `${late}: the delivery window ends 5 minutes after the delay`);
    assert.equal(present(operation.sendBy, "the send deadline") - operation.createdAt, late ? 100_000 : 180_000,
      late ? "capped by the delivery window's end" : "3 minutes after it was created");
  }
});

test("the full safety scan still finds activity no event announced", async (t) => {
  const f = fixture(t);
  const s = f.make();
  await s.ready;
  await s.observe({ kind: "periodic" });
  // A reply ended while its turn-ended event was lost.
  f.agents.push(nativeAgent(f, "missed"));
  await f.clock.tick(10_000);
  await s.observe({ kind: "periodic" });
  assert.deepEqual(reserved(f), [], "the targeted pass does not look at unwatched conversations");
  await f.clock.tick(49_999);
  await s.observe({ kind: "periodic" });
  assert.deepEqual(reserved(f), [], "not yet a millisecond before the next full scan");
  await f.clock.tick(1);
  await s.observe({ kind: "periodic" });
  assert.deepEqual(reserved(f), ["missed"], "found by the full scan a minute after the last");
  assert.deepEqual(f.startsOf("list"), [0, 60_000]);
});

test("periodic observation also watches a conversation with a pending operation", async (t) => {
  const f = fixture(t);
  f.agents.splice(0, 1, nativeAgent(f, "a"), nativeAgent(f, "b"));
  const step = gate(f.scope);
  f.use("compact", async (_id, _agent, execution) => { execution.submitted(); await step.pass(); return { status: "completed", reason: "completed", detail: "Completed boundary" }; });
  const s = f.make();
  await s.ready;
  await s.observe({ kind: "periodic" });
  await s.invalidate("a");
  await s.invalidate("b");
  const accepted = await s.compactNow("b", f.agents[1].revision);
  assert.equal(accepted.status, "running");
  f.counts.reset();
  // Inside the 10-second manual send deadline, before the next full scan.
  await f.clock.jump(1_000);
  await s.observe({ kind: "periodic" });
  assert.equal(f.counts.lists, 0);
  // The worker may read b too; nothing else is read.
  assert.deepEqual([...new Set(f.counts.refreshes)], ["b"]);
  step.release();
  await f.until(() => f.state.operations[0]?.state === "succeeded");
  assert.equal(f.state.operations[0]?.state, "succeeded");
});

test("ten-second passes with one reservation held read only it, and list the directory only at the start and a minute later", async (t) => {
  const f = fixture(t);
  // b has no observed reply, so only a holds a reservation.
  f.agents.splice(0, 1, nativeAgent(f, "a"), { ...nativeAgent(f, "b"), activityKey: null, observedEndedAt: null });
  const s = f.make();
  await s.ready;
  f.counts.reset();
  // Passes every ten seconds, to 50 seconds, and then in the last millisecond
  // before the minute and at it.
  for (const at of [0, 10_000, 20_000, 30_000, 40_000, 50_000, 59_999]) {
    await f.clock.to(at);
    await s.observe({ kind: "periodic" });
  }
  assert.deepEqual(reserved(f), ["a"]);
  assert.deepEqual(f.startsOf("list"), [0], "only the first full scan lists the directory within the minute");
  assert.deepEqual(f.counts.refreshes, ["a", "a", "a", "a", "a", "a"],
    "each attention pass reads only the conversation needing attention");
  await f.clock.to(60_000);
  await s.observe({ kind: "periodic" });
  assert.deepEqual(f.startsOf("list"), [0, 60_000], "the next full scan, a minute after the first");
});

test("an attention pass applies one conversation's newer reply although another's read times out", async (t) => {
  const f = fixture(t);
  f.agents.splice(0, 1, nativeAgent(f, "a"), nativeAgent(f, "b"));
  const s = f.make();
  await s.ready;
  await s.observe({ kind: "periodic" });
  assert.deepEqual(reserved(f), ["a", "b"]);
  const a = gate(f.scope);
  f.holdRefresh("a", a.pass);
  // b replied again while both still hold a reservation.
  await f.clock.jump(10_000);
  f.agents[1] = nativeAgent(f, "b", "2");
  const pass = f.clock.watch(s.observe({ kind: "periodic" }));
  const readAt = await f.started("refresh a");
  await f.clock.endsAt(pass, readAt + 5_000, "the pass, at a's read bound");
  f.reporter.assertReports([{ subject: "conversation a", error: hostTimeout }], "a's timeout is still reported");
  assert.equal(f.state.jobs.find(job => job.agentId === "b")?.activityKey, "launch:b:2",
    "b's newer reply is applied in the same pass");
  assert.equal(f.counts.lists, 1, "the attention pass lists nothing");
  // a's read is not cancelled: the next pass waits for it.
  await f.clock.jump(10_000);
  const from = f.hostCalls.length;
  const next = s.observe({ kind: "periodic" });
  await f.drained();
  assert.deepEqual(f.hostCalls.slice(from), [], "observation stays single-flight while a's read is still running");
  a.release();
  await next;
  assert.deepEqual(firstAfter(f, from, "read a ended", "read b"), ["read a ended", "read b"]);
  assert.deepEqual(readsOf(f, "b"), ["b", "b"]);
});

test("an attention read that never ends stops blocking observation after a minute", async (t) => {
  const f = fixture(t);
  f.agents.splice(0, 1, nativeAgent(f, "a"));
  const s = f.make();
  await s.ready;
  await s.observe({ kind: "periodic" });
  f.holdRefresh("a", () => new Promise<void>(() => {}));
  await f.clock.jump(10_000);
  const passAt = f.clock.timers.now();
  const pass = f.clock.watch(s.observe({ kind: "periodic" }));
  const readAt = await f.started("refresh a");
  assert.equal(readAt, passAt, "the pass reads a as it starts");
  await f.clock.endsAt(pass, readAt + 5_000, "the pass, at a's read bound");
  f.reporter.assertReports([{ subject: "conversation a", error: hostTimeout }]);
  f.addAgent("b");
  // Only the end of a's read or the single-flight bound starts b's read. The
  // bound counts from when the pass started, not from when its read timed out.
  const next = s.observe({ kind: "agent", agentId: "b" });
  await f.clock.endsAt(f.nextStart("refresh b"), passAt + 60_000, "b's read, a minute after the pass started");
  await next;
});

test("a full scan reserves one listed conversation's finished reply although another's observation times out", async (t) => {
  const f = fixture(t);
  f.agents.splice(0, 1, nativeAgent(f, "a"), nativeAgent(f, "b"));
  const a = gate(f.scope);
  f.holdListed("a", a.pass);
  const s = f.make();
  await s.ready;
  const scan = f.clock.watch(s.observe({ kind: "full" }));
  const handedAt = await f.started("handover a");
  await f.clock.endsAt(scan, handedAt + 5_000, "the scan, at a's read bound");
  f.reporter.assertReports([{ subject: "conversation a", error: localTimeout("observer") }], "a's timeout is still reported");
  assert.deepEqual(reserved(f), ["b"], "b's reservation is created by the scan");
  // a's observation is not cancelled: the next observation waits for it.
  const from = f.hostCalls.length;
  const next = s.observe({ kind: "agent", agentId: "b" });
  await f.drained();
  assert.deepEqual(f.hostCalls.slice(from), [], "observation stays single-flight while a's read is still running");
  a.release();
  await next;
  assert.deepEqual(firstAfter(f, from, "listed a ended", "read b"), ["listed a ended", "read b"]);
  assert.deepEqual(f.counts.refreshes, ["b"]);
});

test("a batch of observations reads the state once and writes it once", async (t) => {
  const f = fixture(t);
  const agents = Array.from({ length: 25 }, (_, index) => nativeAgent(f, `agent-${index}`));
  const s = f.make();
  await s.ready;
  f.counts.reset();
  await s.observedTurns(agents.map(agent => ({ agent, endedAt: agent.observedEndedAt })));
  assert.equal(f.state.jobs.length, 25);
  assert.equal(f.counts.reads, 1);
  assert.equal(f.counts.writes, 1);
});

test("unchanged activity writes nothing and an existing reservation is never duplicated or moved", async (t) => {
  const f = fixture(t);
  const agents = [nativeAgent(f, "a"), nativeAgent(f, "b")];
  const s = f.make();
  await s.ready;
  await s.observedTurns(agents.map(agent => ({ agent, endedAt: agent.observedEndedAt })));
  const before = structuredClone(f.state.jobs);
  await f.clock.jump(30_000);
  f.counts.reset();
  await s.observedTurns([...agents, agents[0]].map(agent => ({ agent, endedAt: f.time })));
  assert.equal(f.counts.writes, 0);
  assert.deepEqual(f.state.jobs, before, "same activity keeps its original turn end");
  // New activity of one conversation replaces only its own reservation.
  const next = nativeAgent(f, "a", "2");
  await s.observedTurns([{ agent: next, endedAt: f.time }, { agent: agents[1], endedAt: f.time }]);
  assert.equal(f.state.jobs.length, 2);
  assert.equal(f.state.jobs.find(job => job.agentId === "a")?.activityKey, next.activityKey);
  assert.deepEqual(f.state.jobs.find(job => job.agentId === "b"), before.find(job => job.agentId === "b"));
});

test("a batch applies the same rules as a single turn end", async (t) => {
  const f = fixture(t);
  const busy = { ...nativeAgent(f, "busy"), idle: false };
  const ineligible = { ...nativeAgent(f, "ineligible"), eligible: false };
  const future = { ...nativeAgent(f, "future"), revision: new Date(f.time + 1).toISOString() };
  const s = f.make();
  await s.ready;
  await s.observedTurns([busy, ineligible, future].map(agent => ({ agent, endedAt: f.time })));
  assert.equal(f.state.jobs.length, 0);
});

test("a compaction due while a full scan is still listing is dispatched without waiting for the listing", async (t) => {
  const f = fixture(t);
  f.agents.splice(0, 1, nativeAgent(f, "a"));
  const s = f.make();
  await s.ready;
  await s.observe({ kind: "agent", agentId: "a" });
  await f.clock.jump(55 * 60_000);
  const release = f.holdList();
  const scan = s.observe({ kind: "full" });
  await f.listingHeld();
  await s.tick();
  assert.equal(f.calls, 1, "the tick did not wait for the agent listing");
  release();
  await scan;
  await s.tick();
  assert.equal(f.calls, 1);
});

test("overlapping observations never run duplicate scans, and a turn end during a scan is not lost", async (t) => {
  const f = fixture(t);
  f.agents.splice(0, 1, nativeAgent(f, "a"), nativeAgent(f, "b"));
  const s = f.make();
  await s.ready;
  const release = f.holdList();
  const scans = [s.observe({ kind: "full" })];
  await f.listingHeld();
  // The reply of b ends while the full scan is already listing.
  f.agents[1] = nativeAgent(f, "b", "2");
  scans.push(s.observe({ kind: "periodic" }), s.observe({ kind: "full" }),
    s.observe({ kind: "agent", agentId: "b" }), s.observe({ kind: "agent", agentId: "b" }));
  await f.drained();
  assert.equal(f.counts.lists, 1, "the later requests wait while the listing runs");
  release();
  await waitAll(scans);
  assert.equal(f.peakLists, 1, "one listing at a time");
  assert.ok(f.counts.lists + f.counts.refreshes.length <= 3,
    `queued requests were merged: ${JSON.stringify(f.counts)}`);
  assert.equal(f.state.jobs.find(job => job.agentId === "b")?.activityKey, "launch:b:2");
});

test("reading a conversation's status records its finished reply, so the controls need not wait for a scan", async (t) => {
  const f = fixture(t);
  f.agents.splice(0, 1, nativeAgent(f, "a"));
  const s = f.make();
  await s.ready;
  const row = await s.session("a");
  assert.equal(row?.status, "scheduled");
  assert.equal(row?.dueAt, f.time + 55 * 60_000);
  assert.deepEqual(reserved(f), ["a"]);
  f.counts.reset();
  await s.session("a");
  assert.equal(f.counts.writes, 0, "an unchanged activity is not written again");
});

test("an observation older than the recorded activity cannot replace it or undo its skip", async (t) => {
  const f = fixture(t);
  const older = nativeAgent(f, "a", "1");
  await f.clock.jump(1_000);
  const newer = nativeAgent(f, "a", "2");
  f.agents.splice(0, 1, newer);
  const s = f.make();
  await s.ready;
  // A status read records the newer reply; the user skips it.
  assert.equal((await s.session("a"))?.status, "scheduled");
  assert.equal((await s.skip("a", newer.revision)).changed, true);
  // A scan that read the older reply before that commits late.
  await s.observedTurns([{ agent: older, endedAt: older.observedEndedAt }]);
  assert.equal(f.state.jobs[0].activityKey, newer.activityKey);
  assert.equal(f.state.jobs[0].status, "skipped");
  // Observing the newer reply again keeps the skip.
  await s.observe({ kind: "agent", agentId: "a" });
  await s.session("a");
  assert.equal(f.state.jobs[0].status, "skipped");
  assert.equal(f.calls, 0);
  await f.clock.jump(55 * 60_000);
  await s.tick();
  assert.equal(f.calls, 0, "a skipped reply is never compacted");
});

test("a new launch or session generation still earns a reservation, whatever its native revision", async (t) => {
  const f = fixture(t);
  const s = f.make();
  await s.ready;
  await s.observedTurns([{ agent: nativeAgent(f, "a", "9"), endedAt: f.time }]);
  const relaunched = { ...nativeAgent(f, "a", "1"), activityKey: "relaunch:a:1" };
  await s.observedTurns([{ agent: relaunched, endedAt: f.time }]);
  assert.equal(f.state.jobs[0].activityKey, "relaunch:a:1");
});

test("a scan read before a session's new generation cannot replace its skipped reservation", async (t) => {
  const f = fixture(t);
  f.agents.splice(0, 1, { ...nativeAgent(f, "a"), activityKey: "launch:old-generation:9" });
  const s = f.make();
  await s.ready;
  const release = f.holdList();
  const scan = s.observe({ kind: "full" });
  await f.listingHeld();
  // The session reopened: a new generation's reply is recorded by a status read and skipped.
  await f.clock.jump(1_000);
  const current = { ...nativeAgent(f, "a"), activityKey: "launch:new-generation:1" };
  f.agents[0] = current;
  assert.equal((await s.session("a"))?.status, "scheduled");
  assert.equal((await s.skip("a", current.revision)).changed, true);
  release();
  await scan;
  assert.equal(f.state.jobs[0].activityKey, "launch:new-generation:1");
  assert.equal(f.state.jobs[0].status, "skipped");
  await s.observe({ kind: "agent", agentId: "a" });
  assert.equal(f.state.jobs[0].status, "skipped");
  await f.clock.jump(55 * 60_000);
  await s.tick();
  assert.equal(f.calls, 0, "a skipped reply is never compacted");
});

test("a scan that times out keeps observation single-flight until its listing actually ends", async (t) => {
  const f = fixture(t);
  const s = f.make();
  await s.ready;
  const release = f.holdList();
  const first = f.clock.watch(s.observe({ kind: "full" }));
  await f.listingHeld();
  const listedAt = await f.started("list");
  await f.clock.endsAt(first, listedAt + 5_000, "the scan, at its listing's bound");
  f.reporter.assertReports([{ subject: "observation", error: listTimeout }]);
  const second = s.observe({ kind: "full" });
  await f.drained();
  assert.equal(f.counts.lists, 1, "no second listing while the first is still running");
  release();
  await second;
  assert.equal(f.peakLists, 1, "the queued scan starts only once the first listing has returned");
  assert.equal(f.counts.lists, 2, "the queued scan runs once the listing ends");
});

test("a listing that never ends stops blocking observation after a minute", async (t) => {
  const f = fixture(t);
  const s = f.make();
  await s.ready;
  const release = f.holdList();
  const first = f.clock.watch(s.observe({ kind: "full" }));
  await f.listingHeld();
  const listedAt = await f.started("list");
  await f.clock.endsAt(first, listedAt + 5_000, "the scan, at its listing's bound");
  f.reporter.assertReports([{ subject: "observation", error: listTimeout }]);
  // The single-flight bound counts from when the scan started: a pass asked
  // for after the scan gave up waits for the rest of the minute.
  const next = s.observe({ kind: "agent", agentId: "a" });
  await f.clock.endsAt(f.nextStart("refresh a"), listedAt + 60_000, "the held read, a minute after the scan started");
  await next;
  release();
});

test("a pass asked for in the hold's last millisecond waits for its end; one asked for at its end starts at once", async (t) => {
  for (const askedAfter of [59_999, 60_000]) {
    const f = fixture(t);
    const s = f.make();
    await s.ready;
    f.holdList();
    const first = f.clock.watch(s.observe({ kind: "full" }));
    await f.listingHeld();
    const listedAt = await f.started("list");
    await f.clock.endsAt(first, listedAt + 5_000, "the scan, at its listing's bound");
    f.reporter.assertReports([{ subject: "observation", error: listTimeout }]);
    await f.clock.to(listedAt + askedAfter);
    const next = s.observe({ kind: "agent", agentId: "a" });
    // What the pass starts at this time, without moving the clock.
    await f.drained();
    if (askedAfter === 60_000) assert.deepEqual(f.startsOf("refresh a"), [listedAt + 60_000], "started at once at the hold's end");
    else {
      assert.deepEqual(f.startsOf("refresh a"), [], "held in the hold's last millisecond");
      await f.clock.endsAt(f.nextStart("refresh a"), listedAt + 60_000, "the held read, at the hold's end");
    }
    await next;
  }
});

test("a refresh that fails does not end single-flight while a sibling refresh is still running", async (t) => {
  const f = fixture(t);
  f.agents.splice(0, 1, nativeAgent(f, "a"), nativeAgent(f, "b"));
  const s = f.make();
  await s.ready;
  let heldB = false;
  const refreshed: string[] = [];
  const hostFailure = new Error("host failed for a");
  const b = gate(f.scope);
  f.use("refresh", async (id) => {
    refreshed.push(id);
    f.hostCalls.push(`read ${id}`);
    try {
      if (id === "a") throw hostFailure;
      if (!heldB) { heldB = true; await b.pass(); }
      return structuredClone(f.agents.find(agent => agent.agentId === id) ?? null);
    } finally {
      f.hostCalls.push(`read ${id} ended`);
    }
  });
  const release = f.holdList();
  const full = s.observe({ kind: "full" });
  await f.listingHeld();
  // Two turn ends merge into one plan that refreshes a and b together.
  const merged = [s.observe({ kind: "agent", agentId: "a" }), s.observe({ kind: "agent", agentId: "b" })];
  release();
  await full;
  // a fails at once; the merged pass reports it when b's read times out.
  const readAt = await f.started("refresh b");
  await f.clock.endsAt(f.clock.watch(merged[0]), readAt + 5_000, "the merged pass, at b's read bound");
  f.reporter.assertReports([{ subject: "conversation a", error: hostFailure }, { subject: "conversation b", error: hostTimeout }],
    "a's failure and b's timeout are both reported");
  const from = f.hostCalls.length;
  const again = s.observe({ kind: "agent", agentId: "b" });
  await f.drained();
  assert.deepEqual(f.hostCalls.slice(from), [], "no second read of b while the first is running");
  b.release();
  await again;
  assert.deepEqual(firstAfter(f, from, "read b ended", "read b"), ["read b ended", "read b"]);
  assert.deepEqual(refreshed.filter(id => id === "b"), ["b", "b"]);
});

test("two conversations due in the same tick are both reserved and sent independently", async (t) => {
  const f = fixture(t);
  f.addAgent("b");
  const step = gate(f.scope);
  f.holdCompact("a", async () => { await step.pass(); });
  const s = f.make();
  await s.ready;
  await s.observedTurn(f.agents[0]);
  await s.observedTurn(f.agents[1]);
  await f.clock.jump(55 * 60_000);
  const tick = s.tick();
  await step.reached;
  await f.until(() => f.sent.includes("b"));
  assert.deepEqual([...f.sent].sort(), ["a", "b"], "both are sent in that tick");
  assert.equal(f.state.operations.length, 2, "both are reserved in that tick");
  assert.deepEqual(
    f.state.operations.map((operation) => [operation.agentId, operation.kind]).sort(),
    [["a", "automatic"], ["b", "automatic"]]
  );
  assert.equal(f.state.jobs.find((job) => job.agentId === "a")?.status, "running");
  step.release();
  await tick;
  await waitForAgentStatus(f, "a", "completed");
  await waitForAgentStatus(f, "b", "completed");
});

test("a conversation compacting does not stop a later tick from reserving another conversation", async (t) => {
  const f = fixture(t);
  f.addAgent("b");
  const step = gate(f.scope);
  f.holdCompact("a", async () => { await step.pass(); });
  const s = f.make();
  await s.ready;
  await s.observedTurn(f.agents[0]);
  await f.clock.jump(55 * 60_000);
  const first = s.tick();
  await step.reached;
  // b only becomes due after a has started compacting.
  await s.observedTurn(f.agents[1]);
  await f.clock.jump(55 * 60_000);
  const second = s.tick();
  await second; // without waiting for a
  assert.deepEqual(f.sent, ["a", "b"]);
  assert.equal(f.state.jobs.find((job) => job.agentId === "b")?.status, "completed");
  assert.equal(f.state.jobs.find((job) => job.agentId === "a")?.status, "running");
  step.release();
  await first;
  await waitForAgentStatus(f, "a", "completed");
});

test("a slow inspection of one conversation does not delay another conversation's automatic reservation", async (t) => {
  const f = fixture(t);
  f.addAgent("b");
  const step = gate(f.scope);
  let held = false;
  f.holdRefresh("a", async () => {
    if (held) return;
    held = true;
    await step.pass();
  });
  const s = f.make();
  await s.ready;
  await s.observedTurn(f.agents[0]);
  await s.observedTurn(f.agents[1]);
  await f.clock.jump(55 * 60_000);
  const tick = s.tick();
  await step.reached;
  await f.until(() => f.sent.includes("b"));
  assert.deepEqual(f.sent, ["b"], "b is sent while a's inspection is still held");
  await waitForAgentStatus(f, "b", "completed");
  assert.equal(f.state.jobs.find((job) => job.agentId === "b")?.status, "completed");
  assert.equal(f.state.jobs.find((job) => job.agentId === "a")?.status, "scheduled");
  step.release();
  await tick;
  await waitForAgentStatus(f, "a", "completed");
  assert.deepEqual([...f.sent].sort(), ["a", "b"]);
  assert.equal(f.sent.filter((agentId) => agentId === "a").length, 1);
  assert.equal(f.sent.filter((agentId) => agentId === "b").length, 1);
});

test("a later tick skips only the conversation being inspected and reserves another", async (t) => {
  const f = fixture(t);
  f.addAgent("b");
  const step = gate(f.scope);
  let refreshes = 0;
  let held = false;
  f.holdRefresh("a", async () => {
    refreshes++;
    if (held) return;
    held = true;
    await step.pass();
  });
  const s = f.make();
  await s.ready;
  await s.observedTurn(f.agents[0]);
  await f.clock.jump(55 * 60_000);
  const first = s.tick();
  await step.reached;
  // b becomes due after the first tick has begun inspecting a, without moving
  // a past its delivery window.
  await s.observedTurn(f.agents[1]);
  present(f.state.jobs.find((job) => job.agentId === "b"), "b's job").endedAt = f.time - 55 * 60_000;
  const inspected = refreshes;
  const second = s.tick();
  await second; // while a's inspection is held
  assert.equal(refreshes, inspected, "the held conversation is not inspected again");
  assert.deepEqual(f.sent, ["b"], "b is sent while a's inspection is held");
  assert.equal(f.state.jobs.find((job) => job.agentId === "b")?.status, "completed");
  step.release();
  await first;
  await waitForAgentStatus(f, "a", "completed");
  assert.deepEqual(f.sent, ["b", "a"]);
  assert.equal(f.sent.filter((agentId) => agentId === "a").length, 1);
  assert.equal(f.sent.filter((agentId) => agentId === "b").length, 1);
});

test("Compact now returns the pending automatic operation and sends once", async (t) => {
  const f = fixture(t);
  const step = gate(f.scope);
  f.holdCompact("a", async () => { await step.pass(); });
  const s = f.make();
  await s.ready;
  await s.observedTurn(f.agents[0]);
  await f.clock.jump(55 * 60_000);
  const tick = s.tick();
  await step.reached;
  const existing = await s.compactNow("a", f.agents[0].revision);
  assert.equal(existing.code, "existing");
  assert.equal(existing.status, "running");
  assert.equal(existing.operation?.kind, "automatic");
  assert.equal(f.state.operations.length, 1);
  assert.deepEqual(f.sent, ["a"]);
  step.release();
  await tick;
  await waitForStatus(f, "completed");
});

test("a due automatic reservation is not added while Compact now is pending", async (t) => {
  const f = fixture(t);
  const step = gate(f.scope);
  f.holdCompact("a", async () => { await step.pass(); });
  const s = f.make();
  await s.ready;
  await s.observedTurn(f.agents[0]);
  await f.clock.jump(55 * 60_000);
  const manual = s.compactNow("a", f.agents[0].revision);
  await step.reached;
  await s.tick(); // without waiting for the manual send
  assert.equal(f.state.operations.length, 1);
  assert.equal(f.state.operations[0].kind, "manual");
  assert.deepEqual(f.sent, ["a"]);
  step.release();
  await manual;
  await waitForStatus(f, "completed");
});

test("a Compact now accepted during a tick's inspection wins over the automatic reservation", async (t) => {
  const f = fixture(t);
  const step = gate(f.scope);
  let held = false;
  f.holdRefresh("a", async () => {
    if (held) return;
    held = true;
    await step.pass();
  });
  const s = f.make();
  await s.ready;
  await s.observedTurn(f.agents[0]);
  await f.clock.jump(55 * 60_000);
  const tick = s.tick();
  await step.reached;
  const accepted = await s.compactNow("a", f.agents[0].revision);
  assert.equal(accepted.code, "accepted");
  step.release();
  await tick;
  await waitForStatus(f, "completed");
  assert.equal(f.state.operations.length, 1);
  assert.equal(f.state.operations[0].kind, "manual");
  assert.deepEqual(f.sent, ["a"]);
});

test("a conversation switched off during a tick's inspection holds its reservation, and runs once switched back on", async (t) => {
  const f = fixture(t);
  const step = gate(f.scope);
  // Only the tick's read is held; the switch's own read of the row is not.
  let held = false;
  f.holdRefresh("a", async () => {
    if (held) return;
    held = true;
    await step.pass();
  });
  const s = f.make();
  await s.ready;
  await s.observedTurn(f.agents[0]);
  await f.clock.jump(55 * 60_000);
  const tick = s.tick();
  await step.reached;
  const toggled = await s.toggle("a", false);
  assert.deepEqual([toggled.changed, toggled.row?.enabled], [true, false], "the switch returns the row it produced");
  step.release();
  await tick;
  assert.equal(f.calls, 0);
  assert.equal(f.state.operations.length, 0);
  assert.deepEqual([f.state.jobs[0].status, f.state.jobs[0].blockedReason], ["scheduled", undefined],
    "a switch is not a policy change");
  await s.toggle("a", true);
  await s.tick();
  await waitForStatus(f, "completed");
  assert.equal(f.calls, 1);
});

test("a reservation that becomes late during a tick's inspection expires instead of blocking", async (t) => {
  const f = fixture(t), s = f.make(); await s.ready;
  await s.observedTurn(f.agents[0]);
  await f.clock.jump(55 * 60_000);
  const read = f.own.read;
  let reads = 0;
  // Phase C reads after inspection; the window closing there is the race this checks.
  f.use("read", async () => {
    // The read's wait outlasts what was left of the delivery window on the
    // wall clock the decision reads, within the read's own elapsed bound.
    if (++reads === 3) f.clock.stepWall(5 * 60_000 + 1);
    return read();
  });
  await s.tick();
  assert.equal(f.calls, 0);
  assert.equal(f.state.operations.length, 0);
  assert.equal(f.state.jobs[0].status, "expired");
  assert.equal(f.state.jobs[0].detail, "Delivery window passed during inspection");
});

test("a reservation whose session changed during inspection is not applied", async (t) => {
  const f = fixture(t), s = f.make(); await s.ready;
  await s.observedTurn(f.agents[0]);
  await f.clock.jump(55 * 60_000);
  const read = f.own.read;
  let reads = 0;
  // Phase C reads fresh state; a different session there is not this reservation.
  f.use("read", async () => {
    if (++reads === 3) f.state.jobs[0].sessionId = "other-session";
    return read();
  });
  await s.tick();
  assert.equal(f.calls, 0);
  assert.equal(f.state.operations.length, 0);
  assert.equal(f.state.jobs[0].status, "scheduled");
});

test("one conversation's failed host read does not stop another conversation's reservation", async (t) => {
  const f = fixture(t);
  f.addAgent("b");
  const refresh = f.own.refresh;
  const hostFailure = new Error("host read failed");
  f.use("refresh", async (id) => {
    if (id === "a") throw hostFailure;
    return refresh(id);
  });
  const s = f.make();
  await s.ready;
  await s.observedTurn(f.agents[0]);
  await s.observedTurn(f.agents[1]);
  await f.clock.jump(55 * 60_000);
  await s.tick();
  await waitForAgentStatus(f, "b", "completed");
  assert.deepEqual(f.sent, ["b"]);
  f.reporter.assertReports([{ subject: "conversation a", error: hostFailure }],
    "a's failure is reported under its conversation");
  assert.equal(f.state.jobs.find((job) => job.agentId === "a")?.status, "scheduled");
  assert.equal(f.state.operations.filter((operation) => operation.agentId === "a").length, 0);
});

test("a slow host read in a tick does not hold up other conversations' state changes", async (t) => {
  const f = fixture(t);
  f.addAgent("b");
  const step = gate(f.scope);
  f.holdRefresh("a", async () => { await step.pass(); });
  const s = f.make();
  await s.ready;
  await s.observedTurn(f.agents[0]);
  await f.clock.jump(55 * 60_000);
  const tick = s.tick();
  await step.reached;
  const work = waitAll([s.toggle("b", false), s.operation("missing")]);
  // Resolves while a's host read is held.
  const [changed, missing] = await work;
  step.release();
  await tick;
  assert.deepEqual([changed.changed, changed.row?.enabled], [true, false], "the switch returns b's row");
  assert.equal(missing, null);
  assert.deepEqual(f.state.disabled, ["b"]);
  assert.equal(f.calls, 1);
});

test("one conversation's failed refresh does not drop another conversation's finished reply", async (t) => {
  const f = fixture(t);
  f.agents.splice(0, 1);
  const s = f.make();
  await s.ready;
  const hostFailure = new Error("host failed for a");
  f.holdRefresh("a", async () => { throw hostFailure; });
  const release = f.holdList();
  // A full scan that read no conversation is still running...
  const full = s.observe({ kind: "full" });
  await f.listingHeld();
  // ...when replies of a and b end; their turn-end observations merge.
  f.agents.push(nativeAgent(f, "a"), nativeAgent(f, "b"));
  const merged = [s.observe({ kind: "agent", agentId: "a" }), s.observe({ kind: "agent", agentId: "b" })];
  release();
  await full;
  await merged[1];
  f.reporter.assertReports([{ subject: "conversation a", error: hostFailure }], "the failure is still reported");
  assert.deepEqual(reserved(f), ["b"], "b's finished reply is reserved without waiting for a full scan");
});

test("a refresh that hangs past the deadline does not drop another conversation's finished reply", async (t) => {
  const f = fixture(t);
  f.agents.splice(0, 1);
  const s = f.make();
  await s.ready;
  const a = gate(f.scope);
  f.holdRefresh("a", a.pass);
  const release = f.holdList();
  // A full scan that read no conversation is still running...
  const full = s.observe({ kind: "full" });
  await f.listingHeld();
  // ...when replies of a and b end; their turn-end observations merge.
  f.agents.push(nativeAgent(f, "a"), nativeAgent(f, "b"));
  const merged = [s.observe({ kind: "agent", agentId: "a" }), s.observe({ kind: "agent", agentId: "b" })];
  release();
  await full;
  const readAt = await f.started("refresh a");
  await f.clock.endsAt(f.clock.watch(merged[1]), readAt + 5_000, "the merged pass, at a's read bound");
  f.reporter.assertReports([{ subject: "conversation a", error: hostTimeout }], "a's timeout is still reported");
  assert.deepEqual(reserved(f), ["b"], "b's finished reply is reserved although a's read is still running");
  const from = f.hostCalls.length;
  const again = s.observe({ kind: "agent", agentId: "b" });
  await f.drained();
  assert.deepEqual(f.hostCalls.slice(from), [], "observation stays single-flight while a's read is still running");
  a.release();
  await again;
  assert.deepEqual(firstAfter(f, from, "read a ended", "read b"), ["read a ended", "read b"]);
});

const busyAgent = (f: ReturnType<typeof fixture>, agentId: string, activityKey: string): Conversation =>
  ({ ...nativeAgent(f, agentId), activityKey, observedEndedAt: null, idle: false });

test("a status read that sees a busy new session fences an older scan's finished reply", async (t) => {
  const f = fixture(t);
  f.agents.splice(0, 1, { ...nativeAgent(f, "a"), activityKey: "launch:old-generation:9" });
  const s = f.make();
  await s.ready;
  const release = f.holdList();
  // A scan reads the old session's finished reply...
  const scan = s.observe({ kind: "full" });
  await f.listingHeld();
  // ...then a newer status read sees a reopened session that is still working.
  await f.clock.jump(1_000);
  f.agents[0] = busyAgent(f, "a", "launch:new-generation:1");
  await s.session("a");
  release();
  await scan;
  assert.deepEqual(reserved(f), [], "the newer read wins: no reservation for the old reply");
});

test("a scan that sees a busy conversation fences an older status read's finished reply", async (t) => {
  const f = fixture(t);
  f.agents.splice(0, 1, { ...nativeAgent(f, "a"), activityKey: "launch:old-generation:9" });
  const s = f.make();
  await s.ready;
  const old = structuredClone(f.agents[0]);
  const step = gate(f.scope);
  f.use("refresh", async () => {
    await step.pass();
    return structuredClone(old);
  });
  // A status read starts, but its host read ends late...
  const status = s.session("a");
  await step.reached;
  // ...after a newer scan saw the reopened session still working.
  await f.clock.jump(1_000);
  f.agents[0] = busyAgent(f, "a", "launch:new-generation:1");
  await s.observe({ kind: "full" });
  step.release();
  await status;
  assert.deepEqual(reserved(f), [], "the newer read wins: no reservation for the old reply");
});

test("every blocked row the scheduler builds carries its reason code; other rows carry none", async (t) => {
  const f = fixture(t), s = f.make(); await s.ready;
  const row = () => s.session("a");
  // The row's status and reason code, from one read of it.
  const coded = async () => { const read = await row(); return [read?.status, read?.blockedReason]; };
  assert.deepEqual(await coded(), ["blocked", "waiting_for_turn"]);
  await s.observedTurn(f.agents[0]);
  assert.deepEqual(await coded(), ["scheduled", undefined]);
  f.config = null;
  assert.equal((await row())?.blockedReason, "settings_unreadable");
  f.config = { ...DEFAULT_SETTINGS };
  f.agents[0].tokens = null;
  assert.equal((await row())?.blockedReason, "context_usage_unknown");
  f.agents[0].tokens = 210_000;
  f.agents[0].resumeRequired = true;
  assert.equal((await row())?.blockedReason, "resume_required");
  delete f.agents[0].resumeRequired;
  for (const reason of ["observer_starting", "observer_missing", "observer_unreadable", "claude_working",
    "waiting_for_reply", "cache_window_passed", "idle_delay_exceeds_cache"] as const) {
    f.gateway.readiness = () => ({ reason, detail: "worded freely" });
    assert.deepEqual(await coded(), ["blocked", reason]);
  }
  f.gateway.readiness = () => null;
  f.agents[0].idle = false;
  assert.deepEqual(await coded(), ["busy", undefined]);
});

test("a blocked reason this release retired, stored by an earlier one, reads as unknown", async (t) => {
  const f = fixture(t), s = f.make(); await s.ready;
  await s.observedTurn(f.agents[0]);
  Object.assign(f.state.jobs[0], { status: "blocked", blockedReason: "observer_not_supported", detail: "worded freely" });
  const row = await sessionOf(s, "a");
  assert.deepEqual([row.status, row.blockedReason], ["blocked", undefined]);
});

test("a starting, briefly unreadable or faulty observer keeps an automatic reservation untouched", async (t) => {
  for (const reason of ["observer_starting", "observer_unreadable", "observer_fault"] as const) {
    const f = fixture(t), s = f.make(); await s.ready;
    await s.observedTurn(f.agents[0]);
    await f.clock.jump(55 * 60_000);
    f.gateway.readiness = () => ({ reason, detail: "not yet" });
    await s.tick();
    assert.equal(f.state.jobs[0].status, "scheduled");
    assert.equal(f.calls, 0);
    f.gateway.readiness = () => null;
    await s.tick();
    await waitForStatus(f, "completed");
    assert.equal(f.calls, 1);
  }
});

test("a blocked reservation stores its reason code with its detail and shows it from storage", async (t) => {
  const f = fixture(t), s = f.make(); await s.ready;
  await s.observedTurn(f.agents[0]);
  await f.clock.jump(55 * 60_000);
  f.gateway.readiness = () => ({ reason: "observer_missing", detail: "Claude observer unavailable" });
  await s.tick();
  assert.deepEqual([f.state.jobs[0].status, f.state.jobs[0].blockedReason], ["blocked", "observer_missing"]);
  // A policy change found during inspection is stored with its own code.
  f.gateway.readiness = () => { f.config = { ...DEFAULT_SETTINGS, idleMinutes: 56 }; return null; };
  await s.tick();
  assert.deepEqual([f.state.jobs[0].status, f.state.jobs[0].blockedReason], ["blocked", "policy_changed"]);
  f.config = { ...DEFAULT_SETTINGS };
  f.gateway.readiness = () => null;
  const row = await s.session("a");
  assert.deepEqual([row?.status, row?.detail, row?.blockedReason],
    ["blocked", "Automation policy or idle delay changed before dispatch", "policy_changed"]);
  // A record from before codes, or with a code a later release added, shows no code.
  for (const blockedReason of [undefined, "added_later"]) {
    f.state.jobs[0].blockedReason = blockedReason;
    assert.equal((await sessionOf(s, "a")).blockedReason, undefined);
  }
});

type Scheduler = ReturnType<ReturnType<typeof fixture>["make"]>;
// `lands` is the state a held write carries: started before the stop, it
// still lands once released, and nothing after it does.
type Stopping = { s: Scheduler; run: Promise<unknown>; held: { reached: Promise<void>; release(): void };
  lands?: () => State | undefined;
  // A call queued behind the held step, which the stop ends with Stopped.
  queued?: Promise<unknown> };
// A scheduler holding a reservation for "a", not yet due.
// Its readiness checks are counted, so a late one shows.
async function scheduled(f: ReturnType<typeof fixture>) {
  f.readiness(() => null);
  const s = f.make();
  await s.ready;
  await s.observedTurn(f.agents[0]);
  return s;
}
// A scheduler whose reservation for "a" is due.
async function due(f: ReturnType<typeof fixture>) {
  const s = await scheduled(f);
  await f.clock.jump(55 * 60_000);
  return s;
}
// A scheduler with two operations past their retention, which the next
// tick's history cleanup removes one after the other.
async function retired(f: ReturnType<typeof fixture>) {
  const s = f.make({ receipts: true });
  await s.ready;
  for (const id of ["retired-1", "retired-2"])
    f.state.operations.push({ id, agentId: "a", revision: f.agents[0].revision,
      target: { sessionId: "native-a", activityKey: null }, kind: "manual", state: "succeeded",
      createdAt: f.time - HISTORY_RETENTION_MS, updatedAt: f.time - HISTORY_RETENTION_MS, inputFingerprint: null,
      result: { code: "completed", message: "done" } });
  // Well past the hour, so the next history sweep is due whatever its exact
  // pace; the hour itself is timed by the sweep's cadence tests.
  await f.clock.tick(3_600_000 + 10_000);
  return s;
}
// Each await of a pass, held: what the scheduler reaches while the test holds it.
const schedulerStopPoints: Record<string, (f: ReturnType<typeof fixture>) => Promise<Stopping>> = {
  "recovery's state read": async f => {
    const held = f.holdRead();
    const s = f.make();
    return { s, run: s.ready, held };
  },
  "recovery's state write": async f => {
    const held = f.holdWrite();
    const s = f.make();
    return { s, run: s.ready, held, lands: held.carries };
  },
  "recovery's settings read": async f => {
    const held = gate(f.scope);
    f.holdSettings(0, held.pass);
    const s = f.make();
    return { s, run: s.ready, held };
  },
  "a tick queued behind another transaction's read": async f => {
    const s = await retired(f);
    const held = f.holdRead();
    const queued = s.toggle("a", false);
    return { s, run: s.tick(), held, queued };
  },
  "a tick queued behind another transaction's write": async f => {
    const s = await retired(f);
    const held = f.holdWrite();
    const queued = s.toggle("a", false);
    return { s, run: s.tick(), held, lands: held.carries, queued };
  },
  "the history cleanup's state read": async f => {
    const s = await retired(f);
    return { s, held: f.holdRead(), run: s.tick() };
  },
  "a receipt's removal": async f => {
    const s = await retired(f);
    return { s, held: f.holdReceipts("remove"), run: s.tick() };
  },
  "the history cleanup's write": async f => {
    const s = await retired(f);
    const held = f.holdWrite();
    return { s, held, lands: held.carries, run: s.tick() };
  },
  "the receipts' sweep": async f => {
    const s = await retired(f);
    return { s, held: f.holdReceipts("sweep"), run: s.tick() };
  },
  "the tick's settings read": async f => {
    const s = await due(f);
    const held = gate(f.scope);
    f.holdSettings(0, held.pass);
    return { s, held, run: s.tick() };
  },
  "the reservation pass's state read": async f => {
    const s = await due(f);
    // The pass reads state once it has read the settings.
    const before = f.counts.settingsEnded;
    return { s, held: f.holdRead(() => f.counts.settingsEnded > before), run: s.tick() };
  },
  "a due conversation's host read": async f => {
    const s = await due(f);
    const held = gate(f.scope);
    f.holdRefresh("a", held.pass);
    return { s, held, run: s.tick() };
  },
  "a due conversation's second settings read": async f => {
    const s = await due(f);
    const held = gate(f.scope);
    f.holdSettings(1, held.pass);
    return { s, held, run: s.tick() };
  },
  "the reservation's state read": async f => {
    const s = await due(f);
    // The reservation reads state once its conversation's readiness is checked.
    const before = f.counts.readiness;
    return { s, held: f.holdRead(() => f.counts.readiness > before), run: s.tick() };
  },
  "a full scan's listing": async f => {
    f.agents.splice(0, 1, nativeAgent(f, "a"));
    const s = f.make();
    await s.ready;
    const release = f.holdList();
    return { s, held: { reached: f.listingHeld(), release }, run: s.observe({ kind: "full" }) };
  },
  "a listed conversation's observation": async f => {
    f.agents.splice(0, 1, nativeAgent(f, "a"));
    const s = f.make();
    await s.ready;
    const held = gate(f.scope);
    f.holdListed("a", held.pass);
    return { s, held, run: s.observe({ kind: "full" }) };
  },
  "an attention pass's state read": async f => {
    f.agents.splice(0, 1, nativeAgent(f, "a"));
    const s = f.make();
    await s.ready;
    // The first periodic pass is a full scan; the next within a minute is not.
    await s.observe({ kind: "periodic" });
    await f.clock.jump(10_000);
    return { s, held: f.holdRead(), run: s.observe({ kind: "periodic" }) };
  },
  "an attention pass's host read": async f => {
    f.agents.splice(0, 1, nativeAgent(f, "a"));
    const s = f.make();
    await s.ready;
    await s.observe({ kind: "periodic" });
    await f.clock.jump(10_000);
    const held = gate(f.scope);
    f.holdRefresh("a", held.pass);
    return { s, held, run: s.observe({ kind: "periodic" }) };
  },
  "the observed turn's state read": async f => {
    f.agents.splice(0, 1, nativeAgent(f, "a"));
    const s = f.make();
    await s.ready;
    return { s, held: f.holdRead(), run: s.observe({ kind: "agent", agentId: "a" }) };
  },
  "the observed turn's write": async f => {
    f.agents.splice(0, 1, nativeAgent(f, "a"));
    const s = f.make();
    await s.ready;
    const held = f.holdWrite();
    return { s, held, lands: held.carries, run: s.observe({ kind: "agent", agentId: "a" }) };
  },
  "a status read's host read": async f => {
    const s = f.make();
    await s.ready;
    const held = gate(f.scope);
    f.holdRefresh("a", held.pass);
    return { s, held, run: s.session("a") };
  },
  "the conversation list's listing": async f => {
    const s = f.make();
    await s.ready;
    const release = f.holdList();
    return { s, held: { reached: f.listingHeld(), release }, run: s.list() };
  },
  "Compact now's settings read": async f => {
    const s = f.make();
    await s.ready;
    const held = gate(f.scope);
    f.holdSettings(0, held.pass);
    return { s, held, run: s.compactNow("a", f.agents[0].revision, "request-a") };
  },
  "Compact now's host read": async f => {
    const s = f.make();
    await s.ready;
    const held = gate(f.scope);
    f.holdRefresh("a", held.pass);
    return { s, held, run: s.compactNow("a", f.agents[0].revision, "request-a") };
  },
  "a skip's host read": async f => {
    const s = await scheduled(f);
    const held = gate(f.scope);
    f.holdRefresh("a", held.pass);
    return { s, held, run: s.skip("a", f.agents[0].revision) };
  },
};

// One test each, so a call that outlives its stop fails at the runner's bound
// on its own.
for (const [at, stopAt] of Object.entries(schedulerStopPoints)) {
  test(`a scheduler stopped at ${at} ends the call at once, and reads, writes, submits, removes and reports nothing`, async (t) => {
    const f = fixture(t);
    const { s, run, held, lands, queued } = await stopAt(f);
    // Its outcome is checked once it settles; a rejection is not left unhandled meanwhile.
    const settled = run.then(() => null, (error: unknown) => error);
    // A queued call is checked the same way: it ends with the stop.
    const queuedStopped = queued && assert.rejects(queued, Stopped, `${at}: the queued call ends with the stop`);
    await held.reached;
    // Taken before stop(), so what stop() itself did counts too.
    const before = (state: State = f.state) => JSON.stringify({ state, reads: f.counts.reads,
      writes: f.counts.writes, settings: f.counts.settings, readiness: f.counts.readiness,
      refreshes: f.counts.refreshes.length, lists: f.counts.lists, sent: f.calls,
      receipts: f.receiptCalls.length, errors: f.errors.length });
    const snapshot = before(lands?.());
    s.stop();
    assert.equal(f.timers.pending, 0, `${at}: stopping ends every wait and clears its timer`);
    // The call ends while its step is still held; one still waiting fails
    // here, at the runner's bound.
    const [outcome] = await waitAll([settled, queuedStopped]);
    // A call whose combined reads all stopped ends with each read's stop.
    assert.ok(outcome === null || everyCause(outcome).every(cause => cause instanceof Stopped),
      `${at}: the call ends by stopping, not ${String(outcome)}`);
    assert.equal(f.timers.pending, 0, `${at}: the ended call armed nothing on its way out`);
    await s.idle();
    held.release();
    // What the released step does next has run once the queued callbacks have.
    await f.drained();
    assert.equal(before(), snapshot, `${at}: nothing is read, written, submitted, removed or reported`);
    assert.equal(f.timers.pending, 0, `${at}: no wait is armed`);
  });
}

// An opaque `Timers` may return no handle; clearing by what setTimeout returned
// still clears the timer, as every wait does.
test("with timers that return no handle, the scheduler clears every timer it arms, the single-flight one too", async (t) => {
  const f = fixture(t);
  const opaque = undefinedHandleTimers();
  let armed = 0;
  const s = f.make({ timers: { ...opaque, setTimeout: (callback, ms) => { armed++; return opaque.setTimeout(callback, ms); } } });
  await s.ready;
  await s.observe({ kind: "full" });
  await f.drained();
  s.stop();
  assert.ok(armed > 0, "the pass armed its bounds and the single-flight timer");
  assert.deepEqual(opaque.cleared, Array.from({ length: armed }, () => undefined),
    "each one is cleared by the handle it returned");
});

test("a stopped scheduler starts no read, write, host call or timer for a call made after it stopped", async (t) => {
  const f = fixture(t);
  const s = await scheduled(f);
  s.stop();
  f.counts.reset();
  const revision = f.agents[0].revision;
  const calls: [string, () => Promise<unknown>][] = [
    ["tick", () => s.tick()], ["reconcile", () => s.reconcile()],
    ["full scan", () => s.observe({ kind: "full" })], ["periodic pass", () => s.observe({ kind: "periodic" })],
    ["turn end", () => s.observe({ kind: "agent", agentId: "a" })], ["observed turn", () => s.observedTurn(f.agents[0])],
    ["status", () => s.session("a")], ["list", () => s.list()], ["toggle", () => s.toggle("a", false)],
    ["skip", () => s.skip("a", revision)], ["undo", () => s.undoSkip("a", revision, "skip")],
    ["operation", () => s.operation("request-a")], ["Compact now", () => s.compactNow("a", revision, "request-a")],
    ["invalidate", () => s.invalidate("a")],
  ];
  for (const [name, call] of calls) {
    const outcome = await call().then(() => null, (error: unknown) => error);
    assert.ok(outcome === null || everyCause(outcome).every(cause => cause instanceof Stopped),
      `${name} ends by stopping, not ${String(outcome)}`);
  }
  await f.drained();
  const { reads, writes, lists, settings, readiness, refreshes } = f.counts;
  assert.deepEqual({ reads, writes, lists, settings, readiness, refreshes },
    { reads: 0, writes: 0, lists: 0, settings: 0, readiness: 0, refreshes: [] },
    "nothing is read, written or asked of the host");
  assert.deepEqual([f.calls, f.receiptCalls.length, f.timers.pending], [0, 0, 0]);
  f.reporter.assertReports([]);
});

// Reports ordered by subject, for failures that end together and so arrive in
// either order.
const bySubject = (all: Report[]) => all.toSorted((left, right) => left.subject.localeCompare(right.subject));
// What a pass reports: every failure its reads met once they have ended, each
// conversation's under that conversation, and each later one as it arrives.
const failureOf = (outcome: Promise<unknown>) => outcome.then(() => null, (error: unknown) => error);

test("an observation pass reports every failure it met, not only the first", async (t) => {
  const f = fixture(t);
  const s = f.make();
  await s.ready;
  const first = new Error("EIO: a"), second = new Error("EIO: b");
  f.use("list", async observe => { observe("a", () => Promise.reject(first)); observe("b", () => Promise.reject(second)); });
  await s.observe({ kind: "full" });
  f.reporter.assertReports([{ subject: "conversation a", error: first }, { subject: "conversation b", error: second }],
    "each once, under the conversation it belongs to");
});

test("a pass with an observation that times out and one that fails reports both", async (t) => {
  const f = fixture(t);
  const s = f.make();
  await s.ready;
  const fault = new Error("EACCES: ledger");
  f.use("list", async observe => { observe("a", () => new Promise<never>(() => {})); observe("b", () => Promise.reject(fault)); });
  const outcome = f.clock.watch(s.observe({ kind: "full" }));
  const handedAt = await f.started("handover a");
  await f.clock.endsAt(outcome, handedAt + 5_000, "the pass, at a's read bound");
  f.reporter.assertReports([{ subject: "conversation b", error: fault }, { subject: "conversation a", error: localTimeout("observer") }],
    "the real fault and the timeout beside it are both reported");
});

test("a listing or observation that fails after the pass stopped waiting on it reaches the error owner", async (t) => {
  const f = fixture(t);
  const s = f.make();
  await s.ready;
  const listingStep = held<never>(f.scope), readStep = held<never>(f.scope);
  f.use("list", observe => {
    observe("a", () => readStep.promise);
    return listingStep.promise;
  });
  // Each wait's own time is checked where it ends alone; here, that both
  // ended within their bound and what arrives later.
  await f.clock.finish(s.observe({ kind: "full" }), 5_000);
  const timeouts = [{ subject: "conversation a", error: localTimeout("observer") }, { subject: "observation", error: listTimeout }];
  f.reporter.assertReported(bySubject, timeouts, "both waits timed out");
  const later = (all: Report[]) => all.slice(timeouts.length);
  const listing = new Error("EIO: listing page"), read = new Error("EIO: ledger read");
  // Each late failure is handed to the owner as it arrives.
  listingStep.reject(listing);
  await f.drained();
  f.reporter.assertReported(later, [{ subject: "observation", error: listing }], "the listing's, under the observation");
  readStep.reject(read);
  await f.drained();
  f.reporter.assertReported(later, [{ subject: "observation", error: listing }, { subject: "conversation a", error: read }],
    "then the read's, under its conversation");
});

test("an observation that starts and fails after its pass completed reaches the error owner", async (t) => {
  const scope = cleanupScope(t);
  const f = fixture(t);
  const s = f.make();
  await s.ready;
  const page = gate(scope);
  const late = new Error("EIO: ledger read on a later page");
  f.use("list", async observe => { await page.pass(); observe("b", () => Promise.reject(late)); });
  const outcome = f.clock.watch(s.observe({ kind: "full" }));
  await page.reached;
  const listedAt = await f.started("list");
  await f.clock.endsAt(outcome, listedAt + 5_000, "the pass, at its listing's bound");
  f.reporter.assertReports([{ subject: "observation", error: listTimeout }], "the listing timed out");
  page.release();
  await f.drained();
  f.reporter.assertReports([{ subject: "observation", error: listTimeout }, { subject: "conversation b", error: late }]);
});

test("a full scan whose listing page fails records nothing, and still reports the failures of reads already started", async (t) => {
  const f = fixture(t);
  f.agents.splice(0, 1, nativeAgent(f, "a"));
  const s = f.make();
  await s.ready;
  const read = new Error("EIO: ledger of b"), page = new Error("listing page failed");
  f.use("list", async observe => {
    observe("a", () => Promise.resolve(structuredClone(f.agents[0])));
    observe("b", () => Promise.reject(read));
    throw page;
  });
  await s.observe({ kind: "full" });
  // In whichever order the page's and the read's failures arrived.
  f.reporter.assertReported(bySubject,
    [{ subject: "conversation b", error: read }, { subject: "observation", error: page }], "each failure is reported once, and neither hides the other");
  assert.deepEqual(reserved(f), [], "a partial full scan records nothing");
});

test("the settings list fails with the failures of the conversations it could not read, and reports none itself", async (t) => {
  const scope = cleanupScope(t);
  for (const later of ["ends", "fails"] as const) {
    const f = fixture(t);
    const s = f.make();
    await s.ready;
    const page = gate(scope);
    const observation = new Error("EIO: ledger"), listing = new Error("listing page failed");
    f.use("list", async observe => {
      observe("b", () => Promise.reject(observation));
      await page.pass();
      if (later === "fails") throw listing;
    });
    const outcome = failureOf(s.list());
    await page.reached;
    await f.drained();
    page.release();
    const error = await outcome;
    assertSame(failuresOf(error), later === "fails"
      ? [["conversation b", observation], [null, listing]]
      : [["conversation b", observation]],
      `${later}: the list's failure carries the conversation's cause${later === "fails" ? " and the listing's" : ""}, under the conversation it belongs to`);
    f.reporter.assertReports([], `${later}: the list reports nothing; its caller's boundary logs the failure`);
  }
});

test("a settings list names every row it could not build, not just the first", async (t) => {
  const f = fixture(t);
  f.agents.push({ ...f.agents[0], agentId: "b", sessionId: "native-b" });
  const s = f.make();
  await s.ready;
  const failures = new Map(["a", "b"].map((id): [string, Error] => [id, new Error(`row of ${id}`)]));
  f.gateway.readiness = agent => { throw present(failures.get(agent.agentId), agent.agentId); };
  assertSame(failuresOf(await failureOf(s.list())), [...failures.values()].map(error => [null, error]));
  f.reporter.assertReports([]);
});

test("a settings list whose conversation read outlasts its one deadline fails at it, and reports the read's own failure once", async (t) => {
  const scope = cleanupScope(t);
  const f = fixture(t);
  const s = f.make();
  await s.ready;
  const page = gate(scope);
  const observation = new Error("EIO: ledger");
  const failing = held<never>(scope);
  f.use("list", async observe => {
    observe("b", () => failing.promise);
    await page.pass();
  });
  const outcome = f.clock.watch(failureOf(s.list()));
  await page.reached;
  const listedAt = await f.started("list");
  // The page ends at once, so the list's end is the conversation read's bound alone.
  page.release();
  assertSame(failuresOf(await f.clock.endsAt(outcome, listedAt + 5_000, "the list, at its conversation read's bound")),
    [["conversation b", localTimeout("observer")]], "the conversation's read reaches the list's deadline, so the screen offers Retry");
  failing.reject(observation);
  await f.drained();
  f.reporter.assertReports([{ subject: "conversation b", error: observation }],
    "only the observation's own failure is reported, under its conversation, not the list's");
});

test("a settings list whose listing page outlasts its one deadline fails at it", async (t) => {
  const scope = cleanupScope(t);
  const f = fixture(t);
  const s = f.make();
  await s.ready;
  const page = gate(scope);
  f.use("list", async () => { await page.pass(); });
  const outcome = f.clock.watch(failureOf(s.list()));
  await page.reached;
  const listedAt = await f.started("list");
  assertSame(failuresOf(await f.clock.endsAt(outcome, listedAt + 5_000, "the list, at its listing page's bound")),
    [[null, listTimeout]], "the listing reaches the list's deadline, so the screen offers Retry");
  page.release();
});

test("an incomplete settings list fails at its state read's bound when that read is held", async (t) => {
  const f = fixture(t);
  const s = f.make();
  await s.ready;
  const observation = new Error("EIO: ledger");
  f.use("list", async observe => { observe("b", () => Promise.reject(observation)); });
  const read = f.holdRead();
  const reads = f.startsOf("read").length;
  const outcome = f.clock.watch(failureOf(s.list()));
  await read.reached;
  const readAt = await f.started("read", reads);
  // The list waits for every read it combined, the held state read to its bound.
  const error = await f.clock.endsAt(outcome, readAt + 5_000, "the list, at its state read's bound");
  assertSame(failuresOf(error), [[null, localTimeout("state")], ["conversation b", observation]],
    "the held state read ends at its bound, and the conversation's failure is delivered beside it, so the screen offers Retry");
  f.reporter.assertReports([]);
  read.release();
});

test("a host read already issued when the scheduler stops still has its failure reported", async (t) => {
  const scope = cleanupScope(t);
  const f = fixture(t);
  const s = f.make();
  await s.ready;
  const failing = held<never>(scope);
  const reading = gate(scope);
  f.use("refresh", async () => { await reading.pass(); return failing.promise; });
  const status = failureOf(s.session("a"));
  await reading.reached;
  reading.release();
  await f.drained();
  s.stop();
  assert.ok(await status instanceof Stopped, "the call ends at the stop");
  const defect = new TypeError("host read broke");
  failing.reject(defect);
  await f.drained();
  f.reporter.assertReports([{ subject: "conversation a", error: defect }], "the read's own failure is still handed on");
});

test("a status, list, undo, switch or Compact now request delivers every read that failed, not only the first", async (t) => {
  const scope = cleanupScope(t);
  const requests: [string, (s: ReturnType<ReturnType<typeof fixture>["make"]>, revision: string) => Promise<unknown>][] = [
    ["status", s => s.session("a")],
    ["list", s => s.list()],
    ["undo", (s, revision) => s.undoSkip("a", revision, "skip-1")],
    ["switch's row", s => s.toggle("a", false)],
    ["compact now", (s, revision) => s.compactNow("a", revision)],
  ];
  for (const [name, request] of requests) {
    const f = fixture(t);
    const s = f.make();
    await s.ready;
    const host = new Error(`EIO: ${name} host read`), settings = new Error(`EACCES: ${name} settings`);
    // The host read fails at once; the settings read fails only after it.
    if (name === "list") f.use("list", async () => { throw host; });
    else f.holdRefresh("a", async () => { throw host; });
    const held = gate(scope);
    f.holdSettings(0, async () => { await held.pass(); throw settings; });
    const outcome = failureOf(request(s, f.agents[0].revision));
    await held.reached;
    held.release();
    const error = await outcome;
    assert.ok(error instanceof AggregateError, `${name}: both failures arrive as one group`);
    assertSame(failuresOf(error), [[null, settings], [null, host]], `${name}: the later failure is not lost`);
  }
});

test("a tick reports its reconcile's failure while its reservation pass still sends what is due", async (t) => {
  const f = fixture(t);
  const s = f.make({ launches: true });
  await s.ready;
  // Due an hour after startup, when the tick prunes launches again too.
  await f.clock.to(5 * 60_000);
  await s.observedTurn(f.agents[0]);
  await f.clock.jump(55 * 60_000);
  const pruning = f.holdLaunchPrune();
  // The reconcile's state read is the tick's first; it fails.
  const read = f.own.read;
  const failure = new Error("EBUSY: state");
  let failed = false;
  f.use("read", async () => { if (!failed) { failed = true; throw failure; } return read(); });
  const tick = s.tick();
  await pruning.reached;
  await waitForStatus(f, "completed");
  assert.deepEqual(f.sent, ["a"], "the reservation pass ran beside it");
  const expected = [{ subject: "tick", error: failure }];
  f.reporter.assertReports(expected, "logged while the pruning is still held");
  pruning.release();
  await tick;
  f.reporter.assertReports(expected, "and not again when the tick ends");
});

test("a worker pass that cannot read the state is reported while another conversation is still inspected", async (t) => {
  const f = fixture(t);
  f.agents.splice(0, 1, nativeAgent(f, "a"), nativeAgent(f, "b"));
  const s = f.make();
  await s.ready;
  for (const agent of f.agents) await s.observedTurn(agent);
  await f.clock.jump(55 * 60_000);
  const b = gate(f.scope);
  f.holdRefresh("b", b.pass);
  // The first read after a's reservation is saved is its own worker pass's scan.
  const read = f.own.read, failure = new Error("EBUSY: state");
  let failed = false;
  f.use("read", async () => {
    if (!failed && f.state.operations.length > 0) { failed = true; throw failure; }
    return read();
  });
  const tick = s.tick();
  await b.reached;
  await f.drained();
  const expected = [{ subject: "tick", error: failure }];
  f.reporter.assertReports(expected, "logged while b's inspection is still held");
  b.release();
  await tick;
  f.reporter.assertReports(expected, "and not again when the tick ends");
});

test("a startup settings read that fails for a reason other than the host is reported, and recovery goes on", async (t) => {
  for (const [kind, failure] of [["defect", new TypeError("settings parse broke")],
    ["host not answering", new HostTimeout("agent")]] as const) {
    const f = fixture(t);
    // A reservation already past its due time, which unreadable settings leave alone.
    await f.store.write({ version: 1, disabled: [], operations: [], jobs: [{ agentId: "a", revision: f.agents[0].revision,
      endedAt: f.time - 60 * 60_000, status: "scheduled", detail: "due", activityKey: "k", sessionId: "native-a" }] });
    f.holdSettings(0, async () => { throw failure; });
    const s = f.make();
    await s.ready;
    assert.equal(f.state.jobs[0].status, "scheduled", `${kind}: recovery went on as if the settings were not ready`);
    f.reporter.assertReports(kind === "defect" ? [{ subject: "recovery", error: failure }] : [],
      `${kind}: ${kind === "defect" ? "the defect is reported" : "the host not answering is no defect"}`);
  }
});

test("the settings list ends at one deadline, however late a listing page hands over its conversation", async (t) => {
  const scope = cleanupScope(t);
  const f = fixture(t);
  const s = f.make();
  await s.ready;
  const page = gate(scope);
  const a = held<Observation>(scope);
  f.use("list", async observe => {
    observe("a", () => a.promise);
    await page.pass();
    observe("b", () => new Promise<never>(() => {}));
  });
  const outcome = f.clock.watch(failureOf(s.list()));
  await page.reached;
  const listedAt = await f.started("list");
  // a's read answers, so when the list ends depends on b's wait alone.
  a.resolve(structuredClone(f.agents[0]));
  await f.clock.to(listedAt + 4_999);
  page.release();
  assert.equal(await f.started("handover b"), listedAt + 4_999, "b is handed over a millisecond before the deadline");
  const error = await f.clock.endsAt(outcome, listedAt + 5_000, "the list, at its one deadline");
  assertSame(failuresOf(error), [["conversation b", anInstanceOf(WindowEnded)]],
    "a conversation handed over late waits only for what is left of that one deadline");
});

test("the settings list's one deadline is elapsed time, so a wall clock stepping back does not extend it", async (t) => {
  const scope = cleanupScope(t);
  const f = fixture(t);
  const s = f.make();
  await s.ready;
  const page = gate(scope);
  const a = held<Observation>(scope);
  f.use("list", async observe => {
    observe("a", () => a.promise);
    await page.pass();
    observe("b", () => new Promise<never>(() => {}));
  });
  const outcome = f.clock.watch(failureOf(s.list()));
  await page.reached;
  const listedAt = await f.started("list");
  a.resolve(structuredClone(f.agents[0]));
  // A clock correction steps the wall clock back ten seconds.
  f.clock.stepWall(-10_000);
  await f.clock.to(listedAt + 4_999);
  page.release();
  assert.equal(await f.started("handover b"), listedAt + 4_999, "b is handed over a millisecond before the deadline");
  const error = await f.clock.endsAt(outcome, listedAt + 5_000, "the list, five elapsed seconds after it started");
  assertSame(failuresOf(error), [["conversation b", anInstanceOf(WindowEnded)]],
    "the conversation handed over late ends at that one deadline");
});

test("the hourly history sweep keeps its pace in elapsed time, whatever the wall clock does", async (t) => {
  const f = fixture(t);
  const s = f.make({ receipts: true });
  await s.ready;
  assert.deepEqual(f.startsOf("sweep"), [0], "recovery sweeps at startup");
  // Each tick checks at the clock the test moved to whether an elapsed hour
  // has passed since the last sweep.
  const tickAt = async (at: number) => { await f.clock.to(at); await s.tick(); };
  // A sleep steps the wall clock forward two hours with no elapsed time.
  f.clock.stepWall(7_200_000);
  await tickAt(3_599_999);
  assert.deepEqual(f.startsOf("sweep"), [0], "a wall clock stepping forward sweeps no sooner");
  await tickAt(3_600_000);
  assert.deepEqual(f.startsOf("sweep"), [0, 3_600_000], "an elapsed hour brings the next sweep");
  // A clock correction steps the wall clock back three hours.
  f.clock.stepWall(-10_800_000);
  await tickAt(7_199_999);
  assert.deepEqual(f.startsOf("sweep"), [0, 3_600_000], "a wall clock stepping back brings no sweep early");
  await tickAt(7_200_000);
  assert.deepEqual(f.startsOf("sweep"), [0, 3_600_000, 7_200_000], "and delays none");
});

test("recovery expires reservations against the one time it read", async (t) => {
  const scope = cleanupScope(t);
  const f = fixture(t);
  // Due a millisecond after the wall time recovery reads.
  const endedAt = f.time + 1 - 55 * 60_000;
  assert.equal(dueAt(endedAt, DEFAULT_SETTINGS), f.time + 1);
  await f.store.write({ version: 1, disabled: [], operations: [], jobs: [{ agentId: "a", revision: f.agents[0].revision,
    endedAt, status: "scheduled", detail: "due", activityKey: "k", sessionId: "native-a" }] });
  const held = gate(scope);
  f.holdSettings(0, held.pass);
  const s = f.make({ clockStep: 1 });
  await held.reached;
  // Recovery reads the clock a moment before the reservation is due; a second
  // read would be at its due time.
  held.release();
  await s.ready;
  assert.equal(f.state.jobs[0].status, "scheduled", "not yet due at the time recovery read");
});

test("launch pruning keeps its hourly pace in elapsed time when the wall clock steps back", async (t) => {
  const f = fixture(t);
  const s = f.make({ launches: true });
  await s.ready;
  assert.equal(await f.started("prune"), 0, "pruned at startup");
  // A clock correction steps the wall clock back two hours.
  f.clock.stepWall(-7_200_000);
  // The tick waits for the pruning it starts.
  await f.clock.to(3_599_999);
  await s.tick();
  assert.deepEqual(f.startsOf("prune"), [0], "no pruning a millisecond before an elapsed hour");
  await f.clock.to(3_600_000);
  await s.tick();
  assert.deepEqual(f.startsOf("prune"), [0, 3_600_000], "an elapsed hour brings the next pruning, whatever the wall clock says");
});

// An observation whose observer could not be read for a real reason.
const faulty = (f: ReturnType<typeof fixture>, error: Error) => { f.agents[0].observer = { kind: "fault", error }; };
// Asserts every report so far as its subject and error, by identity.
const assertReportsOf = (f: ReturnType<typeof fixture>, expected: [string, unknown][], message?: string) =>
  f.reporter.assertReported(all => all.map(({ subject, error }) => [subject, error]), expected, message);

test("a status read of a session whose observer has a real fault returns its Check compact row and reports the fault once", async (t) => {
  const f = fixture(t), s = f.make(); await s.ready;
  const fault = new Error("EACCES: ledger");
  faulty(f, fault);
  const row = await s.session("a");
  assert.deepEqual([row?.status, row?.blockedReason], ["blocked", "observer_fault"], "the row, not a refresh failure");
  assert.equal(row && "observer" in row, false, "the row carries no server-side reason");
  assertReportsOf(f, [["conversation a", fault]]);
});

test("the settings list shows a session whose observer has a real fault, even with unknown usage, and reports it", async (t) => {
  const f = fixture(t), s = f.make(); await s.ready;
  const fault = new Error("EACCES: ledger");
  faulty(f, fault);
  f.agents[0].tokens = null;
  const rows = await s.list();
  assert.deepEqual(rows.map(row => [row.agentId, row.status, row.blockedReason]), [["a", "blocked", "observer_fault"]]);
  assertReportsOf(f, [["conversation a", fault]]);
});

test("a reservation that meets an observer fault stays scheduled, and the fault is reported", async (t) => {
  const f = fixture(t), s = f.make(); await s.ready;
  await s.observedTurn(f.agents[0]);
  await f.clock.jump(55 * 60_000);
  const fault = new Error("EACCES: ledger");
  faulty(f, fault);
  await s.tick();
  assert.equal(f.state.jobs[0].status, "scheduled", "reading nothing is never taken as a change");
  assert.equal(f.calls, 0);
  assertReportsOf(f, [["conversation a", fault]]);
});

test("an observer fault takes precedence over an ended reservation, but not over a running or uncertain compaction", async (t) => {
  const f = fixture(t), s = f.make(); await s.ready;
  await s.observedTurn(f.agents[0]);
  await s.skip("a", f.agents[0].revision);
  const fault = new Error("EACCES: ledger");
  faulty(f, fault);
  assert.equal((await s.session("a"))?.blockedReason, "observer_fault", "a skipped reservation shows the fault");
  assertReportsOf(f, [["conversation a", fault]]);
  f.state.operations.push({ id: "op", agentId: "a", revision: f.agents[0].revision, target: { sessionId: "native-a", activityKey: null },
    kind: "manual", state: "unknown", createdAt: f.time, updatedAt: f.time, inputFingerprint: null,
    result: { code: "unknown", message: "unconfirmed" } });
  f.state.jobs[0] = { ...f.state.jobs[0], status: "unknown", detail: "unconfirmed", operationId: "op" };
  assert.equal((await s.session("a"))?.status, "unknown", "an uncertain compaction keeps its own explanation");
  assertReportsOf(f, [["conversation a", fault], ["conversation a", fault]],
    "each read that meets the fault hands it to the reporter, which logs it once");
});

test("a session read whose observer fault arrives after the read's bound still reports it", async (t) => {
  const scope = cleanupScope(t);
  const f = fixture(t), s = f.make(); await s.ready;
  const held = gate(scope);
  const own = requestsOf(s, { ...f.gateway, reach: () => pending(host("agent"), Promise.resolve({
    ...reachedAgent(f.agents[0]),
    observe: () => pending(local("observer"), held.pass().then(() => f.agents[0])),
  })) });
  const status = f.clock.watch(failureOf(own.session("a")));
  await held.reached;
  const readAt = f.clock.timers.now();
  assertSame(failuresOf(await f.clock.endsAt(status, readAt + INSPECT_TIMEOUT_MS, "the observer read's bound")),
    [[null, localTimeout("observer")]], "the read timed out");
  const fault = new Error("EACCES: ledger");
  faulty(f, fault);
  held.release();
  await f.until(() => f.reporter.reports.length > 0);
  assertReportsOf(f, [["conversation a", fault]], "the late observation's fault still reaches the log");
});

test("launch folders are pruned at startup and then hourly, outside the state queue", async (t) => {
  const f = fixture(t);
  const held = f.holdLaunchPrune();
  const s = f.make({ launches: true });
  await s.ready;
  await held.reached;
  assert.equal((await s.toggle("a", false)).changed, true, "a held pruning holds no state change");
  held.release();
  await s.tick();
  await f.clock.tick(3_599_999);
  await s.tick();
  assert.deepEqual(f.startsOf("prune"), [0], "not again a millisecond before the hour");
  await f.clock.tick(1);
  await s.tick();
  assert.deepEqual(f.startsOf("prune"), [0, 3_600_000], "again an hour after startup");
});

test("a held history sweep holds no launch pruning, at startup or in an hourly tick", async (t) => {
  const f = fixture(t);
  const startup = f.holdReceipts("sweep");
  const s = f.make({ receipts: true, launches: true });
  await startup.reached;
  await f.until(() => f.launchPrunes === 1);
  startup.release();
  await s.ready;
  // Well past the hour, so only the order of the two is checked here.
  await f.clock.tick(3_600_000 + 10_000);
  const hourly = f.holdReceipts("sweep");
  const tick = s.tick();
  await hourly.reached;
  await f.until(() => f.launchPrunes === 2);
  hourly.release();
  await tick;
});

test("a launch pruning that fails is reported under its subject and waits for the next hourly cleanup", async (t) => {
  const f = fixture(t);
  const denied = new Error("EACCES: launch folder");
  f.failLaunchPrune(denied);
  const s = f.make({ launches: true });
  await s.ready;
  await f.until(() => f.reporter.reports.length > 0);
  f.reporter.assertReports([{ subject: "launch pruning", error: denied }]);
  await s.tick();
  await f.clock.tick(3_599_999);
  await s.tick();
  assert.deepEqual(f.startsOf("prune"), [0], "a failure does not bring the next pruning forward");
  await f.clock.tick(1);
  // The tick waits for the pruning it starts.
  await s.tick();
  assert.deepEqual(f.startsOf("prune"), [0, 3_600_000], "the next hourly cleanup, an hour after the failed one");
});

test("a status read whose settings read fails after the read's bound reports it under the settings read", async (t) => {
  const scope = cleanupScope(t);
  const f = fixture(t), s = f.make(); await s.ready;
  const held = gate(scope);
  const failure = new Error("EIO: settings");
  f.holdSettings(0, async () => { await held.pass(); throw failure; });
  const settingsReads = f.startsOf("settings").length;
  const status = f.clock.watch(failureOf(s.session("a")));
  await held.reached;
  const readAt = await f.started("settings", settingsReads);
  await f.clock.endsAt(status, readAt + 5_000, "the status read, at its settings read's bound");
  assertSame(failuresOf(await status.outcome), [[null, localTimeout("settings")]], "the read timed out");
  held.release();
  await f.until(() => f.reporter.reports.length > 0);
  f.reporter.assertReports([{ subject: "settings", error: failure }], "the late failure names the read it concerns");
});

test("a status read whose host read fails after the read's bound reports it under its conversation", async (t) => {
  const scope = cleanupScope(t);
  const f = fixture(t), s = f.make(); await s.ready;
  const held = gate(scope);
  const failure = new Error("EIO: host read");
  f.holdRefresh("a", async () => { await held.pass(); throw failure; });
  const status = f.clock.watch(failureOf(s.session("a")));
  await held.reached;
  const readAt = await f.started("refresh a");
  await f.clock.endsAt(status, readAt + 5_000, "the status read, at its host read's bound");
  assertSame(failuresOf(await status.outcome), [[null, hostTimeout]], "the read timed out");
  held.release();
  await f.until(() => f.reporter.reports.length > 0);
  f.reporter.assertReports([{ subject: "conversation a", error: failure }], "the late failure names the conversation it concerns");
});

test("a skip is recorded whatever the conversation's or the settings' read gave, with no undo when either was not read", async (t) => {
  const cases: [string, (f: ReturnType<typeof fixture>) => [string, unknown][], boolean][] = [
    ["the conversation's read fails", f => { const host = new Error("EIO: host read"); f.holdRefresh("a", async () => { throw host; }); return [["conversation a", host]]; }, false],
    ["the settings' read fails", f => { const settings = new Error("EACCES: settings"); f.holdSettings(0, async () => { throw settings; }); return [["settings", settings]]; }, true],
    ["both reads fail", f => {
      const host = new Error("EIO: host read"), settings = new Error("EACCES: settings");
      f.holdRefresh("a", async () => { throw host; });
      f.holdSettings(0, async () => { throw settings; });
      return [["settings", settings], ["conversation a", host]];
    }, false],
    ["the settings are not ready", f => { f.config = null; return []; }, true],
    ["the conversation is no longer eligible", f => { f.agents[0].eligible = false; return []; }, false],
  ];
  for (const [name, fail, rowRead] of cases) {
    const f = fixture(t), s = f.make();
    await s.ready;
    await s.observedTurn(f.agents[0]);
    const revision = f.agents[0].revision;
    const reported = fail(f);
    const result = await s.skip("a", revision);
    assert.equal(result.changed, true, `${name}: stopping a compaction is never refused`);
    assert.deepEqual([f.state.jobs[0].status, f.state.jobs[0].skipCause, f.state.jobs[0].skip],
      ["skipped", "user", undefined], `${name}: skipped by the user, with no undo window`);
    assert.equal(result.row === null, !rowRead, `${name}: the row is there exactly when the conversation was read`);
    assert.equal(result.row?.undoSkip ?? null, null, name);
    const bySubject = ([a]: readonly [string, unknown], [b]: readonly [string, unknown]) => a.localeCompare(b);
    f.reporter.assertReported(all => all.map(({ subject, error }) => [subject, error] as const).sort(bySubject),
      reported.sort(bySubject), `${name}: each failed read is logged under what it read`);
  }
});

test("a skip of a reservation the conversation has moved past is refused and changes nothing", async (t) => {
  const f = fixture(t), s = f.make();
  await s.ready;
  await s.observedTurn(f.agents[0]);
  const revision = f.agents[0].revision;
  f.agents[0].revision = new Date(f.time + 1_000).toISOString();
  const result = await s.skip("a", revision);
  assert.equal(refusalOf(result), "reservation_changed");
  assert.equal(f.state.jobs[0].status, "scheduled");
  assert.equal(result.row?.revision, f.agents[0].revision, "the refusal returns the current row");
});

test("a user's skip saved by an earlier release, with its undo and no cause, still reads and undoes as the user's", async (t) => {
  const f = fixture(t), s = f.make();
  await s.ready;
  await s.observedTurn(f.agents[0]);
  await s.skip("a", f.agents[0].revision);
  delete f.state.jobs[0].skipCause;
  const row = await sessionOf(s, "a");
  assert.equal(row.skipCause, "user");
  const undo = present(row.undoSkip, "the skip's undo");
  assert.equal((await s.undoSkip("a", revisionOf(row), undo.id)).changed, true);
});

test("a skipped row names its cause only while it shows as skipped", async (t) => {
  const f = fixture(t), s = f.make();
  await s.ready;
  await s.observedTurn(f.agents[0]);
  await s.skip("a", f.agents[0].revision);
  const fault = new Error("EACCES: ledger");
  faulty(f, fault);
  const row = await sessionOf(s, "a");
  assert.deepEqual([row.status, row.blockedReason, row.skipCause], ["blocked", "observer_fault", undefined]);
  assertReportsOf(f, [["conversation a", fault]]);
});

// A conversation's read is host calls and then the observer's files, waited on
// as one: the one still running at the limit is what timed out.
test("a pass whose reads time out names the part each was waiting on", async (t) => {
  const f = fixture(t);
  f.agents.splice(0, 1, nativeAgent(f, "a"), nativeAgent(f, "b"));
  const s = f.make();
  await s.ready;
  const never = () => new Promise<never>(() => {});
  f.use("list", async observe => {
    observe("a", () => staged(host("config"), never));
    observe("b", () => staged(host("config"), async at => { at(local("observer")); return await never(); }));
  });
  const outcome = f.clock.watch(s.observe({ kind: "full" }));
  const handedAt = await f.started("handover b");
  await f.clock.endsAt(outcome, handedAt + 5_000, "the pass, at its reads' bound");
  f.reporter.assertReports([{ subject: "conversation a", error: anInstanceOf(HostTimeout, { step: "config" }) },
    { subject: "conversation b", error: localTimeout("observer") }]);
});

// A stuck disk can hold a save, or a run's, for as long as it is stuck.
test("a pass reports the reads that timed out before it saves what the others found", async (t) => {
  const f = fixture(t);
  f.agents.splice(0, 1, nativeAgent(f, "a"), nativeAgent(f, "b"));
  f.holdListed("a", () => new Promise<void>(() => {}));
  const s = f.make();
  await s.ready;
  const saving = f.holdWrite();
  const pass = f.clock.watch(s.observe({ kind: "full" }));
  await f.clock.to(await f.started("handover a") + 5_000);
  await saving.reached;
  const expected = [{ subject: "conversation a", error: localTimeout("observer") }];
  f.reporter.assertReports(expected, "logged while the save is still held");
  saving.release();
  await pass.outcome;
  assert.deepEqual(reserved(f), ["b"]);
  f.reporter.assertReports(expected, "and not again when the pass ends");
});

test("a tick reports settings it could not read in time while the work beside it still runs", async (t) => {
  const f = fixture(t);
  const s = f.make({ launches: true });
  await s.ready;
  // An hour after startup's, the tick prunes too.
  await f.clock.to(3_600_000);
  const pruning = f.holdLaunchPrune();
  const earlier = f.startsOf("settings").length;
  f.holdSettings(0, () => new Promise<void>(() => {}));
  const tick = f.clock.watch(s.tick());
  await pruning.reached;
  await f.clock.to(await f.started("settings", earlier) + 5_000);
  const expected = [{ subject: "tick", error: localTimeout("settings") }];
  f.reporter.assertReports(expected, "logged while the pruning is still held");
  pruning.release();
  await tick.outcome;
  f.reporter.assertReports(expected, "and not again when the tick ends");
});

test("a status read that reaches its observer files late still ends at its one bound, naming them", async (t) => {
  const f = fixture(t);
  const s = f.make();
  await s.ready;
  const answered = gate(f.scope);
  f.use("refresh", () => staged(host("agent"), async at => {
    await answered.pass();
    at(local("observer"));
    return await new Promise<never>(() => {});
  }));
  const status = f.clock.watch(failureOf(s.session("a")));
  await answered.reached;
  const readAt = await f.started("refresh a");
  await f.clock.to(readAt + 4_900);
  answered.release();
  assertSame(failuresOf(await f.clock.endsAt(status, readAt + 5_000, "the status read, with no fresh limit for its files")),
    [[null, localTimeout("observer")]]);
});

test("a startup settings read that never ends is reported as local work, once, and recovery goes on without it", async (t) => {
  const f = fixture(t);
  await f.store.write({ version: 1, disabled: [], operations: [], jobs: [{ agentId: "a", revision: f.agents[0].revision,
    endedAt: f.time - 60 * 60_000, status: "scheduled", detail: "due", activityKey: "k", sessionId: "native-a" }] });
  const reading = gate(f.scope);
  f.holdSettings(0, reading.pass);
  const s = f.make();
  const ready = f.clock.watch(s.ready);
  await reading.reached;
  await f.clock.endsAt(ready, await f.started("settings") + 5_000, "startup, at its settings read's bound");
  assert.equal(f.state.jobs[0].status, "scheduled", "recovery went on as if the settings were not ready");
  f.reporter.assertReports([{ subject: "recovery", error: localTimeout("settings") }]);
});

// The requests of an account on a host that tells accounts apart, which it can
// be refused at any time. `asked` counts how often Paseo was asked for it.
function accountOf(f: ReturnType<typeof fixture>, scheduler: ReturnType<ReturnType<typeof fixture>["make"]>) {
  const account = { allowed: true, asked: 0 };
  const confirm = async () => {
    account.asked++;
    f.clock.changed();
    if (!account.allowed) throw new AccountDenied();
  };
  return { account, own: requestsOf(scheduler, { ...f.gateway, authority: { write: true,
    checks: () => [() => pending(host("agent"), confirm())] } }) };
}
const outcomeOf = (work: Promise<unknown>) => work.then(() => null, (error: unknown) => error);

for (const revoked of [true, false]) {
  test(`a request that waited its turn in the state queue ${revoked ? "does nothing once its access was taken away meanwhile"
    : "is asked for again and then served"}`, async (t) => {
    const requests: [string, (own: ReturnType<typeof accountOf>["own"], revision: string) => Promise<unknown>][] = [
      ["toggle", own => own.toggle("a", false)],
      ["skip", (own, revision) => own.skip("a", revision)],
      ["undo", (own, revision) => own.undoSkip("a", revision, "skip")],
      ["compact", (own, revision) => own.compactNow("a", revision, "request-a")],
      ["status", own => own.session("a")],
      ["result", own => own.operation("request-a", "a")],
    ];
    for (const [name, request] of requests) {
      const f = fixture(t);
      const scheduler = f.make();
      await scheduler.ready;
      f.agents[0] = nativeAgent(f, "a");
      await scheduler.observedTurn(f.agents[0]);
      const before = structuredClone(f.state);
      const { account, own } = accountOf(f, scheduler);
      const ahead = f.holdRead();
      const earlier = scheduler.invalidate("none");
      await ahead.reached;
      const answer = f.clock.watch(outcomeOf(request(own, f.agents[0].revision)));
      await f.clock.until(() => account.asked === 1);
      account.allowed = !revoked;
      ahead.release();
      await earlier;
      const error = await answer.outcome;
      assert.equal(error instanceof AccountDenied, revoked, name);
      assert.ok(account.asked > 1, name);
      if (revoked) assert.deepEqual([f.state, f.calls], [before, 0], name);
      else assert.equal(error, null, name);
    }
  });
}

test("a Compact now whose access ends while its acceptance waits for the state queue is not accepted", async (t) => {
  const f = fixture(t);
  const scheduler = f.make();
  await scheduler.ready;
  const { account, own } = accountOf(f, scheduler);
  const ahead = f.holdRead(() => f.counts.refreshes.length > 0);
  // Another change takes the queue while this request reads its conversation.
  let earlier: Promise<void> | undefined;
  f.holdRefresh("a", async () => { earlier ??= scheduler.invalidate("none"); await ahead.reached; });
  const answer = f.clock.watch(outcomeOf(own.compactNow("a", f.agents[0].revision, "request-a")));
  // The second access check now supplies the conversation to inspect.
  // Revoke only once the competing transaction actually owns the queue.
  await ahead.reached;
  await f.clock.to(f.clock.timers.now());
  account.allowed = false;
  ahead.release();
  await earlier;
  assert.ok(await answer.outcome instanceof AccountDenied);
  assert.deepEqual([f.state.operations, f.state.jobs, f.calls], [[], [], 0]);
});

test("access confirmed before a slow state read is asked for again after it, until the request's time ends", async (t) => {
  for (const [late, asked] of [[0, 1], [1, 2]] as const) {
    const f = fixture(t);
    const scheduler = f.make();
    await scheduler.ready;
    const { account, own } = accountOf(f, scheduler);
    const reading = f.holdRead();
    const answer = f.clock.watch(outcomeOf(own.operation("none", "a")));
    await reading.reached;
    await f.clock.jump(ACCESS_CONFIRMED_MS + late);
    reading.release();
    assert.equal(await answer.outcome, null);
    assert.equal(account.asked, asked);
  }
  // The request's own state read outlasts it: access is still recent, but
  // nobody waits for the change any longer.
  for (const change of ["toggle", "skip"] as const) {
    const f = fixture(t);
    const scheduler = f.make();
    await scheduler.ready;
    f.agents[0] = nativeAgent(f, "a");
    await scheduler.observedTurn(f.agents[0]);
    const before = structuredClone(f.state);
    const { account, own } = accountOf(f, scheduler);
    const ahead = f.holdRead();
    const earlier = scheduler.invalidate("none");
    await ahead.reached;
    const answer = f.clock.watch(outcomeOf(change === "toggle" ? own.toggle("a", false) : own.skip("a", f.agents[0].revision)));
    await f.clock.until(() => account.asked === 1);
    await f.clock.jump(MANUAL_REQUEST_MS - 100);
    const reading = f.holdRead();
    ahead.release();
    await reading.reached;
    assert.equal(account.asked, 2);
    await f.clock.jump(200);
    assertSame(await answer.outcome, anInstanceOf(WindowEnded));
    reading.release();
    await scheduler.invalidate("none");
    await earlier;
    assert.deepEqual(f.state, before, change);
    f.reporter.assertReported(all => all.every(({ error }) => error instanceof WindowEnded), true);
  }
  const f = fixture(t);
  const scheduler = f.make();
  await scheduler.ready;
  const { own } = accountOf(f, scheduler);
  const stuck = f.holdRead();
  const earlier = scheduler.invalidate("none");
  await stuck.reached;
  const answer = f.clock.watch(outcomeOf(own.toggle("a", false)));
  await f.clock.jump(MANUAL_REQUEST_MS);
  assertSame(await answer.outcome, anInstanceOf(WindowEnded));
  stuck.release();
  await earlier;
  await scheduler.idle();
  assert.deepEqual(f.state.disabled, []);
});

test("a request whose turn to read the state comes after it gave up reads nothing", async (t) => {
  type Own = ReturnType<typeof schedulerWithCaller>;
  for (const [name, ask] of [
    ["list", (own: Own) => own.list()],
    ["operation of no conversation", (own: Own) => own.operation("request-a")],
    ["status on an earlier host", (own: Own) => own.session("a")],
  ] as const) {
    const f = fixture(t), scheduler = f.make();
    await scheduler.ready;
    const ahead = f.holdRead();
    const earlier = scheduler.invalidate("none");
    await ahead.reached;
    const answer = f.clock.watch(outcomeOf(ask(scheduler)));
    const from = f.clock.timers.now();
    assertSame(everyCause(await f.clock.endsAt(answer, from + INSPECT_TIMEOUT_MS, name)), [localTimeout("state")], name);
    const reads = f.counts.reads;
    ahead.release();
    await earlier;
    await scheduler.idle();
    assert.equal(f.counts.reads, reads, name);
  }
});

// A list of conversations "a" and "b" whose last look at the account's access
// `asking` answers: `nth` counts the times Paseo was asked for that one.
function listOfTwo(t: ScopeContext, asking: (f: ReturnType<typeof fixture>, id: string, nth: number) => Promise<void>) {
  const f = fixture(t), scheduler = f.make();
  f.addAgent("b");
  const asked: string[] = [];
  const own = requestsOf(scheduler, { ...f.gateway, authority: { write: true, checks: id => [() => {
    asked.push(id);
    f.clock.changed();
    return pending(host("agent"), asking(f, id, asked.filter(other => other === id).length));
  }] } });
  return { f, scheduler, asked, list: async () => { await scheduler.ready; return (await own.list()).map(row => row.agentId); } };
}

test("a list gives only conversations the account may read at one moment, however long each answer took", async (t) => {
  // Whose answer is slow, by how much, and whether the other's access ends meanwhile.
  for (const [slow, waited, lost, listed, asked] of [
    ["b", ACCESS_CONFIRMED_MS, true, ["a", "b"], ["a", "b"]],
    ["b", ACCESS_CONFIRMED_MS + 1, true, ["b"], ["a", "b", "a"]],
    ["a", ACCESS_CONFIRMED_MS + 1, true, ["a"], ["a", "b", "b"]],
    ["b", ACCESS_CONFIRMED_MS + 1, false, ["a", "b"], ["a", "b", "a"]],
  ] as const) {
    const held = gate(cleanupScope(t));
    const two = listOfTwo(t, async (_f, id, nth) => {
      if (id === slow) await held.pass();
      else if (nth > 1 && lost) throw new AccountDenied();
    });
    const list = two.list();
    await held.reached;
    await two.f.clock.until(() => two.asked.length === 2);
    await two.f.clock.jump(waited);
    held.release();
    assert.deepEqual([await list, two.asked], [listed, asked], `${slow} ${waited} ${lost}`);
  }
});

test("a list read slowly is still given, and one that cannot be confirmed in its 5 seconds fails whole", async (t) => {
  const two = listOfTwo(t, async () => {});
  const listing = two.f.holdList();
  const list = two.list();
  await two.f.clock.until(() => two.f.counts.lists === 1);
  await two.f.clock.jump(INSPECT_TIMEOUT_MS - 1_000);
  listing();
  assert.deepEqual([await list, two.asked], [["a", "b"], ["a", "b"]]);

  // "b" answers late enough that "a" is asked for again, which never answers.
  const held = gate(cleanupScope(t)), never = gate(cleanupScope(t));
  const stuck = listOfTwo(t, async (_f, id, nth) => { if (id === "b") await held.pass(); else if (nth > 1) await never.pass(); });
  const answer = stuck.f.clock.watch(outcomeOf(stuck.list()));
  await held.reached;
  await stuck.f.clock.jump(INSPECT_TIMEOUT_MS - 100);
  held.release();
  await never.reached;
  const failure = await stuck.f.clock.endsAt(answer, INSPECT_TIMEOUT_MS, "the list");
  assert.ok(failure instanceof Error);
  never.release();
  await stuck.f.clock.drained();
  assert.deepEqual(stuck.asked, ["a", "b", "a"], "nothing is asked for a list nobody waits for");
});

test("a conversation Paseo cannot answer for fails the list beside one it refuses, and a stop ends the list quietly", async (t) => {
  const broken = new Error("directory unavailable");
  const two = listOfTwo(t, async (_f, id) => { throw id === "a" ? new AccountDenied() : broken; });
  assertSame(attributedCauses("list", await outcomeOf(two.list())), [["conversation b", broken]]);

  const held = gate(cleanupScope(t));
  const stopped = listOfTwo(t, held.pass);
  const answer = outcomeOf(stopped.list());
  await held.reached;
  stopped.scheduler.stop();
  assert.ok(everyCause(await answer).every(cause => causeChain(cause).some(link => link instanceof Stopped)));
});

test("a switch that was saved is answered as changed, with its row only if that could be read in the request's time", async (t) => {
  const saved = async (f: ReturnType<typeof fixture>, at: number) => {
    const scheduler = f.make();
    await scheduler.ready;
    const { account, own } = accountOf(f, scheduler);
    const write = f.holdWrite();
    const writes = f.counts.writes;
    const answer = f.clock.watch(own.toggle("a", false).then(value => ({ value }), (error: unknown) => ({ error })));
    await write.reached;
    await f.clock.to(at);
    return { account, answer, release: write.release, writes: () => f.counts.writes - writes, scheduler };
  };
  const slow = fixture(t), reading = gate(slow.scope);
  const late = await saved(slow, MANUAL_REQUEST_MS - 1_000);
  slow.holdRefresh("a", reading.pass);
  late.release();
  await reading.reached;
  assert.deepEqual(await slow.clock.endsAt(late.answer, MANUAL_REQUEST_MS, "the request, whose change was saved in time"),
    { value: { changed: true, row: null } });
  const asked = late.account.asked;
  await slow.clock.to(MANUAL_REQUEST_MS + 5_000);
  reading.release();
  await slow.clock.drained();
  assert.deepEqual([slow.state.disabled, late.writes(), late.account.asked], [["a"], 1, asked], "saved once, and nothing more is asked");

  const never = fixture(t), unsaved = await saved(never, 0);
  assertSame(await never.clock.endsAt(unsaved.answer, MANUAL_REQUEST_MS, "the request, whose change is still being saved"),
    { error: anInstanceOf(WindowEnded) });
  unsaved.release();
  await unsaved.scheduler.idle();

  const revoked = fixture(t), refused = await saved(revoked, 0);
  refused.account.allowed = false;
  refused.release();
  assertSame(await refused.answer.outcome, { error: anInstanceOf(AccountDenied) });
  assert.deepEqual(revoked.state.disabled, ["a"], "saved while it was allowed");

  const failing = fixture(t), failed = await saved(failing, 0), broken = new Error("directory unavailable");
  failing.holdRefresh("a", async () => { throw broken; });
  failed.release();
  assertSame(await failed.answer.outcome, { error: broken });
});

test("a skip or its undo whose first read ends late saves nothing once its 25 seconds are over", async (t) => {
  for (const change of ["skip", "undo"] as const) {
    const f = fixture(t), scheduler = f.make();
    await scheduler.ready;
    f.agents[0] = nativeAgent(f, "a");
    await scheduler.observedTurn(f.agents[0]);
    const { revision } = f.agents[0], { account, own } = accountOf(f, scheduler);
    const skipId = change === "undo" ? present((await own.skip("a", revision)).row?.undoSkip?.id, "a skip to undo") : "";
    const before = structuredClone(f.state), asked = account.asked, refresh = gate(f.scope);
    f.holdRefresh("a", refresh.pass);
    const startedAt = f.clock.timers.now();
    const answer = f.clock.watch(outcomeOf(change === "skip" ? own.skip("a", revision) : own.undoSkip("a", revision, skipId)));
    await refresh.reached;
    await f.clock.jump(INSPECT_TIMEOUT_MS - 1_000);
    const ahead = f.holdRead(), earlier = scheduler.invalidate("none");
    await ahead.reached;
    refresh.release();
    await f.clock.until(() => account.asked === asked + 1);
    await f.clock.jump(MANUAL_REQUEST_MS - (f.clock.timers.now() - startedAt));
    ahead.release();
    assertSame(await answer.outcome, anInstanceOf(WindowEnded));
    await earlier;
    await scheduler.idle();
    assert.deepEqual(f.state, before, change);
    f.reporter.assertReported(all => all.every(({ error }) => error instanceof WindowEnded), true);
  }
});

test("a lookup without a conversation ends with its state read's bound, and asks Paseo nothing afterwards", async (t) => {
  const f = fixture(t);
  const scheduler = f.make();
  await scheduler.ready;
  await scheduler.compactNow("a", f.agents[0].revision, "request-a");
  await waitForStatus(f, "completed");
  const { account, own } = accountOf(f, scheduler);
  const reading = f.holdRead();
  const answer = f.clock.watch(outcomeOf(own.operation("request-a")));
  await reading.reached;
  await f.clock.jump(INSPECT_TIMEOUT_MS);
  assertSame(await answer.outcome, localTimeout("state"));
  reading.release();
  await scheduler.idle();
  assert.equal(account.asked, 0);
});

test("an account's status read records nothing itself: the plugin reads and records the reply it saw", async (t) => {
  const f = fixture(t);
  const scheduler = f.make();
  await scheduler.ready;
  f.agents[0] = nativeAgent(f, "a");
  const { own } = accountOf(f, scheduler);
  // The plugin's own read of the conversation, after the account's.
  const reading = gate(f.scope);
  f.holdRefresh("a", async () => { if (f.counts.refreshes.length > 1) await reading.pass(); });
  const row = await own.session("a");
  await reading.reached;
  assert.deepEqual([row?.agentId, f.state.jobs], ["a", []]);
  reading.release();
  await f.clock.until(() => f.state.jobs.length === 1);
  assert.equal(f.state.jobs[0].activityKey, f.agents[0].activityKey);
  // A reply already recorded is not read again.
  f.counts.reset();
  await own.session("a");
  assert.deepEqual(f.counts.refreshes, ["a"]);
});

test("a targeted read includes synchronous acquisition in the five seconds", async t => {
  const f = fixture(t);
  let spent = 0;
  const s = f.make({ timers: { ...f.timers, now: () => f.timers.now() + spent } });
  await s.ready;
  f.use("refresh", () => {
    spent = 2_000;
    return new Promise<never>(() => {});
  });
  const pass = f.clock.watch(s.observe({ kind: "agent", agentId: "a" }));
  const at = await f.started("refresh a");
  await f.clock.endsAt(pass, at + 3_000, "the remaining read time");
  f.reporter.assertReports([{ subject: "conversation a", error: anInstanceOf(HostTimeout, { step: "agent" }) }]);
});

test("a toggle that spends its remaining time preparing the change starts no write", async t => {
  const f = fixture(t);
  let spent = 0;
  const s = f.make({ timers: { ...f.timers, now: () => f.timers.now() + spent } });
  await s.ready;
  const { own } = accountOf(f, s);
  f.use("read", async () => {
    const state = await f.own.read();
    // Reading the saved entries takes the last of the request's time.
    Object.defineProperty(state.disabled, 0, { get() { spent = MANUAL_REQUEST_MS; return "b"; } });
    return state;
  });
  const before = f.startsOf("write").length;
  await assert.rejects(own.toggle("a", false), WindowEnded);
  assert.equal(f.startsOf("write").length, before);
  assert.deepEqual(f.state.disabled, []);
});

test("the second permission check gets its own read time within the same request", async t => {
  const f = fixture(t);
  let spent = 0;
  const s = f.make({ timers: { ...f.timers, now: () => f.timers.now() + spent } });
  await s.ready;
  const own = requestsOf(s, { ...f.gateway, authority: { write: true,
    checks: () => [
      () => {
        spent = 2_000;
        return pending(host("agent"), Promise.resolve());
      },
      () => pending(host("access-status"), new Promise<never>(() => {})),
    ],
  } });
  const answer = f.clock.watch(failureOf(own.toggle("a", false)));
  const fault = await f.clock.endsAt(answer, 5_000, "the status check");
  assertSame(fault, anInstanceOf(HostTimeout, { step: "access-status" }));
});

test("closed conversation history and refusals on older hosts are independent of automation settings", async t => {
  const f = fixture(t), s = f.make();
  await s.ready;
  const live = f.agents[0];
  const closed = reachedAgent({ ...live, eligible: false, idle: false }, () => true);
  const own = s.requests({ ...f.gateway, providers: async () => [],
    reach: () => pending(host("agent"), Promise.resolve(closed)) });
  const before = f.counts.settings;
  f.holdSettings(0, async () => { throw new Error("settings unavailable"); });
  assert.deepEqual(await own.session("a"), { row: null, closedHistory: { last: null } });
  assert.equal(refusalOf(await own.skip("a", live.revision)), "conversation_closed");
  assert.equal(refusalOf(await own.undoSkip("a", live.revision, "skip")), "conversation_closed");
  assert.equal((await own.compactNow("a", live.revision, "manual")).reason, "conversation_unavailable");
  assert.equal(f.counts.settings, before);
});

test("an expired state read cannot reuse the old Claude profile classification", async t => {
  const f = fixture(t), s = f.make();
  await s.ready;
  let claude = true, reads = 0;
  const service = paseoHost({ config: { get: async () => {
    reads++;
    return { config: { providers: { profile: { extends: claude ? "claude" : "other" } } } };
  } } });
  const paseo = paseoHost({ agents: { ref: () => ({ refresh: async () => {
    const found = hostAgent("/work");
    found.agent.provider = "profile";
    found.agent.status = "closed";
    return found;
  } }) } });
  const gateway = createGateway({ service, observer: observerFake(), now: f.clock.now, timers: f.timers, answered: () => {} });
  const own = s.requests(gateway.caller({ paseo, account: { permissions: [] } }));
  const held = f.holdRead();
  const answer = own.session("a");
  await held.reached;
  await f.clock.jump(ACCESS_CONFIRMED_MS + 1);
  assert.equal(reads, 1);
  claude = false;
  held.release();
  assert.deepEqual([await answer, reads], [{ row: null, access: { write: false } }, 2]);
});

for (const action of ["undo", "compact"]) {
  test(`a queued ${action} cannot act on the live conversation after it has closed`, async t => {
    const f = fixture(t), s = f.make();
    await s.ready;
    const live = nativeAgent(f, "a");
    f.agents[0] = live;
    await s.observedTurn(live);
    if (action === "undo") await s.skip("a", live.revision);
    const before = structuredClone(f.state);
    let closed = false;
    const inspection = gate(cleanupScope(t));
    const snapshot = () => closed
      ? reachedAgent({ ...live, eligible: false, idle: false }, () => true)
      : { ...reachedAgent(live), observe: () => pending(local("observer"), inspection.pass().then(() => live)) };
    const own = requestsOf(s, { ...f.gateway, authority: { write: true,
      checks: () => [() => pending(host("agent"), Promise.resolve(snapshot()))] } });
    const answer = action === "undo"
      ? own.undoSkip("a", live.revision, present(f.state.jobs[0].skip, "matching skip").id)
      : own.compactNow("a", live.revision, "new-manual");
    // Only acceptance inspects the live turn. The stored-answer lookup has finished.
    await inspection.reached;
    const held = f.holdRead();
    const earlier = s.invalidate("none");
    await held.reached;
    inspection.release();
    await f.clock.to(f.clock.timers.now());
    closed = true;
    held.release();
    await earlier;
    const response = await answer;
    if ("changed" in response) assert.equal(refusalOf(response), "conversation_closed");
    else assert.deepEqual([response.code, response.reason, response.operationId], ["blocked", "conversation_unavailable", null]);
    assert.deepEqual([f.state, f.calls], [before, 0]);
  });
}

test("a delayed account reply cannot start a service scan after a newer status saw no finished turn", async t => {
  const f = fixture(t), s = f.make();
  await s.ready;
  const slow = gate(cleanupScope(t));
  const live = nativeAgent(f, "a");
  const own = (agent: Observation, delay: boolean) => requestsOf(s, { ...f.gateway, authority: { write: false,
    checks: () => [() => pending(host("agent"), (async () => {
      if (delay) await slow.pass();
      return reachedAgent(agent);
    })())] } });
  const before = [...f.counts.refreshes];
  const older = own(live, true).session("a");
  await slow.reached;
  await own({ ...live, idle: false, observedEndedAt: null, activityKey: null }, false).session("a");
  slow.release();
  await older;
  await f.clock.to(f.clock.timers.now());
  assert.deepEqual(f.counts.refreshes, before);
});

test("a legacy status that waited for state cannot schedule a turn after closure", async t => {
  const f = fixture(t), s = f.make();
  await s.ready;
  const live = nativeAgent(f, "a");
  const before = structuredClone(f.state);
  const held = f.holdRead(), read = gate(cleanupScope(t));
  let closed = false;
  const own = s.requests({ ...f.gateway, providers: async () => [], reach: () => {
    const captured = closed ? reachedAgent({ ...live, eligible: false, idle: false }, () => true) : reachedAgent(live);
    return pending(host("agent"), read.pass().then(() => captured));
  } });
  const earlier = s.invalidate("none");
  await held.reached;
  const answer = own.session("a");
  await read.reached;
  read.release();
  await f.clock.to(f.clock.timers.now());
  closed = true;
  held.release();
  await earlier;
  assert.deepEqual([await answer, f.state], [{ row: null, closedHistory: { last: null } }, before]);
});

test("a busy state queue leaves recording a legacy status to a fresh service observation", async t => {
  const f = fixture(t), s = f.make();
  await s.ready;
  const persisted = new Set<string | undefined>();
  f.use("write", async (next: State) => {
    await f.own.write(next);
    for (const job of next.jobs) persisted.add(job.activityKey);
  });
  const live = nativeAgent(f, "a", "earlier");
  const reading = gate(cleanupScope(t));
  const own = requestsOf(s, { ...f.gateway, reach: () => pending(host("agent"),
    reading.pass().then(() => reachedAgent(live))) });
  const answer = f.clock.watch(own.session("a"));
  await reading.reached;
  const held = f.holdRead();
  const competing = s.invalidate("none");
  await held.reached;
  const latest = nativeAgent(f, "a", "later");
  f.agents[0] = latest;
  reading.release();
  await f.clock.to(f.clock.timers.now());
  assert.equal(answer.settled, true);
  assert.equal((await answer.outcome)?.agentId, "a");
  assert.equal(f.state.jobs.length, 0);
  held.release();
  await competing;
  await f.clock.to(f.clock.timers.now());
  assert.deepEqual(persisted, new Set([latest.activityKey]));
  assert.deepEqual(f.state.jobs.map(job => job.activityKey), [latest.activityKey]);
});
