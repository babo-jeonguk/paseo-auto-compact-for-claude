import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { PluginHookEvents } from "@getpaseo/plugin/server";
import { cleanupScope, type CleanupScope } from "../support/scope";
import { emptyQueue, hostAgent, paseoHome, paseoHost, pluginHost, startEntry } from "../support/plugin-host";
import { testClock } from "../support/test-clock";
import { testReporter } from "../support/report";
import { changes } from "../support/changes";
import { present } from "../support/present";
import { DEFAULT_SETTINGS } from "../../shared/settings";
import { operationRpc, sessionRpc, stateChangedSubscription } from "../../shared/rpc";
import { TICK_INTERVAL_MS } from "../../server/reservation/scheduler";
import type { Timers } from "../../server/runtime/deadline";

// A reservation for conversation "a", saved before the plugin starts and due
// long after these tests end, so neither a tick nor an observation of "a"
// changes it: every ten-second pass reads "a" again while it holds it.
async function seedReservation(home: string, endedAt: number) {
  const data = join(home, "plugin-data", "auto-compact-for-claude");
  await mkdir(data, { recursive: true });
  await writeFile(join(data, "state.json"), JSON.stringify({ version: 1, disabled: [], operations: [], jobs: [{
    agentId: "a", revision: new Date(endedAt).toISOString(), endedAt, status: "scheduled", detail: "Scheduled",
    activityKey: "launch-a:gen-1:1", sessionId: "native-a" }] }));
}

// The plugin started on the shared test clock with fake timers whose interval
// calls are recorded, a ready host and a reservation for "a". The host records
// each listing and each read of a conversation, and every record wakes `signal`.
async function entryFixture(scope: CleanupScope, prefix: string) {
  const home = await paseoHome(scope, prefix);
  const clock = testClock();
  await seedReservation(home, clock.now());
  const signal = changes();
  const intervals: { ms: number; handle: unknown }[] = [];
  const cleared: unknown[] = [];
  // The clock's own fake timers, with each interval call recorded.
  const observed = (fake: Timers): Timers => ({
    ...fake,
    setInterval(callback, ms) {
      const handle = fake.setInterval(callback, ms);
      intervals.push({ ms, handle });
      return handle;
    },
    clearInterval(handle) {
      cleared.push(handle);
      fake.clearInterval(handle);
    },
  });
  const host = pluginHost(DEFAULT_SETTINGS, { changed: signal.changed });
  let listings = 0;
  const reads: string[] = [];
  const paseo = paseoHost({
    config: { get: async () => ({ config: { providers: {} } }) },
    agents: {
      list: async () => { listings++; signal.changed(); return { entries: [], pageInfo: { hasMore: false } }; },
      ref: (id) => ({ refresh: async () => { reads.push(id); signal.changed(); return hostAgent(home); }, queue: emptyQueue }),
    },
  });
  // The test stops the plugin itself; the scope stops it only if the test
  // ended before that.
  const stop = startEntry(scope, host.server, { clock, timers: observed, log: testReporter(scope).log });
  // A subscription that fails is a failure of the test.
  const subscriptionFailed = (error: unknown) => { throw error; };
  return { home, clock, signal, intervals, cleared, host, paseo, stop, subscriptionFailed,
    get listings() { return listings; }, reads };
}

