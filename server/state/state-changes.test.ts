import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { RequestFailed } from "../../index.server";
import { stateChangedSubscription, toggleRpc } from "../../shared/rpc";
import type { Job, State, StoredOperation } from "./model";
import { changedConversations } from "./state-changes";
import { cleanupScope } from "../../tests/support/scope";
import { drainer } from "../../tests/support/drained";
import { paseoHome, paseoHost, pluginHost, startEntry } from "../../tests/support/plugin-host";
import { testReporter } from "../../tests/support/report";
import { held, type Gate } from "../../tests/support/gate";
import { heldFiles } from "../../tests/support/files";
import { readState } from "../../tests/support/stored-files";
import { dataLayout } from "./data-layout";
import { anInstanceOf, assertSame } from "../../tests/support/same";

type Event = { agentId: string | null; revision: number };
// The switch returns its conversation's row; these conversations are not the
// host's, so it reads none.
const paseo = paseoHost({ agents: { ref: () => ({ refresh: async () => null }) } });

// The plugin started on its own Paseo home and the real state store, with the
// host's view of its handlers. `stop()` stops it the way the host does, once.
async function plugin(t: TestContext, prefix: string) {
  const scope = cleanupScope(t);
  const state = dataLayout(await paseoHome(scope, prefix)).state;
  const drained = drainer();
  const host = pluginHost();
  // What the plugin logs; a test fails on an entry it did not expect.
  const logged = testReporter(scope);
  // The state file's steps a test can hold.
  let holdRemoval = (): Gate => { throw new Error("the entry took no files"); };
  const stop = startEntry(scope, host.server, { log: logged.log, files: recorded => {
    const { files, holdRemove } = heldFiles(scope, recorded);
    holdRemoval = () => holdRemove(state);
    return files;
  } });
  const toggle = (agentId: string, enabled: boolean) =>
    host.handler(toggleRpc)({ agentId, enabled }, { paseo });
  // A subscriber as the host connects one: the events it pushed, in order,
  // each parsed by the fake host with the contract the client parses them
  // with. `push`, when given, is the host's delivery of each event instead.
  const subscribe = (input: { agentId?: string } = {}, push?: (event: Event) => Promise<void>) => {
    const events: Event[] = [];
    const controller = new AbortController();
    const result = host.handler(stateChangedSubscription)(input, {
      paseo, signal: controller.signal,
      push: push ?? (async event => { events.push(event); }),
    });
    // How the subscription ended, once it has; the host closes it then.
    const ended = Promise.resolve(result).then(() => null, (error: unknown) => error);
    return { events, result, ended, abort: () => controller.abort() };
  };
  return { host, toggle, subscribe, stop, drained, logged, state, holdRemoval: () => holdRemoval() };
}

test("a new subscription first asks its screen to read everything, and stays open until its signal aborts", async (t) => {
  const f = await plugin(t, "compact-subscribe-");
  const subscriber = f.subscribe();
  // The handler's promise closes the subscription when it settles, so it stays
  // pending while the subscription is open.
  assert.ok(subscriber.result instanceof Promise);
  let closed = false;
  const closing = subscriber.ended.then(() => { closed = true; });
  assert.equal(subscriber.events.length, 1);
  assert.equal(subscriber.events[0].agentId, null);
  // A save after it was opened still reaches it: it is open while its signal is.
  await f.toggle("b", false);
  assert.deepEqual(subscriber.events.map(event => event.agentId), [null, "b"]);
  assert.equal(closed, false, "open while its signal is");
  subscriber.abort();
  assert.equal(await subscriber.ended, null, "its abort ends it quietly");
  await closing;
  // The host replays nothing missed while disconnected; a subscription made
  // again after a reconnect asks again.
  const again = f.subscribe();
  assert.deepEqual(again.events.map(event => event.agentId), [null]);
});

