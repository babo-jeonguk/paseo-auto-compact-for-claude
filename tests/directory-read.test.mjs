import assert from "node:assert/strict";
import { test } from "node:test";
import { directoryRead } from "../client/directory-read.ts";

const entry = (id, workspaceId = "w") => ({ agent: { id, workspaceId } });
const change = ({ kind, ...rest }) => [kind, rest.agentId ?? `${rest.agent.id}@${rest.agent.workspaceId}`];
const pills = (result, registered) => [...result.pillChanges(registered)].map(change);

test("a complete read removes what no page listed, then applies each conversation once, as last listed", () => {
  const read = directoryRead([entry("a"), entry("b")], new Map());
  read.addPage([entry("c"), entry("a", "moved")]);
  const result = read.finish("complete");
  assert.deepEqual(pills(result, ["gone", "a", "lost"]),
    [["remove", "gone"], ["remove", "lost"], ["reconcile", "a@moved"], ["reconcile", "b@w"], ["reconcile", "c@w"]]);
  assert.deepEqual([...result.statusIds(["gone", "a", "other"])], ["gone", "a", "other"], "an absent conversation's views read again too");
  assert.equal(result.confirmsHost, true);
});

test("a partial snapshot changes no pill and speaks only for the conversations it listed", () => {
  const result = directoryRead([entry("a"), entry("new")], new Map()).finish("partial");
  assert.deepEqual(pills(result, ["a", "gone"]), []);
  assert.deepEqual([...result.statusIds(["gone", "a"])], ["a"]);
  assert.equal(result.confirmsHost, false);
});

test("a plain list changes pills and tells no view; an empty snapshot is still a snapshot", () => {
  const plain = directoryRead(undefined, new Map());
  plain.addPage([entry("a")]);
  const listed = plain.finish("complete");
  assert.deepEqual(pills(listed, ["gone"]), [["remove", "gone"], ["reconcile", "a@w"]]);
  assert.deepEqual([[...listed.statusIds(["a", "gone"])], listed.confirmsHost], [[], false]);
  const empty = directoryRead([], undefined).finish("complete");
  assert.deepEqual([pills(empty, ["gone"]), [...empty.statusIds(["gone"])], empty.confirmsHost], [[["remove", "gone"]], ["gone"], true]);
});

test("a conversation with a live update waiting is left to that update, as of each step", () => {
  const live = new Map([["waiting", {}]]);
  const read = directoryRead([entry("waiting"), entry("a"), entry("b"), entry("done")], live);
  live.set("done", {});
  const result = read.finish("complete");
  live.delete("done");
  const changes = result.pillChanges(["gone", "lost", "a"])[Symbol.iterator]();
  assert.deepEqual(change(changes.next().value), ["remove", "gone"]);
  // Applying one change can bring updates for the conversations after it.
  live.set("lost", {}).set("a", {});
  assert.deepEqual(change(changes.next().value), ["reconcile", "b@w"]);
  // The rest was not applied: what the read covered does not change.
  live.delete("a");
  assert.deepEqual([...result.statusIds(["waiting", "lost", "a", "gone"])], ["a", "gone"]);
  assert.equal(result.confirmsHost, true);
});
