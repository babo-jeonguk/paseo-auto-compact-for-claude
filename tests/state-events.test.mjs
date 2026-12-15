import assert from "node:assert/strict";
import { test } from "node:test";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { changedQueries, refetchChanged, stateChangeHandler } from "../client/state-events.ts";
import { changes } from "./support/changes.ts";
import { assertSame } from "./support/same.ts";
import { waitAll } from '../server/group.ts';
import { cleanupScope } from "./support/scope.ts";
import { gate, held } from "./support/gate.ts";
import { listKey } from "../client/format.ts";
import { operationKey, sessionKey } from "../client/session-state.ts";
import { stateChangedSubscription } from "../shared/rpc.ts";

const event = agentId => stateChangedSubscription.event.parse({ agentId, revision: 1 });

test("a conversation's surface reads again what a change to it or to everything touches, and nothing for another", () => {
  const view = { hostId: "h", agentId: "a" };
  // Each subscription, including one made again after a reconnect, starts with
  // a change to everything: the host replays nothing missed meanwhile.
  assert.deepEqual(changedQueries(event(null), view), { queryKey: sessionKey("h", "a") });
  assert.deepEqual(changedQueries(event("a"), view), { queryKey: sessionKey("h", "a") });
  assert.equal(changedQueries(event("b"), view), null);
});

test("reading a conversation's status again also reads the operation it tracks, and no other conversation's", () => {
  const prefix = sessionKey("h", "a");
  assert.deepEqual(operationKey("h", "a", "op").slice(0, prefix.length), [...prefix]);
  assert.notDeepEqual(operationKey("h", "b", "op").slice(0, prefix.length), [...prefix]);
  assert.notDeepEqual(sessionKey("h", "b").slice(0, prefix.length), [...prefix]);
});

test("the conversation list reads again for any change, without reading each conversation's status", () => {
  const view = { hostId: "h" };
  for (const agentId of [null, "a", "b"])
    assert.deepEqual(changedQueries(event(agentId), view), { queryKey: listKey("h"), exact: true });
});

test("a change heard while a screen's first read is in flight reads again after it, instead of keeping that read", async (t) => {
  const scope = cleanupScope(t);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  scope.defer(() => client.clear());
  let reads = 0;
  const firstRead = gate(scope);
  // The first read captures the state from before the change and answers after the change's event.
  const queryFn = async () => {
    reads++;
    if (reads > 1) return "after the change";
    await firstRead.pass();
    return "before the change";
  };
  const observer = new QueryObserver(client, { queryKey: listKey("h"), queryFn });
  scope.defer(observer.subscribe(() => {}));
  await firstRead.reached;
  const refreshed = refetchChanged(client, changedQueries(event(null), { hostId: "h" }));
  firstRead.release();
  await refreshed;
  assert.equal(reads, 2);
  assert.equal(client.getQueryData(listKey("h")), "after the change");
});

test("several changes heard during one read lead to one more read after it, not one each", async (t) => {
  const scope = cleanupScope(t);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  scope.defer(() => client.clear());
  let reads = 0;
  const secondRead = gate(scope);
  const queryFn = async () => {
    reads++;
    if (reads !== 2) return `read ${reads}`;
    await secondRead.pass();
    return "read 2";
  };
  const observer = new QueryObserver(client, { queryKey: listKey("h"), queryFn });
  const first = new Promise(resolve => { scope.defer(observer.subscribe(result => { if (result.data) resolve(); })); });
  await first;
  const view = { hostId: "h" };
  const refreshes = [refetchChanged(client, changedQueries(event("a"), view))];
  await secondRead.reached;
  // The plugin's request cannot be stopped once sent, so the reads must not overlap.
  for (const agentId of ["a", "b", null]) refreshes.push(refetchChanged(client, changedQueries(event(agentId), view)));
  secondRead.release();
  await waitAll(refreshes);
  assert.equal(reads, 3);
  assert.equal(client.getQueryData(listKey("h")), "read 3");
});

// Without its own wait, the operation's read would wait for the held status
// read, which only the operation's read releases; the runner's bound ends that.
test("a change reads each of a conversation's queries again when its own read ends, not when another's does", async (t) => {
  const scope = cleanupScope(t);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  scope.defer(() => client.clear());
  const order = [];
  let statusReads = 0, operationReads = 0;
  const slowStatus = held(scope);
  const statusFn = () => {
    statusReads++;
    order.push(`status ${statusReads}`);
    if (statusReads !== 2) return Promise.resolve(`status ${statusReads}`);
    return slowStatus.promise;
  };
  const operationFn = () => {
    operationReads++;
    order.push(`operation ${operationReads}`);
    // The operation read after the change ends the slow status read.
    if (operationReads === 2) slowStatus.resolve("status 2");
    return Promise.resolve(`operation ${operationReads}`);
  };
  const mounted = (queryKey, queryFn) => {
    const observer = new QueryObserver(client, { queryKey, queryFn });
    return new Promise(resolve => { scope.defer(observer.subscribe(result => { if (result.data) resolve(observer); })); });
  };
  const status = await mounted(sessionKey("h", "a"), statusFn);
  await mounted(operationKey("h", "a", "op"), operationFn);
  // A slow status read is in flight when the operation's result is saved.
  const slow = status.refetch();
  assert.equal(client.isFetching({ queryKey: sessionKey("h", "a"), exact: true }), 1);
  await refetchChanged(client, changedQueries(event("a"), { hostId: "h", agentId: "a" }));
  await slow;
  assert.deepEqual(order, ["status 1", "operation 1", "status 2", "operation 2", "status 3"]);
});

// A query client that finds the conversation's status and whose reading again
// rejects: the rejection the handler's own refetch work can meet. (A query's
// own failed read does not reject here; the query shows it.) `lookups` counts
// the queries the handler looked up, which it does at once, in the call.
const failingClient = failure => {
  const calls = { invalidations: 0, lookups: 0 };
  const cache = { findAll: () => { calls.lookups++; return [{ queryKey: sessionKey("h", "a") }]; }, subscribe: () => () => {} };
  return { calls, client: { getQueryCache: () => cache, isFetching: () => 0,
    invalidateQueries: async () => { calls.invalidations++; throw failure; } } };
};

test("a change whose reading again rejects reaches the client's reporter as a state-changes failure", async () => {
  const failure = new Error("read again failed");
  const { client } = failingClient(failure);
  const reported = changes(), reports = [];
  const handle = stateChangeHandler(client, { hostId: "h", agentId: "a" }, (subject, error) => {
    reports.push([subject, error]);
    reported.changed();
  });
  handle(event("a"));
  await reported.until(() => reports.length > 0);
  assertSame(reports, [["state changes", failure]]);
});

test("a change to another conversation reads nothing again and reports nothing", () => {
  const { client, calls } = failingClient(new Error("not read"));
  const reports = [];
  stateChangeHandler(client, { hostId: "h", agentId: "a" }, (subject, error) => reports.push([subject, error]))(event("b"));
  // A change it took for this conversation would have looked its queries up
  // already, within the call.
  assert.deepEqual([calls.lookups, calls.invalidations, reports], [0, 0, []]);
});