test("a save that changes a conversation pushes exactly one event for it; a save that changes nothing it shows pushes none", async (t) => {
  const f = await plugin(t, "compact-subscribe-save-");
  const subscriber = f.subscribe();
  assert.deepEqual(await f.toggle("a", false), { changed: true, row: null });
  assert.deepEqual(subscriber.events.slice(1).map(event => event.agentId), ["a"]);
  assert(subscriber.events[1].revision > subscriber.events[0].revision, "each event moves the revision on");
  // Saved again with the same switch: nothing a screen shows changed.
  assert.deepEqual(await f.toggle("a", false), { changed: true, row: null });
  assert.equal(subscriber.events.length, 2);
  assert.deepEqual(await f.toggle("a", true), { changed: true, row: null });
  assert.deepEqual(subscriber.events.slice(2).map(event => event.agentId), ["a"]);
  assert(subscriber.events[2].revision > subscriber.events[1].revision);
});

test("a switch saved while its temporary file could not be removed answers and signals as saved, and the failure is logged once", async (t) => {
  const f = await plugin(t, "compact-subscribe-removal-");
  // The startup's own save is over once a switch has been answered.
  await f.toggle("b", false);
  const subscriber = f.subscribe();
  const failure = new Error("EACCES: temporary file");
  const removal = f.holdRemoval();
  const toggling = f.toggle("a", false);
  await removal.reached;
  removal.fail(failure);
  assert.deepEqual(await toggling, { changed: true, row: null });
  assert.deepEqual(subscriber.events.slice(1).map(event => event.agentId), ["a"]);
  f.logged.assertReports([{ subject: "state", error: failure }]);
  assert.deepEqual((await readState(f.state)).disabled, ["b", "a"]);
  assert.deepEqual(await f.toggle("a", false), { changed: true, row: null });
  assert.equal(subscriber.events.length, 2, "nothing it shows changed again");
});

test("a removal that fails while the plugin stops is logged once, though two owners receive it", async (t) => {
  const f = await plugin(t, "compact-subscribe-removal-stop-");
  await f.toggle("b", false);
  const failure = new Error("EACCES: temporary file");
  const removal = f.holdRemoval();
  const toggling = f.toggle("a", false).then(() => null, (error: unknown) => error);
  await removal.reached;
  const stopping = f.stop();
  removal.fail(failure);
  await stopping;
  assertSame(await toggling, anInstanceOf(RequestFailed, { request: toggleRpc.name }), "the stop ends the request");
  await f.drained();
  f.logged.assertReports([{ subject: "shutdown", error: failure }]);
  assert.deepEqual((await readState(f.state)).disabled, ["b", "a"], "the saved switch is kept");
});

test("a subscription narrowed to one conversation ignores the others but hears that settings changed", async (t) => {
  const f = await plugin(t, "compact-subscribe-narrow-");
  const subscriber = f.subscribe({ agentId: "b" });
  await f.toggle("a", false);
  assert.equal(subscriber.events.length, 1);
  await f.toggle("b", false);
  assert.deepEqual(subscriber.events.slice(1).map(event => event.agentId), ["b"]);
  f.host.settingsChanged();
  assert.deepEqual(subscriber.events.slice(2).map(event => event.agentId), [null]);
});

test("an aborted subscription hears nothing more, and a stopped plugin leaves nothing running for its subscribers", async (t) => {
  const f = await plugin(t, "compact-subscribe-end-");
  const ended = f.subscribe(), open = f.subscribe();
  ended.abort();
  await f.toggle("a", false);
  assert.equal(ended.events.length, 1);
  assert.deepEqual(open.events.slice(1).map(event => event.agentId), ["a"]);
  await f.stop();
  // The host aborts what is still open once the plugin has stopped.
  open.abort();
  await f.drained();
  assert.equal(open.events.length, 2);
});

