import { test } from "node:test";
import { causeChain } from "../shared/causes.ts";
import { assertSame } from "./support/same.ts";

test("a cause chain is the value and then each cause while the one before it is an error", () => {
  const root = new RangeError("root");
  const middle = new Error("middle", { cause: root });
  const top = new TypeError("top", { cause: middle });
  assertSame(causeChain(top), [top, middle, root]);
  const counted = new Error("read failed", { cause: 42 });
  assertSame(causeChain(counted), [counted, 42], "a value that is not an error ends it");
  assertSame(causeChain("not an error"), ["not an error"], "a thrown value that is not an error is the whole chain");
  assertSame(causeChain(undefined), [undefined], "even when it is nothing at all");
  const missing = new Error("no cause", { cause: undefined }), empty = new Error("null cause", { cause: null });
  assertSame(causeChain(missing), [missing], "a missing cause ends it");
  assertSame(causeChain(empty), [empty]);
});

test("a cause chain that loops ends before the first cause it already holds", () => {
  const first = new Error("first"), second = new Error("second", { cause: first });
  Object.assign(first, { cause: second });
  assertSame(causeChain(first), [first, second]);
});

test("a limited cause chain stops at its limit without reading a further cause", () => {
  const read = [];
  const level = (name, cause) => {
    const error = new Error(name);
    Object.defineProperty(error, "cause", { get: () => { read.push(name); return cause; } });
    return error;
  };
  const d = level("d", undefined), c = level("c", d), b = level("b", c), a = level("a", b);
  assertSame(causeChain(a, 2), [a, b]);
  assertSame(read, ["a"], "the cause of the last entry is never read");
});
