import assert from "node:assert/strict";
import { test } from "node:test";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { bindAgentStatus } from "../client/agent-status.ts";
import { installDiscovery } from "../client/discovery.ts";
import { DIRECTORY_REFRESH_MS, createSessionSignals } from "../client/cadence.ts";
import { sessionKey } from "../client/session-state.ts";
import { agent, agentDirectory } from "./support/agent-directory.mjs";
import { changes } from "./support/changes.ts";
import { held } from "./support/gate.ts";
import { assertSame } from "./support/same.ts";
import { cleanupScope } from "./support/scope.ts";
import { fakeTimers } from "./support/timers.ts";
import { waitAll } from "../server/group.ts";

async function discovery(scope) {
  const daemon = agentDirectory(scope);
  await daemon.connect();
  const signal = changes();
  const timers = fakeTimers();
  const cadence = createSessionSignals(timers);
  const pills = new Map();
  const reports = [];
  const registrationChanges = [];
  const disconnects = [];
  const reconnects = [];
  const surfaceListeners = new Set();
  let brokenAgent;
  const unsubscribeReconnect = cadence.onHostReconnected(() => {
    reconnects.push("reconnected");
    signal.changed();
  });
  scope.defer(unsubscribeReconnect);
  const report = (subject, error) => { reports.push({ subject, error }); signal.changed(); };
  const installation = installDiscovery({
    paseo: daemon.paseo,
    register: ({ id }, workspaceId) => {
      if (brokenAgent?.id === id) throw brokenAgent.error;
      pills.set(id, workspaceId);
      registrationChanges.push([id, workspaceId]);
      signal.changed();
      return { remove() {
        pills.delete(id);
        registrationChanges.push([id, null]);
        signal.changed();
      } };
    },
    surface: { active: true, onChange: listener => {
      surfaceListeners.add(listener);
      return () => surfaceListeners.delete(listener);
    } },
    signals: { ...cadence, hostFailed() {
      cadence.hostFailed();
      disconnects.push("failed");
      signal.changed();
    } },
    timers,
    report,
  });
  scope.defer(() => {
    daemon.finishReleases();
    return installation.stop();
  });
  const surface = active => { for (const listener of surfaceListeners) listener(active); };
  return {
    ...daemon, ...installation, pills, registrationChanges, reports, disconnects, reconnects, timers, signal, report,
    breakRegistration(id, error) { brokenAgent = { id, error }; },
    repairRegistration() { brokenAgent = undefined; },
    surface,
    get surfaceObservers() { return surfaceListeners.size; },
    focus() { surface(false); surface(true); },
    recoverStatus() {
      const status = cadence.sessionFailures("host:recovering");
      status.record("failure");
      status.record("success");
    },
  };
}

async function open(fixture, agents = []) {
  const request = await fixture.list(0);
  assert.deepEqual(request.subscribe, {}, "discovery must request delivery from the host");
  assert.deepEqual(request.filter, { includeBackground: true });
  fixture.page(request, agents, { subscriptionId: "live" });
}

function mountStatus(scope, fixture, agentId, { firstRead } = {}) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  scope.defer(() => queryClient.clear());
  const queryKey = sessionKey("host", agentId);
  const signal = changes();
  const reads = [];
  const observer = new QueryObserver(queryClient, { queryKey, async queryFn() {
    reads.push(agentId);
    signal.changed();
    return reads.length === 1 && firstRead ? await firstRead.promise : agentId;
  } });
  scope.defer(observer.subscribe(() => signal.changed()));
  const unmount = bindAgentStatus(fixture.subscribe, queryClient, { hostId: "host", agentId }, fixture.report);
  scope.defer(unmount);
  return { queryClient, reads, unmount, until: signal.until, get result() { return observer.getCurrentResult(); } };
}

test("a plain list and local listener do not receive agent updates without a stream", async t => {
  const scope = cleanupScope(t);
  const daemon = agentDirectory(scope);
  await daemon.connect();
  const updates = [];
  scope.defer(daemon.paseo.agents.subscribe(update => updates.push(update)));
  const read = daemon.paseo.agents.list({ filter: { includeBackground: true } });
  const request = await daemon.list(0);
  assert.equal(request.subscribe, undefined);
  daemon.page(request, [agent("a")]);
  assert.equal((await read).entries[0]?.agent.id, "a");
  daemon.upsert("unowned", agent("b"));
  assert.deepEqual(updates, []);
});

