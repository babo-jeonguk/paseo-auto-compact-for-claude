import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { createHistorySweep, HISTORY_RETENTION_MS, type OperationReceipts } from "./retention";
import { createStore } from "../state/store";
import { host, local, pending } from "../runtime/deadline";
import { DEFAULT_SETTINGS } from "../../shared/settings";
import { DAY_MS, HOUR_MS } from "../../shared/units";
import type { Observation, State, StoredOperation } from "../state/model";
import { fakeTimers } from "../../tests/support/timers";
import { recorder, testClock, type Call } from "../../tests/support/test-clock";
import { diskOf } from "../../tests/support/recorded-files";
import { failuresOf } from "../../tests/support/failures";
import { present } from "../../tests/support/present";
import { assertSame } from "../../tests/support/same";
import { testReporter } from "../../tests/support/report";
import { schedulerWithCaller, type TestGateway } from "../../tests/support/requests";
import { cleanupScope, type CleanupScope } from "../../tests/support/scope";

const now = HISTORY_RETENTION_MS + 1000;
const operation = (id: string, state: StoredOperation["state"] = "succeeded", updatedAt = 1000): StoredOperation => ({
  id, state, agentId: "a", revision: new Date(1000).toISOString(),
  target: { sessionId: "native-a", activityKey: "generation:1" },
  kind: "manual", createdAt: 500, updatedAt, inputFingerprint: "fingerprint",
  result: { code: "completed", message: "completed boundary" },
});
const stateWith = (...operations: StoredOperation[]): State => ({ version: 1, disabled: ["a"], jobs: [], operations });

// One scheduler's sweep over a state that is stored as it is written. `steps`
// holds each clock reading and effect in order. What a test puts in `during`
// runs inside the step of that name, before the step takes effect: it moves a
// clock, or throws so the step fails.
function sweeping(initial: State, options: { receipts: boolean } = { receipts: true }) {
  let stored = structuredClone(initial);
  const clocks = { wall: now, elapsed: 0 };
  const during = new Map<string, () => void>();
  const sweeps: Array<{ retained: string[]; cutoff: number }> = [];
  let steps: string[] = [];
  const step = (name: string) => { steps.push(name); during.get(name)?.(); };
  const sweep = createHistorySweep({
    store: {
      read: async () => { step("read"); return structuredClone(stored); },
      write: async next => { step("write"); stored = structuredClone(next); },
    },
    receipts: options.receipts ? {
      remove: async (agentId, id) => step(`remove ${agentId}/${id}`),
      sweep: async (retained, cutoff) => {
        sweeps.push({ retained: retained.map(entry => entry.id), cutoff });
        step("sweep");
      },
    } : undefined,
    now: () => { steps.push("wall"); return clocks.wall; },
    elapsed: () => { steps.push("elapsed"); return clocks.elapsed; },
  });
  return { sweep, clocks, during, sweeps,
    stored: () => stored.operations.map(entry => entry.id),
    // The steps since the last call.
    steps() { const taken = steps; steps = []; return taken; } };
}
const failing = (error: Error) => () => { throw error; };

test("a sweep retires the finished operations a week old, and no pending or younger one", async () => {
  const f = sweeping(stateWith(
    operation("succeeded"), { ...operation("failed", "failed"), agentId: "b" }, operation("unknown", "unknown"), operation("expired", "expired"),
    operation("requested", "requested", 0), operation("dispatching", "dispatching", 0), operation("observing", "observing", 0),
    operation("recent", "succeeded", 1001), operation("future", "succeeded", now + 1),
    { ...operation("created recently", "succeeded", 0), createdAt: 1001 }));
  const retained = ["requested", "dispatching", "observing", "recent", "future", "created recently"];
  assert.equal(await f.sweep(), null);
  assert.deepEqual(f.steps(), ["elapsed", "wall", "read",
    "remove a/succeeded", "remove b/failed", "remove a/unknown", "remove a/expired", "write", "sweep"]);
  assert.deepEqual(f.stored(), retained);
  assert.deepEqual(f.sweeps, [{ retained, cutoff: 1000 }]);
});

