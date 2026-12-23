import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { HISTORY_RETENTION_MS, pruneOperationHistory, type OperationReceipts } from "./retention";
import { createScheduler } from "./scheduler";
import { createStore } from "./store";
import { host, local, pending } from "./deadline";
import { DEFAULT_SETTINGS } from "../shared/settings";
import type { Gateway, Observation, State, StoredOperation } from "./model";
import { fakeTimers } from "../tests/support/timers";
import { recorder, testClock, type Call } from "../tests/support/test-clock";
import { diskOf } from "../tests/support/recorded-files";
import { assertSame } from "../tests/support/same";
import { testReporter } from "../tests/support/report";
import { cleanupScope, type CleanupScope } from "../tests/support/scope";

const now = HISTORY_RETENTION_MS + 1000;
const operation = (id: string, state: StoredOperation["state"] = "succeeded", updatedAt = 1000): StoredOperation => ({
  id, state, agentId: "a", revision: new Date(1000).toISOString(),
  target: { sessionId: "native-a", activityKey: "generation:1" },
  kind: "manual", createdAt: 500, updatedAt, inputFingerprint: "fingerprint",
  result: { code: "completed", message: "completed boundary" },
});
const stateWith = (...operations: StoredOperation[]): State => ({ version: 1, disabled: ["a"], jobs: [], operations });

test("retention uses terminal age inclusively, never pending age or last-N eviction", async () => {
  const state = stateWith(...["succeeded", "failed", "unknown", "expired"].map(s => operation(s, s as StoredOperation["state"])),
    ...["requested", "dispatching", "observing"].map(s => operation(s, s as StoredOperation["state"], 0)),
    operation("recent", "succeeded", 1001), operation("future", "succeeded", now + 1));
  const removed: string[] = [];
  const receipts: OperationReceipts = { remove: async (_agent, id) => { removed.push(id); }, sweep: async () => {} };
  assert.deepEqual((await pruneOperationHistory(state, now, receipts)).failed, []);
  assert.deepEqual(removed, ["succeeded", "failed", "unknown", "expired"]);
  assert.deepEqual(state.operations.map(op => op.id), ["requested", "dispatching", "observing", "recent", "future"]);
  const bulk = stateWith(...Array.from({ length: 105 }, (_, i) => operation(`old-${i}`)), operation("young", "succeeded", now));
  assert.equal((await pruneOperationHistory(bulk, now, receipts)).backlog, true);
  assert.equal(bulk.operations.length, 6);
  await pruneOperationHistory(bulk, now, receipts);
  assert.deepEqual(bulk.operations.map(op => op.id), ["young"]);
});

test("receipt deletion failure preserves the operation while other expired records progress, and comes back in the result", async () => {
  const state = stateWith(operation("blocked"), operation("clean"));
  const denied = new Error("permission denied");
  const receipts: OperationReceipts = { remove: async (_agent, id) => { if (id === "blocked") throw denied; }, sweep: async () => {} };
  const result = await pruneOperationHistory(state, now, receipts);
  assert.deepEqual(state.operations.map(op => op.id), ["blocked"]);
  assert.equal(result.backlog, true);
  assertSame(result.failed, [denied], "the cleanup's owner reports it; the pass itself reports nothing");
});

test("a failed history save still delivers the removal failures the pass already met, under the cleanup", async (t) => {
  const scope = cleanupScope(t);
  let state = stateWith(operation("blocked"), operation("clean"));
  const denied = new Error("permission denied"), full = new Error("disk full");
  const reporter = testReporter(scope);
  const scheduler = createScheduler({
    store: { read: async () => structuredClone(state), write: async next => {
      if (next.operations.length < state.operations.length) throw full;
      state = structuredClone(next);
    } },
    gateway: { list: async () => {}, refresh: () => pending(host("agent"), Promise.resolve(null)), compact: async () => ({ status: "completed", reason: "completed", detail: "" }),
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
  const gateway: Gateway = { list: async (observe) => { observe(agent.agentId, pending(local("observer"), Promise.resolve(agent))); },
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
      let scheduler: ReturnType<typeof createScheduler> | undefined;
      scope.defer(() => scheduler?.stop());
      scheduler = createScheduler({ store, gateway, receipts, now: clock.now, timers: clock.timers,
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