const job = (agentId: string, changes: Partial<Job> = {}): Job => ({
  agentId, revision: "r1", endedAt: 1_000, status: "scheduled", detail: "Scheduled", ...changes,
});
const operation = (agentId: string, changes: Partial<StoredOperation> = {}): StoredOperation => ({
  id: `op-${agentId}`, agentId, revision: "r1", target: { sessionId: "s", activityKey: "k" }, kind: "manual",
  state: "observing", createdAt: 1_000, updatedAt: 1_000, result: null, inputFingerprint: "f", owner: "w1",
  attempt: 0, evidence: { dispatchStartedAt: 1_100 }, ...changes,
});
const state = (changes: Partial<State> = {}): State =>
  ({ version: 1, disabled: [], jobs: [job("a"), job("b")], operations: [operation("a")], ...changes });

test("a change is narrowed to the conversations whose shown state it changes", () => {
  assert.equal(changedConversations(null, state()), null, "without the state it replaced, everything may have changed");
  assert.deepEqual(changedConversations(state(), state()), []);
  assert.deepEqual(changedConversations(state(), state({ disabled: ["b"] })), ["b"]);
  assert.deepEqual(changedConversations(state({ disabled: ["b"] }), state()), ["b"]);
  assert.deepEqual(changedConversations(state(), state({ jobs: [job("a"), job("b", { status: "skipped" })] })), ["b"]);
  assert.deepEqual(changedConversations(state(), state({ jobs: [job("a")] })), ["b"]);
  assert.deepEqual(changedConversations(state(), state({ operations: [operation("a", { state: "succeeded" })] })), ["a"]);
  assert.deepEqual(changedConversations(state(), state({ operations: [operation("a", {
    result: { code: "completed", message: "Compacted" } })] })), ["a"]);
  assert.deepEqual(changedConversations(state(), state({ operations: [operation("a"), operation("b")] })), ["b"]);
  assert.deepEqual(changedConversations(state(), state({ operations: [] })), ["a"]);
  // Progress the worker saves while it works is not shown.
  assert.deepEqual(changedConversations(state(), state({ operations: [operation("a", {
    updatedAt: 2_000, owner: "w2", attempt: 1, nextAttemptAt: 3_000,
    evidence: { dispatchStartedAt: 1_100, turnId: "t", boundary: true } })] })), []);
  assert.deepEqual(changedConversations(state(), state({ disabled: ["b", "a"], jobs: [job("a", { detail: "Other" }), job("b")] })),
    ["a", "b"]);
});

test("a conversation known to only one side, or only to one collection, is named once and in order", () => {
  const empty = state({ jobs: [], operations: [] });
  const mixed = state({ disabled: ["d", "b"], jobs: [job("c"), job("b")], operations: [operation("a"), operation("b")] });
  assert.deepEqual(changedConversations(empty, mixed), ["a", "b", "c", "d"]);
  assert.deepEqual(changedConversations(mixed, empty), ["a", "b", "c", "d"]);
  assert.deepEqual(changedConversations(mixed, { ...mixed, disabled: ["b", "d"] }), [], "the switch is membership, not order");
  assert.deepEqual(changedConversations(mixed, { ...mixed, disabled: ["d", "b", "d"] }), []);
  assert.deepEqual(changedConversations(empty, state({ disabled: ["a", "B"], jobs: [], operations: [] })), ["B", "a"],
    "in the order of their characters, on every machine");
});

test("every stored reservation of a conversation counts, in its own order", () => {
  // An older release could leave a conversation several; the first is the one shown.
  const first = job("a", { detail: "first" }), second = job("a", { detail: "second" });
  const before = state({ jobs: [first, job("b"), second] });
  assert.deepEqual(changedConversations(before, state({ jobs: [first, second, job("b")] })), [],
    "where another conversation's reservation stands does not matter");
  assert.deepEqual(changedConversations(before, state({ jobs: [second, job("b"), first] })), ["a"]);
  assert.deepEqual(changedConversations(before, state({ jobs: [first, job("b"), job("a", { detail: "other" })] })), ["a"]);
  assert.deepEqual(changedConversations(before, state({ jobs: [first, job("b")] })), ["a"]);
});