test("one stream adds, moves and removes pills and mounted status reads only its conversation", async t => {
  const scope = cleanupScope(t);
  const fixture = await discovery(scope);
  await open(fixture, [agent("a")]);
  await fixture.signal.until(() => fixture.pills.has("a"));
  const status = mountStatus(scope, fixture, "a");
  await status.until(() => status.result.isSuccess);

  fixture.upsert("live", agent("b"));
  await fixture.signal.until(() => fixture.pills.get("b") === "w");
  fixture.upsert("live", agent("a", { workspaceId: "new-workspace" }));
  await status.until(() => status.reads.length === 2 && !status.result.isFetching);
  assert.equal(fixture.pills.get("a"), "new-workspace");
  assert.deepEqual(status.reads, ["a", "a"]);

  status.unmount();
  fixture.upsert("live", agent("a", { archivedAt: "2026-01-01" }));
  fixture.remove("live", "b");
  await fixture.signal.until(() => fixture.pills.size === 0);
  assert.deepEqual(status.reads, ["a", "a"]);
  assert.equal(fixture.requests.length, 1);
  assert.deepEqual(fixture.reports, []);
});

test("initial and restored snapshots are page one and only a complete read removes absent pills", async t => {
  const fixture = await discovery(cleanupScope(t));
  const request = await fixture.list(0);
  assert.deepEqual(request.subscribe, {});
  fixture.page(request, [agent("a")], { subscriptionId: "live", nextCursor: "second" });
  const continuation = await fixture.list(1);
  assert.deepEqual(continuation.filter, request.filter);
  assert.equal(continuation.page.cursor, "second");
  assert.equal(continuation.subscribe, undefined);
  fixture.page(continuation, [agent("b")]);
  await fixture.signal.until(() => fixture.pills.size === 2);

  fixture.disconnect();
  await fixture.connect();
  const restored = await fixture.list(2);
  assert.deepEqual(restored.subscribe, {});
  fixture.page(restored, [agent("b")], { subscriptionId: "restored", nextCursor: "second" });
  const failed = await fixture.list(3);
  assert.deepEqual(failed.filter, request.filter);
  assert.equal(failed.subscribe, undefined);
  assert.equal(failed.page.cursor, "second");
  fixture.failList(failed);
  await fixture.signal.until(() => fixture.disconnects.length === 1);
  assert.deepEqual([...fixture.pills.keys()], ["a", "b"]);

  fixture.focus();
  const refresh = await fixture.list(4);
  assert.equal(refresh.subscribe, undefined);
  fixture.page(refresh, [agent("b"), agent("c")]);
  await fixture.signal.until(() => fixture.pills.has("c"));
  assert.deepEqual([...fixture.pills.keys()], ["b", "c"]);
  assert.equal(fixture.releases.length, 0, "the SDK restored the existing handle");
});

test("directory updates delivered during a held page survive its stale entries", async t => {
  const fixture = await discovery(cleanupScope(t));
  await open(fixture, [agent("moved"), agent("removed")]);
  await fixture.signal.until(() => fixture.pills.size === 2);
  fixture.focus();
  fixture.page(await fixture.list(1), [], { nextCursor: "held" });
  const continuation = await fixture.list(2);

  fixture.upsert("live", agent("moved", { workspaceId: "new" }));
  fixture.remove("live", "removed");
  fixture.page(continuation, [agent("moved", { workspaceId: "stale" }), agent("removed")]);
  await fixture.signal.until(() => fixture.pills.get("moved") === "new" && !fixture.pills.has("removed"));
  assert.deepEqual(fixture.registrationChanges, [
    ["moved", "w"], ["removed", "w"], ["moved", null], ["moved", "new"], ["removed", null],
  ]);
});

