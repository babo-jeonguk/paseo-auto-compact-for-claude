import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { dataLayout, paseoHome } from "./data-layout";

test("Paseo's home is PASEO_HOME, or .paseo in the user's home when it is unset or empty", () => {
  assert.equal(paseoHome("/srv/paseo", "/home/u"), "/srv/paseo");
  assert.equal(paseoHome(undefined, "/home/u"), join("/home/u", ".paseo"));
  assert.equal(paseoHome("", "/home/u"), join("/home/u", ".paseo"));
});

test("the plugin keeps its state file and its observer folders in one data folder under Paseo's home", () => {
  const data = join("/srv/paseo", "plugin-data", "auto-compact-for-claude");
  assert.deepEqual(dataLayout("/srv/paseo"), { state: join(data, "state.json"), observers: join(data, "observers") });
});