test("a full batch leaves the next sweep due at once, even when nothing is left", async () => {
  const ids = (count: number) => Array.from({ length: count }, (_, index) => `old-${index}`);
  const removals = (from: string[]) => from.map(id => `remove a/${id}`);
  // The last ones ended first: a batch goes by stored order, not by age.
  const more = sweeping(stateWith(...ids(105).map((id, index) => operation(id, "succeeded", 1000 - index)), operation("young", "succeeded", now)));
  assert.equal(await more.sweep(), null);
  assert.deepEqual(more.steps(), ["elapsed", "wall", "read", ...removals(ids(105).slice(0, 100)), "write", "sweep"]);
  assert.deepEqual(more.stored(), [...ids(105).slice(100), "young"]);
  assert.equal(await more.sweep(), null);
  assert.deepEqual(more.steps(), ["elapsed", "wall", "read", ...removals(ids(105).slice(100)), "write", "sweep"]);
  assert.deepEqual(more.stored(), ["young"]);
  assert.equal(await more.sweep(), null);
  assert.deepEqual(more.steps(), ["elapsed"]);

  const exact = sweeping(stateWith(...ids(100).map(id => operation(id))));
  assert.equal(await exact.sweep(), null);
  assert.deepEqual(exact.stored(), []);
  exact.steps();
  assert.equal(await exact.sweep(), null);
  assert.deepEqual(exact.steps(), ["elapsed", "wall", "read", "sweep"], "nothing removed, nothing written");
  assert.equal(await exact.sweep(), null);
  assert.deepEqual(exact.steps(), ["elapsed"]);
});

test("a failed removal keeps its record, and comes back before the failure of the orphan sweep", async () => {
  const f = sweeping(stateWith(operation("blocked"), operation("clean"), operation("busy")));
  const blocked = new Error("permission denied"), busy = new Error("receipt busy"), lost = new Error("folder gone");
  f.during.set("remove a/blocked", failing(blocked)).set("remove a/busy", failing(busy)).set("sweep", failing(lost));
  assertSame(failuresOf(present(await f.sweep(), "the pass's failures").error), [[null, blocked], [null, busy], [null, lost]]);
  assert.deepEqual(f.steps(), ["elapsed", "wall", "read", "remove a/blocked", "remove a/clean", "remove a/busy", "write", "sweep"]);
  assert.deepEqual(f.stored(), ["blocked", "busy"]);
  assert.deepEqual(f.sweeps, [{ retained: ["blocked", "busy"], cutoff: 1000 }], "the receipts of failed removals stay protected");

  f.during.delete("sweep");
  assertSame(failuresOf(present(await f.sweep(), "the pass's failures").error), [[null, blocked], [null, busy]]);
  assert.deepEqual(f.steps(), ["elapsed", "wall", "read", "remove a/blocked", "remove a/busy", "sweep"], "nothing removed, nothing written");
  f.during.clear();
  assert.equal(await f.sweep(), null, "a failed removal is due again at once");
  assert.deepEqual(f.steps(), ["elapsed", "wall", "read", "remove a/blocked", "remove a/busy", "write", "sweep"]);
  assert.deepEqual(f.stored(), []);
});

