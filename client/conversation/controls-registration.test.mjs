import assert from "node:assert/strict";
import { test } from "node:test";
import { QueryClient } from "@tanstack/react-query";
import { hostCall } from "./command-callbacks.ts";
import { registerControls } from "./controls-registration.ts";

test("closing and reopening isolate status and notices from commands still finishing", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity } } });
  const shown = [], reported = [], tracked = [], removed = [];
  const toast = { show: text => shown.push(text), error: text => shown.push(text) };
  const started = { row: { agentId: "a", status: "scheduled" } };
  const completed = { operationId: "manual", status: "completed", reason: "completed" };
  const register = (id, status, removing = () => {}) => {
    let own;
    const pill = registerControls(id, given => {
      own = given;
      return { remove() { removing(); removed.push(id); } };
    });
    const key = own.statusKey("host", "a");
    client.setQueryData(key, status);
    return { key, pill, own };
  };
  const commands = own => own.commands({
    queryClient: client, hostId: "host", agentId: "a", toast,
    report: (subject, error) => reported.push([subject, error]),
    setCompactOperationId: value => tracked.push([own.id, value]),
    setConfirmRevision: () => {},
  });
  const refusal = { kind: "toggle", started, result: { changed: false, refusal: "conversation_closed", row: null } };
  const old = register("old", started, () => previous.succeeded(refusal));
  const previous = commands(old.own);
  const failure = new Error("RPC failed");
  const late = Promise.resolve().then(async () => {
    previous.succeeded({ kind: "skip", started, result: { changed: true, row: null } });
    previous.succeeded(refusal);
    await hostCall(async () => { throw failure; }).catch(error => previous.failed(error, "compact"));
    previous.completed(completed, "manual");
  });
  old.pill.remove();
  const history = { row: null, closedHistory: { last: null } };
  const closed = register("closed", history);
  closed.pill.remove();
  const current = register("reopened", started);
  await late;
  assert.deepEqual(removed, ["old", "closed"]);
  assert.deepEqual(shown, []);
  assert.deepEqual(reported, [["conversation controls", failure]]);
  assert.deepEqual(tracked, [["old", null]]);
  assert.equal(client.getQueryData(closed.key), history);
  assert.equal(client.getQueryData(current.key), started);
  const active = commands(current.own);
  active.completed(completed, "manual");
  active.succeeded({ kind: "skip", started, result: { changed: true, row: null } });
  assert.deepEqual(shown, ["Conversation compacted", "Skipped this schedule"]);
  assert.deepEqual(client.getQueryData(current.key), { row: null });
  current.pill.remove();
  client.clear();
});
