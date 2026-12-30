import assert from "node:assert/strict";
import { test } from "node:test";
import { QueryClient } from "@tanstack/react-query";
import { sessionKey } from "../sync/query-keys.ts";
import { createCommandCallbacks, hostCall } from "./command-callbacks.ts";
import { createControlsRegistration } from "./controls-registration.ts";

test("removal silences outstanding notices before the host removes the pill", async () => {
  const shown = [];
  const toast = {
    show: (message, options) => shown.push([message, options]),
    error: message => shown.push([message]),
  };
  const old = createControlsRegistration("old");
  const pending = old.notices(toast);
  const success = { variant: "success" };
  pending.show("before", success);
  const late = Promise.resolve().then(() => {
    pending.show("late success", success);
    pending.error("late failure");
  });
  const pill = old.removing(() => {
    pending.error("during removal");
    shown.push(["removed"]);
  });
  pill.remove();
  const next = createControlsRegistration("next");
  next.notices(toast).error("current");
  await late;
  assert.deepEqual(shown, [["before", success], ["removed"], ["current"]]);
});

test("reopening a conversation isolates its cache and notices from commands still finishing", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity } } });
  const shown = [], reported = [], tracked = [];
  const toast = { show: text => shown.push(text), error: text => shown.push(text) };
  const started = { row: { agentId: "a", status: "scheduled" } };
  const register = id => {
    const registration = createControlsRegistration(id);
    const key = sessionKey("host", "a", registration.id);
    client.setQueryData(key, started);
    const callbacks = createCommandCallbacks({
      notices: registration.notices(toast),
      setStatus: update => client.setQueryData(key, update),
      report: (subject, error) => reported.push([subject, error]),
      setCompactOperationId: value => tracked.push([id, value]),
      setConfirmRevision: () => {},
    });
    return { key, callbacks, pill: registration.removing(() => {}) };
  };
  const old = register("old");
  const failure = new Error("RPC failed");
  const completed = { operationId: "manual", status: "completed", reason: "completed" };
  const late = Promise.resolve().then(async () => {
    old.callbacks.succeeded({ kind: "skip", started, result: { changed: true, row: null } });
    old.callbacks.succeeded({ kind: "toggle", started, result: { changed: false, refusal: "conversation_closed", row: null } });
    await hostCall(async () => { throw failure; }).catch(error => old.callbacks.failed(error, "compact"));
    old.callbacks.completed(completed, "manual");
  });
  old.pill.remove();
  const closedKey = sessionKey("host", "a", "closed");
  const history = { row: null, closedHistory: { last: null } };
  client.setQueryData(closedKey, history);
  const current = register("reopened");
  await late;
  assert.deepEqual(shown, []);
  assert.deepEqual(reported, [["conversation controls", failure]]);
  assert.deepEqual(tracked, [["old", null]]);
  assert.deepEqual(client.getQueryData(old.key), { row: null });
  assert.equal(client.getQueryData(closedKey), history);
  assert.equal(client.getQueryData(current.key), started);
  current.callbacks.completed(completed, "manual");
  assert.deepEqual(shown, ["Conversation compacted"]);
  current.pill.remove();
  client.clear();
});