for (const { step, done, stored, again } of [
  { step: "read", done: ["read"], stored: ["later"], again: ["read", "remove a/later", "write", "sweep"] },
  { step: "write", done: ["read", "remove a/later", "write"], stored: ["later"], again: ["read", "remove a/later", "write", "sweep"] },
  { step: "sweep", done: ["read", "remove a/later", "write", "sweep"], stored: [], again: ["read", "sweep"] },
]) test(`a failed ${step} leaves the same sweep due`, async () => {
  const f = sweeping(stateWith(operation("later", "succeeded", 1000 + HOUR_MS)));
  assert.equal(await f.sweep(), null);
  assert.deepEqual(f.steps(), ["elapsed", "wall", "read", "sweep"]);
  f.clocks.wall += HOUR_MS;
  f.clocks.elapsed += HOUR_MS;
  const failure = new Error("disk failed");
  f.during.set(step, failing(failure));
  assertSame(await f.sweep(), { error: failure });
  assert.deepEqual(f.steps(), ["elapsed", "wall", ...done]);
  assert.deepEqual(f.stored(), stored);
  f.during.clear();
  assert.equal(await f.sweep(), null);
  assert.deepEqual(f.steps(), ["elapsed", "wall", ...again]);
  assert.equal(await f.sweep(), null);
  assert.deepEqual(f.steps(), ["elapsed"]);
});

test("a sweep decides on the clocks as it began, and its hour counts from there", async () => {
  const f = sweeping(stateWith(operation("recent", "succeeded", 1001)));
  f.during.set("read", () => { f.clocks.wall += DAY_MS; }).set("sweep", () => { f.clocks.elapsed += HOUR_MS / 2; });
  assert.equal(await f.sweep(), null);
  assert.deepEqual(f.steps(), ["elapsed", "wall", "read", "sweep"]);
  assert.deepEqual(f.sweeps, [{ retained: ["recent"], cutoff: 1000 }]);
  f.during.clear();
  f.clocks.elapsed = HOUR_MS - 1;
  assert.equal(await f.sweep(), null);
  assert.deepEqual(f.steps(), ["elapsed"]);
  f.clocks.elapsed = HOUR_MS;
  assert.equal(await f.sweep(), null);
  assert.deepEqual(f.steps(), ["elapsed", "wall", "read", "remove a/recent", "write", "sweep"]);
});

test("without receipts a sweep reads nothing, not even a clock", async () => {
  const f = sweeping(stateWith(operation("old")), { receipts: false });
  assert.equal(await f.sweep(), null);
  assert.deepEqual(f.steps(), []);
  assert.deepEqual(f.stored(), ["old"]);
});

test("a failed history save still delivers the removal failures the pass already met, under the cleanup", async (t) => {
  const scope = cleanupScope(t);
  let state = stateWith(operation("blocked"), operation("clean"));
  const denied = new Error("permission denied"), full = new Error("disk full");
  const reporter = testReporter(scope);
  const scheduler = schedulerWithCaller({
    store: { read: async () => structuredClone(state), write: async next => {
      if (next.operations.length < state.operations.length) throw full;
      state = structuredClone(next);
    } },
    gateway: { list: () => pending(host("list"), Promise.resolve()), refresh: () => pending(host("agent"), Promise.resolve(null)), compact: async () => ({ status: "completed", reason: "completed", detail: "" }),
      automatic: async () => ({ status: "completed", reason: "completed", detail: "" }) },
    receipts: { remove: async (_agent, id) => { if (id === "blocked") throw denied; }, sweep: async () => {} },
    settings: async () => ({ ...DEFAULT_SETTINGS, enabled: false }), now: () => now, timers: fakeTimers(), reporter,
  });
  scope.defer(() => scheduler.stop());
  await scheduler.ready;
  reporter.assertReports([{ subject: "cleanup", error: denied }, { subject: "cleanup", error: full }]);
  assert.deepEqual(state.operations.map(op => op.id), ["blocked", "clean"], "nothing was removed from the state");
});

