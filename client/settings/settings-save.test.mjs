// One change made on the Settings screen (client/settings/settings-save.ts): what is
// saved for it, against which values and revision, and what follows the save.
import assert from "node:assert/strict";
import { test } from "node:test";
import { changeSetting } from "./settings-save.ts";
import { changes } from "../../tests/support/changes.ts";
import { held } from "../../tests/support/gate.ts";
import { cleanupScope } from "../../tests/support/scope.ts";
import { assertSame } from "../../tests/support/same.ts";
import { drainer } from "../../tests/support/drained.ts";

const VALUES = { enabled: true, threshold: 200_000, idleMinutes: 55, disabledProviders: ["z", "b"] };

// A screen whose saves the test settles. `trace` holds every step in order: the
// saves as sent, and what the screen was told, without the texts it shows.
function screen(t, { values = VALUES, revision = "r1", steps = {} } = {}) {
  const signal = changes();
  const trace = [], reports = [], saves = [];
  const record = step => { trace.push(step); signal.changed(); };
  const settings = Object.freeze({ values: Object.freeze({ ...values, disabledProviders: Object.freeze([...values.disabledProviders]) }),
    revision,
    save(next, against) {
      assert.equal(this, settings, "the host's save is called on the settings it belongs to");
      const save = held(cleanupScope(t));
      saves.push(save);
      record({ save: next, against });
      return save.promise;
    } });
  const editor = { setSaving: on => record({ saving: on }), setEditing: on => record({ editing: on }),
    setError: () => record("refusal shown"), ...steps.editor };
  const toast = { show: (_text, { variant }) => record({ toast: variant }), ...steps.toast };
  const report = (subject, error) => { reports.push({ subject, error }); signal.changed(); };
  return { trace, reports, saves, settings,
    change: change => changeSetting(settings, "label" in change && change.key !== "provider" ? { ...change, editor } : change, toast, report),
    until: length => signal.until(() => trace.length === length),
    reported: () => signal.until(() => reports.length > 0) };
}
const threshold = value => ({ key: "threshold", value, label: "Token threshold" });
const provider = (id, value) => ({ key: "provider", id, label: `Claude ${id}`, value });

test("a change saves the values and revision of its own render, once, with only that setting changed", async (t) => {
  const cases = [
    [{ key: "enabled", value: false }, { enabled: false }],
    [{ key: "enabled", value: true }, {}],
    [threshold(1_500_000), { threshold: 1_500_000 }],
    [{ key: "idleMinutes", value: 7, label: "Idle delay" }, { idleMinutes: 7 }],
  ];
  for (const [change, changed] of cases) {
    const at = screen(t);
    at.change(change);
    assert.deepEqual(at.trace.filter(step => step.save), [{ save: { ...VALUES, ...changed }, against: "r1" }], change.key);
  }
  // A second change does not wait for the first of the same render.
  const twice = screen(t);
  twice.change(threshold(5));
  twice.change({ key: "enabled", value: false });
  assert.deepEqual(twice.trace.filter(step => step.save), [{ save: { ...VALUES, threshold: 5 }, against: "r1" },
    { save: { ...VALUES, enabled: false }, against: "r1" }]);
  // A control of an earlier render still saves against what it showed, and the
  // host's refusal is not answered with another try.
  const drained = drainer();
  const earlier = screen(t), later = screen(t, { revision: "r2", values: { ...VALUES, idleMinutes: 9 } });
  later.change(threshold(5));
  earlier.change(threshold(6));
  earlier.saves[0].resolve(false);
  await drained();
  assert.deepEqual([earlier, later].map(({ trace }) => trace.filter(step => step.save)), [
    [{ save: { ...VALUES, threshold: 6 }, against: "r1" }],
    [{ save: { ...VALUES, idleMinutes: 9, threshold: 5 }, against: "r2" }]]);
});

test("a provider switched on leaves the off list as it was without it; one switched off joins it, sorted", (t) => {
  const off = ["z", "b", "Z", "gone", "b"];
  const cases = [
    ["on", provider("b", true), ["z", "Z", "gone"]],
    ["on already", provider("a", true), off],
    ["off", provider("a", false), ["Z", "a", "b", "b", "gone", "z"]],
    ["off already", provider("b", false), ["Z", "b", "gone", "z"]],
  ];
  for (const [name, change, expected] of cases) {
    const at = screen(t, { values: { ...VALUES, disabledProviders: off } });
    at.change(change);
    assert.deepEqual(at.trace, [{ save: { ...VALUES, disabledProviders: expected }, against: "r1" }], name);
  }
});

test("a number field shows it is saving until the host answers, then closes with a notice or stays open with the refusal", async (t) => {
  const drained = drainer();
  for (const change of [threshold(5), { key: "idleMinutes", value: 5, label: "Idle delay" }]) {
    const sent = [{ saving: true }, { save: { ...VALUES, [change.key]: 5 }, against: "r1" }];
    const saved = screen(t), refused = screen(t);
    for (const at of [saved, refused]) {
      at.change(change);
      assert.deepEqual(at.trace, sent, "sent in the gesture's own step");
    }
    await drained();
    for (const at of [saved, refused]) assert.deepEqual(at.trace, sent, "nothing more until the host answers");
    saved.saves[0].resolve(true);
    refused.saves[0].resolve(false);
    await saved.until(5);
    await refused.until(4);
    assert.deepEqual(saved.trace, [...sent, { saving: false }, { editing: false }, { toast: "success" }]);
    assert.deepEqual(refused.trace, [...sent, { saving: false }, "refusal shown"]);
    assertSame([...saved.reports, ...refused.reports], []);
  }
});

test("a switch gives a notice once it is saved and nothing when it is refused", async (t) => {
  const drained = drainer();
  for (const change of [{ key: "enabled", value: false }, { key: "enabled", value: true }, provider("a", true), provider("a", false)]) {
    const saved = screen(t), refused = screen(t);
    for (const at of [saved, refused]) at.change(change);
    await drained();
    assert.deepEqual([saved, refused].map(at => at.trace.length), [1, 1], "nothing more until the host answers");
    saved.saves[0].resolve(true);
    refused.saves[0].resolve(false);
    await drained();
    assert.deepEqual([saved, refused].map(at => at.trace.slice(1)), [[{ toast: "success" }], []], "Paseo shows a refused save itself");
    assertSame([...saved.reports, ...refused.reports], []);
  }
});

test("a defect in what surrounds the save reaches the client reporter once, and the steps after it do not run", async (t) => {
  const broken = new TypeError("broken");
  const fail = () => { throw broken; };
  const cases = [
    [{ toast: { show: fail } }, true, [{ saving: true }, "save", { saving: false }, { editing: false }]],
    [{ editor: { setError: fail } }, false, [{ saving: true }, "save", { saving: false }]],
    [{ editor: { setSaving: fail } }, null, []],
  ];
  for (const [steps, answer, expected] of cases) {
    const at = screen(t, { steps });
    at.change(threshold(5));
    if (answer !== null) at.saves[0].resolve(answer);
    await at.reported();
    assert.deepEqual(at.trace.map(step => step.save ? "save" : step), expected);
    assertSame(at.reports, [{ subject: "settings save", error: broken }]);
  }
});
