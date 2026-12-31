import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { bindAgentStatus } from "./agent-status.ts";
import { installDiscovery } from "./discovery.ts";
import { DIRECTORY_REFRESH_MS, createSessionSignals } from "../common/cadence.ts";
import { sessionKey } from "./query-keys.ts";
import { agent, agentDirectory } from "../../tests/support/agent-directory.mjs";
import { changes } from "../../tests/support/changes.ts";
import { drainer } from "../../tests/support/drained.ts";
import { gate, held } from "../../tests/support/gate.ts";
import { assertSame } from "../../tests/support/same.ts";
import { cleanupScope } from "../../tests/support/scope.ts";
import { fakeTimers } from "../../tests/support/timers.ts";
import { waitAll } from "../../server/runtime/group.ts";
import { accessDenied } from "../../shared/host.ts";

async function discovery(scope, options) {
  const daemon = agentDirectory(scope, options);
  if (options?.configRefused) daemon.refuseConfig();
  await daemon.connect();
  const signal = changes();
  const timers = fakeTimers();
  const cadence = createSessionSignals(timers);
  const pills = new Map();
  const modes = new Map();
  const reports = [];
  const registrationChanges = [];
  const disconnects = [];
  const reconnects = [];
  const surfaceListeners = new Set();
  let brokenAgent;
  let brokenRemoval;
  const unsubscribeReconnect = cadence.onHostReconnected(() => {
    reconnects.push("reconnected");
    signal.changed();
  });
  scope.defer(unsubscribeReconnect);
  const report = (subject, error) => { reports.push({ subject, error }); signal.changed(); };
  const installation = installDiscovery({
    paseo: daemon.paseo,
    register: ({ id }, workspaceId, mode) => {
      if (brokenAgent?.id === id) throw brokenAgent.error;
      pills.set(id, workspaceId);
      modes.set(id, mode);
      registrationChanges.push([id, workspaceId]);
      signal.changed();
      return { remove() {
        if (brokenRemoval?.id === id) throw brokenRemoval.error;
        pills.delete(id);
        modes.delete(id);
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
    ...daemon, ...installation, pills, modes, registrationChanges, reports, disconnects, reconnects, timers, signal, report,
    breakRegistration(id, error) { brokenAgent = { id, error }; },
    repairRegistration() { brokenAgent = undefined; },
    breakRemoval(id, error) { brokenRemoval = { id, error }; },
    repairRemoval() { brokenRemoval = undefined; },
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
  function mount() {
    let deliveries = 0;
    const subscribe = (id, listener) => fixture.subscribe(id, lifetimes => {
      listener(lifetimes);
      deliveries += 1;
    });
    const unmount = bindAgentStatus(subscribe, queryClient, { hostId: "host", agentId }, fixture.report);
    scope.defer(unmount);
    return { unmount, get deliveries() { return deliveries; } };
  }
  return { mount, reads, view: mount(), until: signal.until,
    get result() { return observer.getCurrentResult(); },
  };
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

test("a closed Claude conversation keeps its result pill across reopening and loses it on archive", async t => {
  const scope = cleanupScope(t);
  const fixture = await discovery(scope);
  await open(fixture, [agent("a", { status: "closed" }), agent("b")]);
  await fixture.signal.until(() => fixture.pills.has("b"));
  assert.equal(fixture.pills.get("a"), "w");
  assert.equal(fixture.modes.get("a"), "closed");
  const status = mountStatus(scope, fixture, "a");
  await status.until(() => status.result.isSuccess);
  for (const [index, next] of ["idle", "closed"].entries()) {
    fixture.upsert("live", agent("a", { status: next }));
    await status.until(() => status.reads.length === index + 2 && !status.result.isFetching);
    assert.equal(fixture.pills.get("a"), "w");
    assert.equal(fixture.modes.get("a"), next === "idle" ? "live" : "closed");
  }
  fixture.upsert("live", agent("a", { status: "closed", archivedAt: "2026-01-01" }));
  await fixture.signal.until(() => !fixture.pills.has("a"));
  assert.deepEqual(fixture.reports, []);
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

  status.view.unmount();
  fixture.upsert("live", agent("a", { archivedAt: "2026-01-01" }));
  fixture.remove("live", "b");
  await fixture.signal.until(() => fixture.pills.size === 0);
  assert.deepEqual(status.reads, ["a", "a"]);
  assert.equal(fixture.requests.length, 1);
  assert.deepEqual(fixture.reports, []);
});

test("initial and restored snapshots are page one and only a complete read removes absent pills", async t => {
  const scope = cleanupScope(t);
  const fixture = await discovery(scope);
  const request = await fixture.list(0);
  assert.deepEqual(request.subscribe, {});
  fixture.page(request, [agent("a")], { subscriptionId: "live", nextCursor: "second" });
  const continuation = await fixture.list(1);
  assert.deepEqual(continuation.filter, request.filter);
  assert.equal(continuation.page.cursor, "second");
  assert.equal(continuation.subscribe, undefined);
  fixture.page(continuation, [agent("b")]);
  await fixture.signal.until(() => fixture.pills.size === 2);
  const status = mountStatus(scope, fixture, "b");
  const absent = mountStatus(scope, fixture, "a");
  await waitAll([status.until(() => status.result.isSuccess), absent.until(() => absent.result.isSuccess)]);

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
  assert.deepEqual(status.reads, ["b", "b"]);
  assert.deepEqual(absent.reads, ["a"]);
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

test("a manager without configuration access sees built-in Claude until the directory refuses access", async t => {
  const fixture = await discovery(cleanupScope(t), { configRefused: true });
  await open(fixture, [agent("profile", { provider: "custom" }), agent("builtin")]);
  await fixture.signal.until(() => fixture.pills.has("builtin"));
  assert.deepEqual([...fixture.pills.keys()], ["builtin"]);
  fixture.focus();
  fixture.failList(await fixture.list(1), "access_denied");
  await fixture.signal.until(() => fixture.pills.size === 0);
});

for (const refused of ["open", "restored stream", "refresh"]) {
  test(`a ${refused} refused for lack of access takes the pills away quietly, and access given later brings them back`, async t => {
    const fixture = await discovery(cleanupScope(t));
    await open(fixture, [agent("a")]);
    await fixture.signal.until(() => fixture.pills.has("a"));
    let next = 1;
    if (refused === "refresh") fixture.focus();
    else {
      fixture.disconnect();
      await fixture.connect();
    }
    if (refused === "open") {
      // The restored stream fails, so the next refresh opens another.
      fixture.failList(await fixture.list(next++));
      fixture.page(await fixture.list(next++), [agent("a"), agent("b")]);
      await fixture.signal.until(() => fixture.pills.has("b"));
      fixture.focus();
    }
    // The client's reporter leaves refusals out (its own test).
    const defects = () => fixture.reports.filter(({ error }) => !accessDenied(error)).length;
    const reported = defects();
    fixture.failList(await fixture.list(next++), "access_denied");
    await fixture.signal.until(() => fixture.pills.size === 0);
    fixture.focus();
    const again = await fixture.list(next);
    // A lost stream is opened again. A plain read here would be a fallback
    // made at once for the refused one.
    assert.deepEqual(again.subscribe, refused === "refresh" ? undefined : {});
    fixture.page(again, [agent("a")], refused === "refresh" ? {} : { subscriptionId: "allowed" });
    await fixture.signal.until(() => fixture.pills.has("a"));
    assert.equal(defects(), reported, "a refusal is no defect");
  });
}

test("a pill whose removal failed when access ended is removed by the next refresh, or by the stop", async t => {
  for (const retry of ["refresh", "stop"]) {
    const fixture = await discovery(cleanupScope(t));
    await open(fixture, [agent("a"), agent("b")]);
    await fixture.signal.until(() => fixture.pills.has("b"));
    const failure = new Error("removal failed");
    fixture.breakRemoval("a", failure);
    fixture.focus();
    fixture.failList(await fixture.list(1), "access_denied");
    await fixture.signal.until(() => !fixture.pills.has("b") && fixture.reports.some(({ error }) => error === failure));
    assert.deepEqual([...fixture.pills.keys()], ["a"]);
    fixture.repairRemoval();
    if (retry === "stop") await fixture.stop();
    else {
      fixture.focus();
      fixture.failList(await fixture.list(2), "access_denied");
    }
    await fixture.signal.until(() => fixture.pills.size === 0);
  }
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
    const drained = drainer();
    const scope = cleanupScope(t);
    const release = gate(scope);
    const fixture = await discovery(scope, { afterStreamRelease: release.pass });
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
    await release.reached;
    await fixture.close();
    await drained();
    assert.equal(stopped, false, "stop remains pending until the acquired handle's release settles");
    release.release();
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
  const drained = drainer();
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
  await fixture.close();
  await drained();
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
  const drained = drainer();
  const fixture = await discovery(cleanupScope(t));
  await open(fixture, [agent("a")]);
  await fixture.signal.until(() => fixture.pills.has("a"));
  fixture.focus();
  const held = await fixture.list(1);
  const stopping = fixture.stop();
  await fixture.release(0);
  fixture.page(held, [agent("late")]);
  await stopping;
  await fixture.close();
  await drained();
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
  assert.equal(fixture.reports[0].error.code, "INCOMPLETE_DIRECTORY_PAGE");
  assert.equal(fixture.reports[0].error.cursor, undefined);
  assert.deepEqual([...fixture.pills.keys()], ["a"]);
});

test("two mounted views of one status query share the read for a single stream update", async t => {
  const scope = cleanupScope(t);
  const fixture = await discovery(scope);
  await open(fixture, [agent("a")]);
  await fixture.signal.until(() => fixture.pills.has("a"));
  const status = mountStatus(scope, fixture, "a");
  status.mount();
  await status.until(() => status.result.isSuccess);

  fixture.upsert("live", agent("a"));
  await status.until(() => status.reads.length >= 2 && !status.result.isFetching);
  fixture.upsert("live", agent("b"));
  await fixture.signal.until(() => fixture.pills.has("b"));
  assert.deepEqual(status.reads, ["a", "a"]);
});

test("a stream waits for visibility if the app hides during the config read", async t => {
  const fixture = await discovery(cleanupScope(t), { holdInitialConfig: true });
  const respond = await fixture.initialConfig();
  fixture.surface(false);
  respond();
  // The transport answers this read after the preflight reply, while still hidden.
  await fixture.paseo.config.get();
  assert.deepEqual(fixture.requests, []);

  fixture.surface(true);
  await open(fixture, [agent("visible")]);
  await fixture.signal.until(() => fixture.pills.has("visible"));
});

test("a delayed open uses provider eligibility from the newer directory refresh", async t => {
  const fixture = await discovery(cleanupScope(t));
  const opening = await fixture.list(0);
  const aliased = agent("aliased", { provider: "custom-claude" });
  fixture.setProviders({ "custom-claude": { extends: "claude" } });
  fixture.focus();
  fixture.page(await fixture.list(1), [aliased]);
  await fixture.signal.until(() => fixture.pills.has(aliased.id));

  fixture.page(opening, [aliased, agent("snapshot")], { subscriptionId: "live" });
  await fixture.signal.until(() => fixture.pills.has("snapshot"));
  assert.deepEqual(fixture.registrationChanges, [[aliased.id, "w"], ["snapshot", "w"]]);
});

test("a successful plain list does not consume a pending stream recovery", async t => {
  const fixture = await discovery(cleanupScope(t));
  await open(fixture, [agent("before")]);
  await fixture.signal.until(() => fixture.pills.has("before"));
  fixture.focus();
  await fixture.list(1);
  fixture.disconnect();
  await fixture.signal.until(() => fixture.disconnects.length === 1);
  await fixture.connect();
  const restore = await fixture.list(2);
  fixture.focus();
  fixture.page(await fixture.list(3), [agent("plain")]);
  await fixture.signal.until(() => fixture.pills.has("plain"));

  fixture.page(restore, [agent("restored")], { subscriptionId: "restored" });
  await fixture.signal.until(() => fixture.pills.has("restored"));
  assert.deepEqual(fixture.reconnects, ["reconnected"]);
});

test("a recovering upsert refreshes every mounted status once", async t => {
  const scope = cleanupScope(t);
  const fixture = await discovery(scope);
  await open(fixture, [agent("a"), agent("b")]);
  await fixture.signal.until(() => fixture.pills.size === 2);
  const a = mountStatus(scope, fixture, "a");
  const b = mountStatus(scope, fixture, "b");
  a.mount();
  await waitAll([a.until(() => a.result.isSuccess), b.until(() => b.result.isSuccess)]);

  fixture.focus();
  fixture.failList(await fixture.list(1));
  await fixture.signal.until(() => fixture.disconnects.length === 1);
  fixture.upsert("live", agent("a"));
  fixture.page(await fixture.list(2), [agent("a"), agent("b"), agent("retry")]);
  await fixture.signal.until(() => fixture.pills.has("retry"));
  assert.deepEqual(a.reads, ["a", "a"]);
  assert.deepEqual(b.reads, ["b", "b"]);
  assert.deepEqual(fixture.reconnects, ["reconnected"]);
});

test("recovery and the recovering upsert share one refetch after the initial status read", async t => {
  const drained = drainer();
  const scope = cleanupScope(t);
  const fixture = await discovery(scope);
  await open(fixture, [agent("a")]);
  await fixture.signal.until(() => fixture.pills.has("a"));
  const firstRead = held(scope);
  const status = mountStatus(scope, fixture, "a", { firstRead });
  const views = [status.view, status.mount()];
  await status.until(() => status.result.isFetching);

  fixture.focus();
  fixture.failList(await fixture.list(1));
  await fixture.signal.until(() => fixture.disconnects.length === 1);
  const moved = agent("a", { workspaceId: "moved" });
  const beforeUpdate = views.map(view => view.deliveries);
  fixture.upsert("live", moved);
  const retry = await fixture.list(2);
  assert.equal(fixture.pills.get("a"), "moved", "the upsert moves the pill before the retry reply");
  assert.deepEqual(fixture.reconnects, ["reconnected"]);
  assert.deepEqual(views.map((view, index) => view.deliveries - beforeUpdate[index]), [2, 2],
    "each view receives recovery and the upsert while the first read is held");
  assert.deepEqual(status.reads, ["a"]);
  fixture.page(retry, [moved, agent("after-retry")]);
  await fixture.signal.until(() => fixture.pills.has("after-retry"));

  firstRead.resolve("before-recovery");
  await status.until(() => status.result.data === "a" && !status.result.isFetching);
  // End the SDK's timers before checking for any queued extra read, with the status binding still mounted.
  await fixture.close();
  await drained();
  assert.deepEqual(status.reads, ["a", "a"]);
});

test("a live upsert reports its reconciliation defect before notifying and still retries", async t => {
  const scope = cleanupScope(t);
  const fixture = await discovery(scope);
  await open(fixture, [agent("a")]);
  await fixture.signal.until(() => fixture.pills.has("a"));
  const defect = new TypeError("upsert registration failed");
  fixture.breakRegistration("broken", defect);
  const reportedAtDelivery = [];
  scope.defer(fixture.subscribe("broken", () => {
    reportedAtDelivery.push(fixture.reports.some(({ error }) => error === defect));
  }));
  fixture.focus();
  fixture.failList(await fixture.list(1));
  await fixture.signal.until(() => fixture.disconnects.length === 1);
  fixture.upsert("live", agent("broken"));
  await fixture.signal.until(() => fixture.reports.length === 2);
  assertSame(fixture.reports[1].error, defect);
  assert.deepEqual(fixture.reconnects, ["reconnected"]);
  const retry = await fixture.list(2);
  assert.deepEqual(reportedAtDelivery, [true, true]);
  fixture.page(retry, [agent("retried")]);
  await fixture.signal.until(() => fixture.pills.has("retried"));
});

test("a terminal restore error fences a held directory read and deferred status refetch", async t => {
  const scope = cleanupScope(t);
  const fixture = await discovery(scope);
  await open(fixture, [agent("a")]);
  await fixture.signal.until(() => fixture.pills.has("a"));
  const firstRead = held(scope);
  const status = mountStatus(scope, fixture, "a", { firstRead });
  await status.until(() => status.reads.length === 1);
  fixture.upsert("live", agent("a", { workspaceId: "moved" }));
  await fixture.signal.until(() => fixture.pills.get("a") === "moved");

  fixture.disconnect();
  await fixture.connect();
  const restore = await fixture.list(1);
  fixture.focus();
  const plain = await fixture.list(2);
  fixture.focus();
  fixture.failList(restore);
  await fixture.sdkFailed();
  firstRead.resolve("old");
  await status.until(() => status.result.isSuccess);
  fixture.page(plain, [agent("stale")]);
  const fallback = await fixture.list(3);
  assert.equal(fallback.subscribe, undefined);
  fixture.page(fallback, [agent("a", { workspaceId: "moved" }), agent("fallback")]);
  await fixture.signal.until(() => fixture.pills.has("fallback"));

  assert.deepEqual(status.reads, ["a"]);
  assert.deepEqual(fixture.registrationChanges, [["a", "w"], ["a", null], ["a", "moved"], ["fallback", "w"]]);
  const replacement = await fixture.list(4);
  assert.deepEqual(replacement.subscribe, {});
  fixture.page(replacement, [agent("replacement")], { subscriptionId: "replacement" });
  await fixture.signal.until(() => fixture.pills.has("replacement"));
});

test("a failed directory commit leaves the next live upsert owing a retry", async t => {
  const fixture = await discovery(cleanupScope(t));
  await open(fixture, [agent("existing")]);
  await fixture.signal.until(() => fixture.pills.has("existing"));
  const missed = agent("missed");
  const defect = new TypeError("registration failed");
  fixture.breakRegistration(missed.id, defect);
  fixture.focus();
  fixture.page(await fixture.list(1), [agent("existing"), missed]);
  await fixture.signal.until(() => fixture.reports.length === 1);
  assertSame(fixture.reports[0].error, defect);

  fixture.repairRegistration();
  fixture.upsert("live", agent("updated"));
  await fixture.signal.until(() => fixture.pills.has("updated"));
  const retry = await fixture.list(2);
  assert.equal(retry.subscribe, undefined);
  assert.deepEqual(retry.filter, { includeBackground: true });
  fixture.page(retry, [agent("existing"), agent("updated"), missed]);
  await fixture.signal.until(() => fixture.pills.has(missed.id));
  assert.deepEqual(fixture.reconnects, []);
});

test("retirement reports an independent error from an issued directory read", async t => {
  const fixture = await discovery(cleanupScope(t));
  await open(fixture, [agent("existing")]);
  await fixture.signal.until(() => fixture.pills.has("existing"));
  fixture.disconnect();
  await fixture.connect();
  const restore = await fixture.list(1);
  fixture.focus();
  const plain = await fixture.list(2);

  fixture.failList(restore, "restore_refused");
  await fixture.sdkFailed();
  fixture.failList(plain, "directory_refused");
  fixture.page(await fixture.list(3), [agent("fallback")]);
  await fixture.signal.until(() => fixture.pills.has("fallback"));
  assert.deepEqual(fixture.reports.map(({ error }) => error.code).sort(), ["directory_refused", "restore_refused"]);
});

test("stop cannot suppress a terminal error already delivered behind a held read", async t => {
  const drained = drainer();
  const fixture = await discovery(cleanupScope(t));
  await open(fixture, [agent("existing")]);
  await fixture.signal.until(() => fixture.pills.has("existing"));
  fixture.disconnect();
  await fixture.connect();
  const restore = await fixture.list(1);
  fixture.focus();
  const plain = await fixture.list(2);

  fixture.failList(restore, "restore_refused");
  await fixture.sdkFailed();
  await fixture.stop();
  fixture.page(plain, [agent("stale")]);
  await fixture.close();
  await drained();
  assert.deepEqual(fixture.reports.map(({ error }) => error.code), ["restore_refused"]);
  assert.deepEqual([...fixture.pills.keys()], []);
  assert.equal(fixture.requests.length, 3);
});

test("a recovering upsert publishes both notices after moving its pill", async t => {
  const scope = cleanupScope(t);
  const fixture = await discovery(scope);
  await open(fixture, [agent("existing")]);
  await fixture.signal.until(() => fixture.pills.has("existing"));
  const workspaces = [];
  scope.defer(fixture.subscribe("existing", () => { workspaces.push(fixture.pills.get("existing")); }));
  fixture.focus();
  fixture.failList(await fixture.list(1));
  await fixture.signal.until(() => fixture.disconnects.length === 1);

  const moved = agent("existing", { workspaceId: "moved" });
  fixture.upsert("live", moved);
  const retry = await fixture.list(2);
  assert.deepEqual(workspaces, ["moved", "moved"]);
  fixture.page(retry, [moved, agent("retried")]);
  await fixture.signal.until(() => fixture.pills.has("retried"));
});

test("a terminal refusal does not rearm an outage after a newer status recovery", async t => {
  const fixture = await discovery(cleanupScope(t));
  await open(fixture, [agent("existing")]);
  await fixture.signal.until(() => fixture.pills.has("existing"));
  fixture.disconnect();
  await fixture.connect();
  const restore = await fixture.list(1);
  fixture.focus();
  const plain = await fixture.list(2);

  fixture.failList(restore, "restore_refused");
  await fixture.sdkFailed();
  fixture.recoverStatus();
  await fixture.timers.tick(0);
  assert.deepEqual(fixture.reconnects, ["reconnected"]);

  fixture.page(plain, [agent("stale")]);
  const fallback = await fixture.list(3);
  assert.equal(fallback.subscribe, undefined);
  fixture.page(fallback, [agent("fallback")]);
  const replacement = await fixture.list(4);
  assert.deepEqual(replacement.subscribe, {});
  fixture.page(replacement, [agent("replacement")], { subscriptionId: "replacement" });
  await fixture.signal.until(() => fixture.pills.has("replacement"));
  assert.deepEqual(fixture.reconnects, ["reconnected"]);
});

test("an accepted open refusal is reported even if stop precedes its handler", async t => {
  const drained = drainer();
  const fixture = await discovery(cleanupScope(t));
  const request = await fixture.list(0);
  fixture.failList(request, "open_refused");
  await fixture.sdkFailed();
  await fixture.stop();
  await fixture.close();
  await drained();
  assert.deepEqual(fixture.reports.map(({ error }) => error.code), ["open_refused"]);
  assert.equal(fixture.requests.length, 1);
});

test("an accepted RPC refusal with the SDK close wording is reported after stop", async t => {
  const drained = drainer();
  const fixture = await discovery(cleanupScope(t));
  const request = await fixture.list(0);
  request.emit("rpc_error", { requestId: request.requestId, error: "Daemon client closed" });
  await fixture.sdkFailed();
  const [failure] = fixture.sdkErrors;
  assert.equal(failure.requestId, request.requestId);
  assert.deepEqual(fixture.reports, []);

  await fixture.stop();
  await fixture.close();
  await drained();
  assertSame(fixture.reports, [{ subject: "discovery", error: failure }]);
  assert.deepEqual(fixture.disconnects, []);
  assert.deepEqual(fixture.reconnects, []);
  assert.deepEqual(fixture.registrationChanges, []);
  assert.equal(fixture.requests.length, 1);
});

test("an open response missing its subscription ID remains reportable after stop", async t => {
  const drained = drainer();
  const fixture = await discovery(cleanupScope(t));
  const request = await fixture.list(0);
  fixture.page(request, []);
  await fixture.sdkFailed();
  const [sdkError] = fixture.sdkErrors;
  await fixture.stop();
  await fixture.close();
  await drained();
  assert.equal(fixture.reports.length, 1);
  assertSame(fixture.reports[0].error, sdkError);
  assert.equal(fixture.requests.length, 1);
});

test("an open refusal racing stop leaves SDK-owned cancellation quiet", async t => {
  const drained = drainer();
  const fixture = await discovery(cleanupScope(t));
  const request = await fixture.list(0);
  fixture.failList(request, "open_refused");
  await fixture.stop();
  await fixture.close();
  await drained();
  assert.deepEqual(fixture.reports, []);
  assert.equal(fixture.requests.length, 1);
});

test("a complete restored snapshot publishes absence even when registering another pill fails", async t => {
  const scope = cleanupScope(t);
  const fixture = await discovery(scope);
  await open(fixture, [agent("omitted")]);
  await fixture.signal.until(() => fixture.pills.has("omitted"));
  const status = mountStatus(scope, fixture, "omitted");
  await status.until(() => status.result.isSuccess);
  const broken = agent("broken");
  const defect = new TypeError("snapshot registration failed");
  fixture.breakRegistration(broken.id, defect);

  fixture.disconnect();
  await fixture.connect();
  fixture.page(await fixture.list(1), [broken], { subscriptionId: "restored" });
  await fixture.signal.until(() => fixture.reports.length === 1);
  await status.until(() => status.reads.length === 2 && !status.result.isFetching);
  assertSame(fixture.reports[0].error, defect);
  assert.equal(fixture.pills.has("omitted"), false);
  assert.deepEqual(fixture.reconnects, []);

  fixture.repairRegistration();
  const updated = agent("updated");
  fixture.upsert("restored", updated);
  await fixture.signal.until(() => fixture.pills.has(updated.id));
  const retry = await fixture.list(2);
  assert.equal(retry.subscribe, undefined);
  fixture.page(retry, [broken, updated]);
  await fixture.signal.until(() => fixture.pills.has(broken.id));
});

test("an acquired handle closed before attachment is reported and released once", async t => {
  const fixture = await discovery(cleanupScope(t));
  const request = await fixture.list(0);
  fixture.page(request, [agent("unattached")], { subscriptionId: "live" });
  const disposal = fixture.paseo.dispose();

  const fallback = await fixture.list(1);
  assert.equal(fallback.subscribe, undefined);
  fixture.page(fallback, [agent("fallback")]);
  await fixture.signal.until(() => fixture.pills.has("fallback"));
  await disposal;
  assert.deepEqual(fixture.reports.map(({ subject }) => subject), ["discovery"]);
  assert.deepEqual(fixture.disconnects, []);
  assert.deepEqual(fixture.releases.map(({ subscriptionId }) => subscriptionId), ["live"]);
  assert.deepEqual(fixture.registrationChanges, [["fallback", "w"]]);
});

for (const operation of ["move", "removal"]) {
  test(`a failed directory ${operation} is repaired by the next live upsert's retry`, async t => {
    const fixture = await discovery(cleanupScope(t));
    const existing = agent("existing");
    await open(fixture, [existing]);
    await fixture.signal.until(() => fixture.pills.has(existing.id));
    const defect = new TypeError("registration effect failed");
    const moving = operation === "move";
    const directory = moving ? [agent(existing.id, { workspaceId: "moved" })] : [];
    if (moving) fixture.breakRegistration(existing.id, defect);
    else fixture.breakRemoval(existing.id, defect);
    fixture.focus();
    fixture.page(await fixture.list(1), directory);
    await fixture.signal.until(() => fixture.reports.length === 1);
    assertSame(fixture.reports[0].error, defect);
    assert.equal(fixture.pills.get(existing.id), moving ? undefined : "w");

    fixture.repairRegistration();
    fixture.repairRemoval();
    const updated = agent("updated");
    fixture.upsert("live", updated);
    await fixture.signal.until(() => fixture.pills.has(updated.id));
    const reconciled = agent("reconciled");
    fixture.page(await fixture.list(2), [...directory, updated, reconciled]);
    await fixture.signal.until(() => fixture.pills.has(reconciled.id));
    assert.equal(fixture.pills.get(existing.id), moving ? "moved" : undefined);
    assert.deepEqual(fixture.reconnects, []);
  });
}

test("a failing subscriber reaches the platform and its sibling still receives the update", async t => {
  const scope = cleanupScope(t);
  const loader = new URL("../../tests/support/loader.mjs", import.meta.url).href;
  const probe = fileURLToPath(new URL("../../tests/support/discovery-listener-error.mjs", import.meta.url));
  const { stdout } = await scope.run(process.execPath, ["--import", loader, probe], { timeout: 15_000 });
  assert.deepEqual(JSON.parse(stdout), {
    platform: [true, true],
    reporter: [],
    received: ["moved", "moved"],
    global: ["moved"],
  });
});

test("deferred delivery respects subscription replacement and visibility", async t => {
  const drained = drainer();
  const scope = cleanupScope(t);
  const fixture = await discovery(scope);
  await open(fixture, [agent("updated"), agent("unrelated")]);
  await fixture.signal.until(() => fixture.pills.has("unrelated"));
  const scoped = [];
  const replaced = [];
  const global = [];
  const replacedListener = () => { replaced.push("delivered"); };
  let unsubscribe = () => {};
  scope.defer(fixture.subscribe("updated", () => {
    fixture.surface(false);
    unsubscribe();
    unsubscribe = fixture.subscribe("updated", replacedListener);
  }));
  unsubscribe = fixture.subscribe("updated", replacedListener);
  scope.defer(() => unsubscribe());
  scope.defer(fixture.subscribe("updated", () => {
    scoped.push(fixture.pills.get("updated"));
    fixture.signal.changed();
  }));
  scope.defer(fixture.subscribe("unrelated", () => { global.push("delivered"); }));
  fixture.focus();
  fixture.failList(await fixture.list(1));
  await fixture.signal.until(() => fixture.disconnects.length === 1);

  fixture.upsert("live", agent("updated", { workspaceId: "moved" }));
  await fixture.signal.until(() => scoped.length > 0);
  await fixture.close();
  await drained();
  assert.deepEqual(scoped, ["moved"]);
  assert.deepEqual(replaced, []);
  assert.deepEqual(global, []);
});