async function fixture(scope: CleanupScope) {
  const home = await scope.folder("compact-retention-");
  // What the scheduler reports; a test fails on a report it never read.
  const reporter = testReporter(scope);
  // The scheduler's clock and timers, which move only when a test moves them;
  // the wall clock starts at `now`. Background work is awaited by the state it
  // commits or the call it makes, not by elapsed time, and the state file is
  // read and written through the clock's files.
  const clock = testClock(now);
  // The state file's writes, closed and drained as the plugin's stop does: a
  // write already started when the test ends (this setup's, or one a
  // scheduler started before it stopped) still lands before the folder goes,
  // so it cannot recreate it, and a failure it meets once closed is reported.
  // Registered before any scheduler, so it runs after each has stopped.
  const { files, writes } = diskOf(clock.files);
  scope.defer(() => {
    writes.close(error => reporter.report("shutdown", error));
    return writes.drain();
  });
  const disk = createStore(join(home, "state.json"), { files, writes });
  const old = operation("old");
  const state = stateWith(old);
  state.jobs.push({ agentId: "a", revision: old.revision, endedAt: 500, status: "completed", detail: "old outcome",
    attemptedAt: 500, operationId: old.id, sessionId: "native-a", activityKey: "generation:1" });
  await disk.write(state);
  let failCommit = false, failRemoval = false, sends = 0, sweeps = 0;
  const commitFailure = new Error("disk full"), removalFailure = new Error("receipt busy");
  const removed: string[] = [];
  const agent: Observation = { agentId: "a", title: null, workspace: "/work", provider: "claude", revision: old.revision,
    tokens: 500_000, idle: true, eligible: true, sessionId: "native-a", activityKey: "generation:1" };
  const gateway: TestGateway = { list: observe => { observe(agent.agentId, () => pending(local("observer"), Promise.resolve(agent))); return pending(host("list"), Promise.resolve()); },
    refresh: () => pending(host("agent"), Promise.resolve(agent)),
    compact: async () => { sends++; return { status: "completed", reason: "completed", detail: "completed" }; },
    automatic: async () => { sends++; return { status: "completed", reason: "completed", detail: "completed" }; } };
  // Receipt sweeps as the scheduler makes them, with when each started.
  const calls: Call[] = [];
  const record = recorder(clock, calls);
  let stored = state;
  const store = { read: disk.read, write: async (next: State) => {
    if (failCommit && !next.operations.some(op => op.id === "old")) throw commitFailure;
    await disk.write(next);
    stored = structuredClone(next);
    clock.changed();
  } };
  const committed = (done: (state: State) => boolean) => clock.until(() => done(stored));
  const receipts: OperationReceipts = {
    remove: async (_agent, id) => {
      assert((await disk.read()).operations.some(op => op.id === id), "receipt must be removed before its record");
      if (failRemoval) throw removalFailure;
      removed.push(id);
    },
    sweep: record("sweep", async retained => {
      assert.deepEqual(retained, (await disk.read()).operations, "orphan protection uses committed state");
      sweeps++;
    }),
  };
  return { agent, disk, removed, reporter, get errors() { return reporter.errors; }, committed,
    commitFailure, removalFailure,
    // Each scheduler's clock moves only when a test moves it; it stops when
    // the test ends, before the folder its store writes to is removed.
    clock,
    // When each receipt sweep started, on the clock's elapsed time.
    get sweptAt() { return record.startsOf("sweep"); },
    make() {
      // Registered first, so a test body still running after its test ended
      // cannot start a scheduler the scope would not stop.
      let scheduler: ReturnType<typeof schedulerWithCaller> | undefined;
      scope.defer(() => scheduler?.stop());
      scheduler = schedulerWithCaller({ store, gateway, receipts, now: clock.now, timers: clock.timers,
        settings: async () => ({ ...DEFAULT_SETTINGS, enabled: false }), reporter });
      return scheduler;
    },
    get sends() { return sends; }, get sweeps() { return sweeps; },
    failCommit(value: boolean) { failCommit = value; }, failRemoval(value: boolean) { failRemoval = value; },
  };
}

