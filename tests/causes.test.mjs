import assert from "node:assert/strict";
import { test } from "node:test";
import { causeChain } from "../shared/causes.ts";

test("a cause chain is the value and then each cause while the one before it is an error", () => {
  const root = new RangeError("root");
  const middle = new Error("middle", { cause: root });
  const top = new TypeError("top", { cause: middle });
  assert.deepEqual(causeChain(top), [top, middle, root]);
  assert.deepEqual(causeChain(new Error("read failed", { cause: 42 })).slice(1), [42], "a value that is not an error ends it");
  assert.deepEqual(causeChain("not an error"), ["not an error"], "a thrown value that is not an error is the whole chain");
  assert.deepEqual(causeChain(undefined), [undefined], "even when it is nothing at all");
  assert.deepEqual(causeChain(new Error("no cause", { cause: undefined })).length, 1, "a missing cause ends it");
  assert.deepEqual(causeChain(new Error("null cause", { cause: null })).length, 1);
});

test("a cause chain that loops ends before the first cause it already holds", () => {
  const first = new Error("first"), second = new Error("second", { cause: first });
  Object.assign(first, { cause: second });
  assert.deepEqual(causeChain(first), [first, second]);
});

test("a limited cause chain stops at its limit without reading a further cause", () => {
  const read = [];
  const level = (name, cause) => {
    const error = new Error(name);
    Object.defineProperty(error, "cause", { get: () => { read.push(name); return cause; } });
    return error;
  };
  const chain = level("a", level("b", level("c", level("d", undefined))));
  assert.deepEqual(causeChain(chain, 2).map(error => error.message), ["a", "b"]);
  assert.deepEqual(read, ["a"], "the cause of the last entry is never read");
});
