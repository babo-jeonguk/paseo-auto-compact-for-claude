import assert from "node:assert/strict";
import { test } from "node:test";
import { createCommandView, pinnedCommand } from "./command-view";

test("a current history page without the command withdraws the boundary an earlier page proved, not whose turn it was", () => {
  const view = createCommandView("operation");
  view.timeline({ type: "rewind" }, true);
  const { epoch } = view.read();
  const page = pinnedCommand([
    { turnId: "turn", item: { type: "user_message", clientMessageId: "operation" } },
    { turnId: "turn", item: { type: "compaction", status: "completed", trigger: "manual" } },
  ], "operation");
  assert.equal(view.acceptHistory(epoch, page), true);
  assert.deepEqual(view.read(), { epoch, turnId: "turn", boundary: true, failed: false });
  assert.deepEqual(view.read(), { epoch, turnId: "turn", boundary: true, failed: false }, "reading changes no proof");
  assert.equal(view.acceptHistory(epoch, pinnedCommand([], "operation")), true);
  assert.deepEqual(view.read(), { epoch, turnId: null, boundary: false, failed: false });
  assert.equal(view.ended({ turnId: "turn", outcome: { kind: "canceled", reason: "Canceled by host" } }), true,
    "the turn is still the command's");
  assert.equal(view.read().failed, true);
});