test("a live upsert retries a failed refresh without a status view and announces one recovery", async t => {
  const fixture = await discovery(cleanupScope(t));
  await open(fixture, [agent("a")]);
  await fixture.signal.until(() => fixture.pills.has("a"));
  fixture.focus();
  fixture.failList(await fixture.list(1));
  await fixture.signal.until(() => fixture.disconnects.length === 1);

  fixture.upsert("live", agent("a"));
  const retry = await fixture.list(2);
  assert.equal(retry.subscribe, undefined);
  fixture.upsert("live", agent("a"));
  fixture.page(retry, [agent("a"), agent("retry-result")]);
  await fixture.signal.until(() => fixture.pills.has("retry-result"));
  assert.deepEqual(fixture.reconnects, ["reconnected"]);
});

test("a transient disconnect restores the same handle and its snapshot updates mounted status", async t => {
  const scope = cleanupScope(t);
  const fixture = await discovery(scope);
  await open(fixture, [agent("a"), agent("removed")]);
  await fixture.signal.until(() => fixture.pills.size === 2);
  const status = mountStatus(scope, fixture, "a");
  await status.until(() => status.result.isSuccess);
  fixture.focus();
  await fixture.list(1);
  fixture.disconnect();
  await fixture.signal.until(() => fixture.disconnects.length === 1);
  await fixture.connect();
  fixture.page(await fixture.list(2), [agent("a"), agent("added")], { subscriptionId: "restored" });
  await status.until(() => status.reads.length === 2 && !status.result.isFetching);
  assert.deepEqual([...fixture.pills.keys()], ["a", "added"]);
  assert.deepEqual(fixture.reconnects, ["reconnected"]);
  assert.deepEqual(fixture.reports, []);
  assert.equal(fixture.requests.length, 3);
});

test("a failed open falls back to a plain list and the safety cadence reopens the stream", async t => {
  const fixture = await discovery(cleanupScope(t));
  const request = await fixture.list(0);
  assert.deepEqual(request.subscribe, {});
  // A host can decline an open while its plain directory reads still succeed.
  fixture.failList(request);
  const fallback = await fixture.list(1);
  assert.equal(fallback.subscribe, undefined);
  fixture.page(fallback, [agent("fallback")]);
  await fixture.signal.until(() => fixture.pills.has("fallback"));
  assert.equal(fixture.reports.length, 1);
  await fixture.timers.tick(DIRECTORY_REFRESH_MS);
  const retry = await fixture.list(2);
  assert.deepEqual(retry.subscribe, {});
  fixture.page(retry, [agent("reopened")], { subscriptionId: "replacement" });
  await fixture.signal.until(() => fixture.pills.has("reopened"));
  assert(!fixture.pills.has("fallback"));
});

test("a terminal restore error retires the stream and the next visible refresh reopens it", async t => {
  const fixture = await discovery(cleanupScope(t));
  await open(fixture, [agent("a")]);
  await fixture.signal.until(() => fixture.pills.has("a"));
  fixture.disconnect();
  await fixture.connect();
  fixture.failList(await fixture.list(1));
  await fixture.signal.until(() => fixture.reports.length === 1);
  const fallback = await fixture.list(2);
  fixture.page(fallback, [agent("fallback")]);
  await fixture.signal.until(() => fixture.pills.has("fallback"));
  fixture.focus();
  const retry = await fixture.list(3);
  assert.deepEqual(retry.subscribe, {});
  fixture.page(retry, [agent("new")], { subscriptionId: "replacement" });

  fixture.upsert("live", agent("retired"));
  fixture.upsert("replacement", agent("current"));
  await fixture.signal.until(() => fixture.pills.has("current"));
  assert.deepEqual([...fixture.pills.keys()], ["new", "current"]);
});

test("stopping before open completes aborts it and the SDK releases a late accepted stream", async t => {
  const fixture = await discovery(cleanupScope(t));
  const request = await fixture.list(0);
  assert.deepEqual(request.subscribe, {});
  await fixture.stop();
  assert.equal(fixture.timers.pending, 0);
  assert.equal(fixture.surfaceObservers, 0);
  fixture.page(request, [agent("late")], { subscriptionId: "late" });
  assert.equal((await fixture.release(0)).subscriptionId, "late");
  await fixture.paseo.dispose();
  fixture.upsert("late", agent("late-update"));
  assert.deepEqual(fixture.registrationChanges, []);
  assert.deepEqual(fixture.reports, []);
});

