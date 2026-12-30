// The lookup window of the operation a control follows
// (client/conversation/operation-lookup.ts): which operation is read, how long one that is
// never found is looked for, and what Refresh starts over.
import assert from "node:assert/strict";
import { test } from "node:test";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { createOperationLookup, readFollowed } from "./operation-lookup.ts";
import { gate } from "../../tests/support/gate.ts";
import { cleanupScope } from "../../tests/support/scope.ts";

const T = 1_000_000;
const active = id => ({ id });
const pending = { state: "observing" };
const ENDED = ["succeeded", "failed", "expired", "unknown"].map(state => ({ state }));
// What the control asks of a lookup whose operation has not been found.
const missing = (lookup, now) => ({ ...lookup.timing(undefined, now), poll: lookup.pollDelay(undefined, true, 0, now) });

test("the followed operation is the control's own, else the row's active one, and each new one has 30 seconds to be found", () => {
  const window = createOperationLookup();
  const none = window.follow(null, null, T);
  assert.equal(none.id, null);
  assert.deepEqual(none.timing(undefined, T + 60_000), { expired: false, nextAt: null }, "nothing is looked for");
  const own = window.follow("a", active("b"), T);
  assert.equal(own.id, "a");
  assert.equal(own.timing(undefined, T).nextAt, T + 30_000);
  // The same operation keeps its time, also once the row names it.
  for (const same of [window.follow("a", null, T + 20_000), window.follow(null, active("a"), T + 25_000)]) {
    assert.equal(same.id, "a");
    assert.equal(same.timing(undefined, T + 25_000).nextAt, T + 30_000);
  }
  assert.equal(window.follow(null, active("b"), T + 26_000).timing(undefined, T + 26_000).nextAt, T + 56_000);
  window.follow(null, undefined, T + 27_000);
  assert.equal(window.follow("a", null, T + 28_000).timing(undefined, T + 28_000).nextAt, T + 58_000, "followed again, it starts over");
  // Another control's window is its own.
  assert.equal(createOperationLookup().follow("a", null, T + 29_000).timing(undefined, T + 29_000).nextAt, T + 59_000);
});

test("an operation that is never found stops being looked up after 30 seconds, and the control says so then", () => {
  const lookup = createOperationLookup().follow("a", null, T);
  assert.deepEqual(missing(lookup, T), { expired: false, nextAt: T + 30_000, poll: 10_000 });
  assert.deepEqual(missing(lookup, T + 29_999), { expired: false, nextAt: T + 30_000, poll: 10_000 });
  assert.deepEqual(missing(lookup, T + 30_000), { expired: true, nextAt: null, poll: false });
});

test("a missing operation is no alert while the row has an active one, though its lookup ends all the same", () => {
  const lookup = createOperationLookup().follow("a", active("b"), T);
  assert.deepEqual(missing(lookup, T + 29_999), { expired: false, nextAt: T + 30_000, poll: 10_000 });
  assert.deepEqual(missing(lookup, T + 30_000), { expired: false, nextAt: null, poll: false });
});

test("a found operation is looked up at the status safety interval until it ends, however long it takes", () => {
  const lookup = createOperationLookup().follow("a", null, T);
  const later = T + 10 * 60_000;
  for (const state of ["requested", "dispatching", "observing"]) assert.equal(lookup.pollDelay({ state }, true, 0, later), 10_000, state);
  assert.equal(lookup.pollDelay(pending, true, 3, later), 30_000, "it backs off with the status poll");
  assert.equal(lookup.pollDelay(pending, false, 0, later), false, "a hidden control does not poll");
  for (const ended of ENDED) assert.equal(lookup.pollDelay(ended, true, 0, T), false, ended.state);
  for (const read of [pending, ...ENDED]) assert.deepEqual(lookup.timing(read, later), { expired: false, nextAt: null });
  // The record is gone again: the time it was found in is not given back.
  assert.deepEqual(missing(lookup, later), { expired: true, nextAt: null, poll: false });
});

test("Refresh starts the time over at once, also for what the last render left behind", () => {
  const window = createOperationLookup();
  const lookup = window.follow("a", null, T);
  const pressed = T + 40_000;
  assert.equal(lookup.timing(undefined, pressed).expired, true);
  lookup.restart(pressed);
  assert.deepEqual(missing(lookup, pressed), { expired: false, nextAt: pressed + 30_000, poll: 10_000 });
  assert.equal(window.follow("a", null, pressed + 1).timing(undefined, pressed + 1).nextAt, pressed + 30_000);
});

test("a Refresh left behind by an earlier render starts that render's operation over, so the next one followed gets its whole time", () => {
  for (const earlierId of ["a", null]) {
    const window = createOperationLookup();
    const earlier = window.follow(earlierId, null, T);
    window.follow("b", null, T + 1_000);
    assert.equal(earlier.id, earlierId);
    earlier.restart(T + 2_000);
    assert.equal(window.follow("b", null, T + 3_000).timing(undefined, T + 3_000).nextAt, T + 33_000, String(earlierId));
  }
  // An earlier render that is asked again reads when the wait now running began.
  const window = createOperationLookup();
  const earlier = window.follow("a", null, T);
  window.follow("b", null, T + 1_000);
  assert.deepEqual(missing(earlier, T + 30_500), { expired: false, nextAt: T + 31_000, poll: 10_000 });
});

test("a refused operation read takes the conversation's earlier status away, and no other failure does", async () => {
  const client = new QueryClient(), key = ["status"], status = { row: { agentId: "a" } };
  const refusal = Object.assign(new Error("denied"), { requestId: "request", userMessage: "denied", code: "access_denied" });
  const failure = new Error("disconnected");
  client.setQueryData(key, status);
  assert.deepEqual(await readFollowed(client, key, async () => ({ operation: active("a") })), { operation: active("a") });
  await assert.rejects(readFollowed(client, key, async () => { throw failure; }), error => error === failure);
  assert.equal(client.getQueryData(key), status);
  assert.deepEqual(await readFollowed(client, key, async () => { throw refusal; }), { operation: null });
  assert.deepEqual(client.getQueryData(key), { denied: true });
  client.clear();
});

test("a status read under way when an operation is refused shows nothing, and the read after it decides", async t => {
  const scope = cleanupScope(t), key = ["status"], refusal = Object.assign(new Error("denied"),
    { requestId: "request", userMessage: "denied", code: "access_denied" });
  for (const later of [{ row: { agentId: "a" }, read: "later" }, { denied: true }]) {
    const client = new QueryClient(), shown = [], earlier = gate(scope);
    let overtaken;
    scope.defer(() => client.clear());
    const reads = [() => overtaken = earlier.pass().then(() => ({ row: { agentId: "a" }, read: "earlier" })), async () => later];
    const observer = new QueryObserver(client, { queryKey: key, queryFn: () => reads.shift()(), retry: false });
    scope.defer(observer.subscribe(({ data }) => { if (data) shown.push(data); }));
    await earlier.reached;
    assert.deepEqual(await readFollowed(client, key, async () => { throw refusal; }), { operation: null });
    earlier.release();
    await overtaken;
    assert.deepEqual([shown[0], client.getQueryData(key), shown.some(({ read }) => read === "earlier")], [{ denied: true }, later, false]);
  }
});