test("the order operations are stored in is not a change, and a comparison leaves both states as they were", () => {
  const late = operation("a", { id: "9" }), early = operation("a", { id: "10" }), other = operation("b", { id: "5" });
  const before = state({ operations: [late, other, early] });
  const after = state({ operations: [early, late, other] });
  const copies = structuredClone([before, after]);
  assert.deepEqual(changedConversations(before, after), []);
  assert.deepEqual([before, after], copies);
  assert.deepEqual(changedConversations(before, state({ operations: [other, { ...early, state: "failed" }, late] })), ["a"]);
  // Also when the whole list is one conversation's.
  const sole = state({ operations: [late, early] }), sorted = state({ operations: [early, late] });
  const wholes = structuredClone([sole, sorted]);
  assert.deepEqual([changedConversations(sole, sorted), changedConversations(sorted, sole)], [[], []]);
  assert.deepEqual([sole, sorted], wholes);
  // Each call reads the states as they are then.
  after.operations = [early, late, { ...other, state: "failed" }];
  assert.deepEqual(changedConversations(before, after), ["b"]);
});

test("the order a record's fields are written in is not a change", () => {
  const reversed = <T extends object>(record: T): T => {
    const copy = structuredClone(record);
    for (const [key, value] of Object.entries(copy).reverse()) {
      Reflect.deleteProperty(copy, key);
      Reflect.set(copy, key, typeof value === "object" && value !== null && !Array.isArray(value) ? reversed(value) : value);
    }
    return copy;
  };
  const before = state();
  const after = state({ jobs: before.jobs.map(reversed), operations: before.operations.map(reversed) });
  assert.notEqual(JSON.stringify(after), JSON.stringify(before));
  assert.deepEqual(changedConversations(before, after), []);
  const moved = after.operations.map(entry => ({ ...entry, target: { ...entry.target, activityKey: "k2" } }));
  assert.deepEqual(changedConversations(before, { ...after, operations: moved }), ["a"], "a field inside a record still counts");
});

test("a push that fails while the subscription is open ends it with one fixed message, and the cause is logged", async (t) => {
  for (const when of ["throws at once", "rejects later"] as const) {
    const f = await plugin(t, "compact-subscribe-push-");
    const failure = new Error("EPIPE: subscriber gone");
    let pushes = 0;
    // Not an async function: "throws at once" throws before any promise exists.
    const subscriber = f.subscribe({}, () => {
      pushes++;
      if (pushes === 1) return Promise.resolve();
      if (when === "throws at once") throw failure;
      return Promise.resolve().then(() => { throw failure; });
    });
    await f.toggle("a", false);
    const error = await subscriber.ended;
    // The screen receives the boundary's one failure, which names no internal reason.
    assertSame(error, anInstanceOf(RequestFailed, { request: stateChangedSubscription.name }), `${when}: the screen learns it is not live`);
    f.logged.assertReports([{ subject: "auto-compact.state-changed", error: failure }], `${when}: the cause is logged`);
    await f.toggle("a", true);
    assert.equal(pushes, 2, `${when}: an ended subscription hears nothing more`);
  }
});

test("a push that fails after its subscriber aborted is the subscription's expected end", async (t) => {
  const scope = cleanupScope(t);
  const f = await plugin(t, "compact-subscribe-aborted-");
  const second = held<void>(scope);
  let pushes = 0;
  const subscriber = f.subscribe({}, () => {
    pushes++;
    return pushes === 1 ? Promise.resolve() : second.promise;
  });
  await f.toggle("a", false);
  subscriber.abort();
  second.reject(new Error("disconnected"));
  assert.equal(await subscriber.ended, null, "it ends quietly");
  f.logged.assertReports([]);
});

test("a stopped plugin ends every subscription still open", async (t) => {
  const f = await plugin(t, "compact-subscribe-stopped-");
  const subscriber = f.subscribe();
  await f.stop();
  assert.equal(await subscriber.ended, null);
});