for (const concurrentDispose of [false, true]) {
  test(`stop awaits stream release ${concurrentDispose ? "alongside host disposal" : "with a live handle"}`, async t => {
    const fixture = await discovery(cleanupScope(t));
    await open(fixture, [agent("a")]);
    await fixture.signal.until(() => fixture.pills.has("a"));
    fixture.holdReleases();
    let stopped = false;
    const disposed = concurrentDispose ? fixture.paseo.dispose() : Promise.resolve();
    const stopping = fixture.stop().then(() => { stopped = true; });
    assert.equal((await fixture.release(0)).subscriptionId, "live");
    assert.equal(stopped, false);
    assert.equal(fixture.timers.pending, 0);
    assert.equal(fixture.surfaceObservers, 0);
    fixture.upsert("live", agent("late"));
    fixture.finishReleases();
    await waitAll([stopping, disposed]);
    assert.deepEqual(fixture.registrationChanges, [["a", "w"], ["a", null]]);
    assert.equal(fixture.releases.length, 1);
    assert.deepEqual(fixture.reports, []);
  });
}

test("stream reconciliation defects reach the client reporter and a later safety refresh still runs", async t => {
  const fixture = await discovery(cleanupScope(t));
  const snapshotDefect = new TypeError("snapshot registration failed");
  fixture.breakRegistration("snapshot", snapshotDefect);
  await open(fixture, [agent("snapshot")]);
  await fixture.signal.until(() => fixture.reports.length === 1);
  const updateDefect = new TypeError("update registration failed");
  fixture.breakRegistration("update", updateDefect);
  fixture.upsert("live", agent("update"));
  await fixture.signal.until(() => fixture.reports.length === 2);
  assertSame(fixture.reports, [
    { subject: "discovery", error: snapshotDefect },
    { subject: "discovery", error: updateDefect },
  ]);
  assert.deepEqual(fixture.sdkErrors, []);
  fixture.repairRegistration();
  await fixture.timers.tick(DIRECTORY_REFRESH_MS);
  fixture.page(await fixture.list(1), [agent("snapshot"), agent("update")]);
  await fixture.signal.until(() => fixture.pills.size === 2);
});

test("an agent update during the first status read causes another read after it settles", async t => {
  const scope = cleanupScope(t);
  const fixture = await discovery(scope);
  await open(fixture, [agent("a")]);
  await fixture.signal.until(() => fixture.pills.has("a"));
  const firstRead = held(scope);
  const status = mountStatus(scope, fixture, "a", { firstRead });
  await status.until(() => status.reads.length === 1);
  fixture.upsert("live", agent("a", { workspaceId: "new" }));
  await fixture.signal.until(() => fixture.pills.get("a") === "new");
  firstRead.resolve("old");
  await status.until(() => status.result.data === "a");
  assert.deepEqual(status.reads, ["a", "a"]);
});

test("stopping cancels a deferred status invalidation before the old RPC settles", async t => {
  const scope = cleanupScope(t);
  const fixture = await discovery(scope);
  await open(fixture, [agent("a")]);
  await fixture.signal.until(() => fixture.pills.has("a"));
  const firstRead = held(scope);
  const status = mountStatus(scope, fixture, "a", { firstRead });
  await status.until(() => status.reads.length === 1);
  fixture.upsert("live", agent("a", { workspaceId: "new" }));
  await fixture.signal.until(() => fixture.pills.get("a") === "new");
  await fixture.stop();
  firstRead.resolve("old");
  await status.until(() => status.result.isSuccess);
  assert.deepEqual(status.reads, ["a"]);
});

