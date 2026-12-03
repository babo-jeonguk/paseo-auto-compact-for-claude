import assert from "node:assert/strict";
import { test } from "node:test";
import { saveSetting } from "../client/settings-save.ts";
import { changes } from "./support/changes.ts";
import { held } from "./support/gate.ts";
import { cleanupScope } from "./support/scope.ts";
import { assertSame } from "./support/same.ts";
import { drainer } from "./support/drained.ts";

// The steps a Settings control hands saveSetting, recorded in order, with a
// save the test settles, held through the test's scope.
function control(t, steps = {}) {
  const signal = changes();
  const seen = [], reports = [];
  const save = held(cleanupScope(t));
  const record = step => { seen.push(step); signal.changed(); };
  const report = (subject, error) => { reports.push({ subject, error }); signal.changed(); };
  return {
    seen, reports, save, signal, report,
    steps: {
      save: () => { record("save"); return save.promise; },
      saving: on => record(on ? "saving" : "saved or refused"),
      saved: () => record("saved"),
      refused: () => record("refused"),
      ...steps,
    },
  };
}

test("a setting the host saves ends saving, then tells the control it was saved", async (t) => {
  const setting = control(t);
  saveSetting(setting.steps, setting.report);
  assert.deepEqual(setting.seen, ["saving", "save"]);
  setting.save.resolve(true);
  await setting.signal.until(() => setting.seen.length === 4);
  assert.deepEqual(setting.seen, ["saving", "save", "saved or refused", "saved"]);
  assertSame(setting.reports, []);
});

test("a setting the host refuses ends saving, then tells the control it was refused", async (t) => {
  const setting = control(t);
  saveSetting(setting.steps, setting.report);
  setting.save.resolve(false);
  await setting.signal.until(() => setting.seen.length === 4);
  assert.deepEqual(setting.seen, ["saving", "save", "saved or refused", "refused"]);
  assertSame(setting.reports, []);
});

test("a switch that keeps no saving state of its own is told only that it was saved", async (t) => {
  const drained = drainer();
  const refused = control(t), saved = control(t);
  for (const setting of [refused, saved]) {
    saveSetting({ save: setting.steps.save, saved: setting.steps.saved }, setting.report);
  }
  refused.save.resolve(false);
  saved.save.resolve(true);
  await drained();
  assert.deepEqual([refused.seen, saved.seen], [["save"], ["save", "saved"]], "Paseo shows a refused save itself");
  assertSame([...refused.reports, ...saved.reports], []);
});

test("a defect after the save reaches the client reporter under the Settings save", async (t) => {
  const broken = new TypeError("toast failed");
  const setting = control(t, { saved: () => { throw broken; } });
  saveSetting(setting.steps, setting.report);
  setting.save.resolve(true);
  await setting.signal.until(() => setting.reports.length === 1);
  assertSame(setting.reports, [{ subject: "settings save", error: broken }]);
  assert.deepEqual(setting.seen, ["saving", "save", "saved or refused"], "saving had already ended");
});