test("the entry runs its pass every ten seconds on the timers it is given, and its release clears that pass", async (t) => {
  const scope = cleanupScope(t);
  const f = await entryFixture(scope, "compact-entry-pass-");
  // One interval, of the pass's period, armed on the given timers.
  assert.deepEqual(f.intervals.map(interval => interval.ms), [TICK_INTERVAL_MS]);
  // Startup reads the settings once for its recovery; the pass is measured
  // from there.
  await f.signal.until(() => f.host.settingsReads === 1);
  // A request hands the entry its host, so the pass observes conversations too.
  assert.deepEqual(await f.host.handler(operationRpc)({ operationId: "none" }, { paseo: f.paseo }), { operation: null });
  // A settings change partway through the period runs one tick of its own at
  // once; it arms no timer and does not move the pass.
  await f.clock.to(TICK_INTERVAL_MS / 2);
  f.host.settingsChanged();
  await f.signal.until(() => f.host.settingsReads === 2);
  await f.clock.to(f.clock.timers.now());
  assert.equal(f.listings, 0, "a settings change observes no conversation");
  assert.deepEqual(f.intervals.map(interval => interval.ms), [TICK_INTERVAL_MS], "and arms no interval");
  await f.clock.to(TICK_INTERVAL_MS - 1);
  assert.equal(f.host.settingsReads, 2, "no tick before ten seconds");
  assert.equal(f.listings, 0, "no observation before ten seconds");
  // At ten seconds one tick reads the settings for the reservations it may
  // send, and one observation, the first a full scan, lists the conversations.
  await f.clock.to(TICK_INTERVAL_MS);
  await f.signal.until(() => f.host.settingsReads === 3 && f.listings === 1);
  assert.deepEqual(f.reads, [], "a full scan reads no held conversation on its own");
  await f.clock.to(2 * TICK_INTERVAL_MS - 1);
  assert.equal(f.host.settingsReads, 3, "no second tick before twenty seconds");
  assert.deepEqual(f.reads, [], "no second observation before twenty seconds");
  // At twenty seconds the next tick, and an observation that reads the
  // conversation holding a reservation, since the full scan is a minute apart.
  // That observation reads the conversation's observer files on disk, through
  // the clock's files, so the move ends only once that read has.
  const diskCalls = f.clock.disk.calls.length;
  await f.clock.to(2 * TICK_INTERVAL_MS);
  await f.signal.until(() => f.host.settingsReads === 4 && f.reads.length === 1);
  assert.deepEqual(f.reads, ["a"]);
  assert.ok(f.clock.disk.calls.slice(diskCalls).some(name => name === "lstat" || name === "readFile"),
    "the observation's disk reads went through the clock's files");
  assert.equal(f.listings, 1);
  // Stopping clears the very interval that ran both passes.
  await f.stop();
  assert.deepEqual(f.cleared, [present(f.intervals[0], "the pass's interval").handle]);
});

test("each turn hook starts its own work as it fires", async (t) => {
  const scope = cleanupScope(t);
  const f = await entryFixture(scope, "compact-entry-turns-");
  await f.signal.until(() => f.host.settingsReads === 1);
  const agent = { id: "a", provider: "claude", cwd: f.home, title: null, parentAgentId: null, workspaceId: "w",
    background: false, metadata: {} };
  // The conversation's change signals, as its controls subscribe to them.
  const signals: (string | null)[] = [];
  const subscription = new AbortController();
  scope.defer(() => subscription.abort());
  f.host.handler(stateChangedSubscription)({ agentId: "a" }, { paseo: f.paseo, signal: subscription.signal,
    push: async event => { signals.push(event.agentId); f.signal.changed(); } }).catch(f.subscriptionFailed);
  await f.signal.until(() => signals.length === 1);
  // A turn the plugin did not send cancels the reservation it held, as new
  // activity does, and the save tells the conversation's controls.
  const started: PluginHookEvents["agent.turn.before"] = { agent, turnId: "ordinary-1" };
  await f.host.hook("agent.turn.before")(started, { paseo: f.paseo });
  await f.signal.until(() => signals.includes("a"));
  const { row } = await f.host.handler(sessionRpc)({ agentId: "a" }, { paseo: f.paseo });
  assert.equal(row?.status, "skipped");
  assert.equal(row?.skipCause, "changed");
  // A turn that ended has that conversation read at once, without a pass.
  const before = f.reads.length;
  const ended: PluginHookEvents["agent.turn.after"] = { agent, turnId: "ordinary-1", outcome: { kind: "completed" } };
  await f.host.hook("agent.turn.after")(ended, { paseo: f.paseo });
  await f.signal.until(() => f.reads.length > before);
  assert.equal(f.reads.at(-1), "a");
  assert.equal(f.clock.now(), 1_000_000, "no time passed: the hooks did not wait for a pass");
});