test("refresh triggers heard during a read share one further read while visible", async t => {
  const fixture = await discovery(cleanupScope(t));
  await open(fixture, [agent("a")]);
  await fixture.signal.until(() => fixture.pills.has("a"));
  fixture.focus();
  const held = await fixture.list(1);
  fixture.focus();
  fixture.focus();
  fixture.page(held, [agent("a")]);

  const next = await fixture.list(2);
  fixture.upsert("live", agent("after"));
  fixture.page(next, [agent("a")]);
  await fixture.signal.until(() => fixture.pills.has("after"));
  assert.equal(fixture.requests.length, 3);
});

test("the safety refresh due during a held read runs after it", async t => {
  const fixture = await discovery(cleanupScope(t));
  await open(fixture, [agent("a")]);
  await fixture.signal.until(() => fixture.pills.has("a"));
  fixture.focus();
  const held = await fixture.list(1);
  await fixture.timers.tick(DIRECTORY_REFRESH_MS);
  fixture.page(held, [agent("a")]);

  const refresh = await fixture.list(2);
  assert.equal(refresh.subscribe, undefined);
  fixture.page(refresh, [agent("after")]);
  await fixture.signal.until(() => fixture.pills.has("after"));
});

test("a queued refresh waits for the next visible event if the app hides before it starts", async t => {
  const fixture = await discovery(cleanupScope(t));
  await open(fixture, [agent("a")]);
  await fixture.signal.until(() => fixture.pills.has("a"));
  fixture.focus();
  const held = await fixture.list(1);
  fixture.focus();
  fixture.surface(false);
  fixture.upsert("live", agent("after"));
  fixture.page(held, [agent("a")]);
  await fixture.signal.until(() => fixture.pills.has("after"));
  assert.equal(fixture.requests.length, 2);
  fixture.surface(true);
  fixture.page(await fixture.list(2), [agent("visible")]);
  await fixture.signal.until(() => fixture.pills.has("visible"));
  assert.deepEqual([...fixture.pills.keys()], ["visible"]);
});

test("a recovered status read refreshes discovery and announces recovery", async t => {
  const fixture = await discovery(cleanupScope(t));
  await open(fixture, [agent("a")]);
  await fixture.signal.until(() => fixture.pills.has("a"));
  fixture.recoverStatus();
  await fixture.timers.tick(0);
  fixture.page(await fixture.list(1), [agent("after")]);
  await fixture.signal.until(() => fixture.pills.has("after"));
  assert.deepEqual(fixture.reconnects, ["reconnected"]);
});

test("a plain read completing after stop cannot register a pill", async t => {
  const fixture = await discovery(cleanupScope(t));
  await open(fixture, [agent("a")]);
  await fixture.signal.until(() => fixture.pills.has("a"));
  fixture.focus();
  const held = await fixture.list(1);
  const stopping = fixture.stop();
  await fixture.release(0);
  fixture.page(held, [agent("late")]);
  await stopping;
  assert.deepEqual(fixture.registrationChanges, [["a", "w"], ["a", null]]);
  assert.deepEqual(fixture.reports, []);
});

test("an incomplete directory page that omits its continuation cannot remove an absent pill", async t => {
  const fixture = await discovery(cleanupScope(t));
  await open(fixture, [agent("a")]);
  await fixture.signal.until(() => fixture.pills.has("a"));
  fixture.focus();
  const request = await fixture.list(1);
  fixture.page(request, [], { hasMore: true });
  await fixture.signal.until(() => fixture.reports.length === 1);
  assert.deepEqual([...fixture.pills.keys()], ["a"]);
});

test("two mounted views of one status query share the read for a single stream update", async t => {
  const scope = cleanupScope(t);
  const fixture = await discovery(scope);
  await open(fixture, [agent("a")]);
  await fixture.signal.until(() => fixture.pills.has("a"));
  const status = mountStatus(scope, fixture, "a");
  scope.defer(bindAgentStatus(fixture.subscribe, status.queryClient, { hostId: "host", agentId: "a" }, fixture.report));
  await status.until(() => status.result.isSuccess);

  fixture.upsert("live", agent("a"));
  await status.until(() => status.reads.length >= 2 && !status.result.isFetching);
  fixture.upsert("live", agent("b"));
  await fixture.signal.until(() => fixture.pills.has("b"));
  assert.deepEqual(status.reads, ["a", "a"]);
});