test("cleanup survives a state commit failure and restart after receipt deletion", async (t) => {
  const f = await fixture(cleanupScope(t));
  f.failCommit(true);
  const first = f.make(); await first.ready;
  assert.deepEqual(f.removed, ["old"]);
  assert.equal((await first.operation("old"))?.state, "succeeded");
  assert.equal(f.sweeps, 0);
  first.stop(); f.failCommit(false);
  const second = f.make(); await second.ready;
  assert.equal(await second.operation("old"), null);
  assert.deepEqual(f.removed, ["old", "old"]);
  assert.equal(f.sweeps, 1);
  f.reporter.assertReports([{ subject: "cleanup", error: f.commitFailure }]);
  second.stop();
});

test("offline ticks retry removal failures; successful sweeps run hourly in elapsed time, whatever the wall clock does", async (t) => {
  const f = await fixture(cleanupScope(t));
  f.failRemoval(true);
  const s = f.make(); await s.ready;
  assert(await s.operation("old"));
  f.reporter.assertReports([{ subject: "cleanup", error: f.removalFailure }], "the failed removal is reported");
  f.failRemoval(false); await s.tick(false);
  assert.equal(await s.operation("old"), null);
  assert.deepEqual(f.sweptAt, [0, 0], "the startup pass sweeps though its removal failed, and the retry, still due, again");
  // Each pass checks at the clock the test moved to whether an hour of elapsed
  // time has passed since the last sweep: not a millisecond before, and at it.
  const passAt = async (at: number) => { await f.clock.to(at); await s.tick(false); };
  await passAt(3_599_999);
  assert.deepEqual(f.sweptAt, [0, 0], "no sweep a millisecond before the hour");
  await passAt(3_600_000);
  assert.deepEqual(f.sweptAt, [0, 0, 3_600_000], "a sweep at the hour");
  // A clock correction steps the wall clock back two hours: the sweep's pace is
  // elapsed time, so it brings no sweep early and delays none.
  f.clock.stepWall(-7_200_000);
  await passAt(7_199_999);
  assert.deepEqual(f.sweptAt, [0, 0, 3_600_000], "a wall clock stepping back brings no sweep before an elapsed hour");
  await passAt(7_200_000);
  assert.deepEqual(f.sweptAt, [0, 0, 3_600_000, 7_200_000], "and delays none");
  // A sleep steps the wall clock forward two hours: no sweep before the hour either.
  f.clock.stepWall(7_200_000);
  await passAt(10_799_999);
  assert.deepEqual(f.sweptAt, [0, 0, 3_600_000, 7_200_000], "a wall clock stepping forward brings no sweep early");
  await passAt(10_800_000);
  assert.deepEqual(f.sweptAt, [0, 0, 3_600_000, 7_200_000, 10_800_000]);
  s.stop();
});

test("cleanup preserves same-activity protection across restart and allows a new native generation", async (t) => {
  const f = await fixture(cleanupScope(t));
  let s = f.make();
  await s.ready;
  assert.equal(await s.operation("old"), null);
  assert.deepEqual((await f.disk.read()).disabled, ["a"]);
  // Paseo can advance the host timestamp for /compact itself.
  f.agent.revision = new Date(2000).toISOString();
  const result = await s.compactNow("a", f.agent.revision, "new-id");
  assert.equal(result.code, "existing"); assert.equal(result.operationId, null);
  await s.observedTurn(f.agent); await s.tick(); assert.equal(f.sends, 0);
  s.stop(); s = f.make(); await s.ready;
  assert.equal((await s.compactNow("a", f.agent.revision, "another-id")).code, "existing");
  f.agent.activityKey = "new-generation:1";
  assert.equal((await s.compactNow("a", f.agent.revision, "fresh-id")).code, "accepted");
  await f.committed(state => state.operations.some(op => op.id === "fresh-id" && op.state === "succeeded"));
  assert.equal((await s.operation("fresh-id"))?.state, "succeeded");
  assert.equal(f.sends, 1);
});
