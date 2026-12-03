import assert from "node:assert/strict";
import { test } from "node:test";
import { installDiscovery } from "../client/discovery.ts";
import { DIRECTORY_REFRESH_MS, createSessionSignals } from "../client/cadence.ts";
import { changes } from "./support/changes.ts";
import { drainer } from "./support/drained.ts";
import { gate } from "./support/gate.ts";
import { assertSame } from "./support/same.ts";
import { cleanupScope } from "./support/scope.ts";
import { fakeTimers } from "./support/timers.ts";

// A conversation as the host lists it, eligible for controls unless changed.
const agent = (id, fields = {}) => ({ id, provider: "claude", workspaceId: "w", archivedAt: null, internal: false,
  background: false, providerUnavailable: false, labels: {}, status: "idle", ...fields });

// Discovery installed against a fake host. `listing` holds the first agent
// listing; `listFailure` and `registerFailure` make the listing or the next
// registration fail. Every listing, registration, report and reconnect
// announcement is recorded and wakes the tests waiting on it.
function discovery(scope, options = {}) {
  const signal = changes();
  const timers = fakeTimers();
  // The cadence's own signals on the same timers; each time the status
  // controls are told the host is back is counted.
  const signals = createSessionSignals(timers);
  signals.onHostReconnected(() => { state.reconnects++; signal.changed(); });
  const listeners = new Set();
  const surfaceListeners = new Set();
  const state = { lists: 0, listFailure: options.listFailure ?? null, registerFailure: options.registerFailure ?? null,
    listing: options.listing ?? null, registered: [], reports: [], reconnects: 0 };
  const paseo = {
    config: { get: async () => ({ config: { providers: {} } }) },
    agents: {
      list: async () => {
        state.lists++;
        signal.changed();
        const listing = state.listing;
        state.listing = null;
        if (listing) await listing.pass();
        if (state.listFailure) throw state.listFailure;
        return { entries: [{ agent: agent("a") }], pageInfo: { hasMore: false, nextCursor: null } };
      },
      subscribe: listener => {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
    },
  };
  scope.defer(installDiscovery({
    paseo,
    register: (registered, workspaceId) => {
      const failure = state.registerFailure;
      state.registerFailure = null;
      if (failure) throw failure;
      state.registered.push([registered.id, workspaceId]);
      signal.changed();
      return { remove: () => {} };
    },
    surface: { active: true, onChange: listener => {
      surfaceListeners.add(listener);
      return () => { surfaceListeners.delete(listener); };
    } },
    signals,
    timers,
    report: (subject, error) => { state.reports.push({ subject, error }); signal.changed(); },
  }));
  return { state, signal, timers, emit: update => { for (const listener of listeners) listener(update); },
    // A conversation's status read that succeeds after a failure.
    recover: () => {
      const status = signals.sessionFailures("host:recovering");
      status.record("failure");
      status.record("success");
    },
    // The app being shown or hidden, as Paseo's app state reports it.
    surface: active => { for (const listener of surfaceListeners) listener(active); } };
}

test("a host listing failure is no defect: nothing is reported, and the next host event retries after a reconnect", async (t) => {
  const scope = cleanupScope(t);
  const drained = drainer();
  const fixture = discovery(scope, { listFailure: new Error("Daemon client closed") });
  const { state, signal } = fixture;
  await signal.until(() => state.lists === 1);
  await drained();
  assertSame(state.reports, [], "the host not answering is reported by nothing");
  assert.deepEqual(state.registered, []);
  state.listFailure = null;
  // A conversation update is the host answering again.
  fixture.emit({ kind: "upsert", agent: agent("a") });
  await signal.until(() => state.registered.length === 1);
  assert.equal(state.reconnects, 1, "mounted status controls are told the host is back");
  assert.deepEqual(state.registered, [["a", "w"]]);
  assertSame(state.reports, []);
});

test("a defect in reconciling the listing is reported with its stack, and later refreshes still run", async (t) => {
  const scope = cleanupScope(t);
  const broken = new TypeError("registration failed");
  const fixture = discovery(scope, { registerFailure: broken });
  const { state, signal } = fixture;
  await signal.until(() => state.reports.length === 1);
  assertSame(state.reports, [{ subject: "discovery", error: broken }], "the error itself, so its stack is logged");
  assert.equal(state.reconnects, 0, "a defect of ours is not taken for the host failing");
  fixture.emit({ kind: "remove", agentId: "gone" });
  await signal.until(() => state.registered.length === 1);
  assert.equal(state.lists, 2, "the next trigger refreshes again");
  await fixture.timers.jump(DIRECTORY_REFRESH_MS);
  await signal.until(() => state.lists === 3);
  assertSame(state.reports, [{ subject: "discovery", error: broken }], "the safety refresh stays armed");
});

test("triggers heard during a refresh share one more refresh after it", async (t) => {
  const scope = cleanupScope(t);
  const drained = drainer();
  const listing = gate(scope);
  const fixture = discovery(scope, { listing });
  const { state, signal } = fixture;
  await listing.reached;
  for (let i = 0; i < 3; i++) fixture.emit({ kind: "remove", agentId: `gone-${i}` });
  listing.release();
  await signal.until(() => state.lists === 2);
  await drained();
  assert.equal(state.lists, 2, "three triggers, one more refresh");
  assert.deepEqual(state.registered, [["a", "w"]]);
  assertSame(state.reports, []);
});

test("a refresh waiting behind a running one does not read the host once the app is hidden", async (t) => {
  const scope = cleanupScope(t);
  const drained = drainer();
  const listing = gate(scope);
  const fixture = discovery(scope, { listing });
  const { state, signal } = fixture;
  await listing.reached;
  fixture.emit({ kind: "remove", agentId: "gone" });
  fixture.surface(false);
  listing.release();
  await signal.until(() => state.registered.length === 1);
  await drained();
  assert.equal(state.lists, 1, "a hidden app does not refresh");
  fixture.surface(true);
  await signal.until(() => state.lists === 2);
  assertSame(state.reports, []);
});

test("the safety refresh that comes due during a slow refresh runs once after it", async (t) => {
  const scope = cleanupScope(t);
  const drained = drainer();
  const listing = gate(scope);
  const fixture = discovery(scope, { listing });
  const { state, signal, timers } = fixture;
  await listing.reached;
  await timers.jump(DIRECTORY_REFRESH_MS);
  listing.release();
  await signal.until(() => state.lists === 2);
  await drained();
  assert.equal(state.lists, 2);
  await timers.jump(DIRECTORY_REFRESH_MS);
  await signal.until(() => state.lists === 3);
  assertSame(state.reports, []);
});

test("a status read that recovers refreshes the conversation list and tells the status controls once", async (t) => {
  const scope = cleanupScope(t);
  const drained = drainer();
  const fixture = discovery(scope);
  const { state, signal, timers } = fixture;
  await signal.until(() => state.registered.length === 1);
  fixture.recover();
  await timers.tick(0);
  await signal.until(() => state.lists === 2);
  await drained();
  assert.equal(state.reconnects, 1);
  assertSame(state.reports, []);
});
