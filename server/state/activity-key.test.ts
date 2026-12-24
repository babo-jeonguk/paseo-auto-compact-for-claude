import assert from "node:assert/strict";
import { test } from "node:test";
import { makeActivityKey, staleActivity } from "./activity-key";

test("a key names the launch, the generation and the revision, as stored records hold it", () => {
  assert.equal(makeActivityKey("launch", "generation", 7), "launch:generation:7");
});

test("only a lower revision of the same launch and generation is stale", () => {
  const key = (revision: number, generation = "generation", launch = "launch") => makeActivityKey(launch, generation, revision);
  assert.equal(staleActivity(key(10), key(9)), true, "compared as numbers, not text");
  assert.equal(staleActivity(key(10), key(10)), false);
  assert.equal(staleActivity(key(10), key(11)), false);
  assert.equal(staleActivity(key(10), key(9, "other")), false);
  assert.equal(staleActivity(key(10), key(9, "generation", "other")), false);
  // A generation holding the separator still ends at the last one.
  assert.equal(staleActivity(key(10, "a:b"), key(9, "a:b")), true);
  assert.equal(staleActivity(key(10, "a:b"), key(9, "a:c")), false);
});

test("a missing key, or one without a finite revision, is never stale", () => {
  assert.equal(staleActivity(undefined, "launch:generation:1"), false);
  assert.equal(staleActivity("launch:generation:1", undefined), false);
  assert.equal(staleActivity("launch", "launch"), false);
  assert.equal(staleActivity("launch:generation:1", "launch:generation:x"), false);
  assert.equal(staleActivity("launch:generation:Infinity", "launch:generation:1"), false);
  // An empty revision reads as zero.
  assert.equal(staleActivity("launch:generation:1", "launch:generation:"), true);
});
