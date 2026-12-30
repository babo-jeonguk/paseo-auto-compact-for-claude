import assert from "node:assert/strict";
import { test } from "node:test";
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
