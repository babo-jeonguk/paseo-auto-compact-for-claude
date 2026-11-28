import assert from "node:assert/strict";
import { inspect } from "node:util";

const isPlain = (value: unknown): value is object =>
  typeof value === "object" && value !== null && Object.getPrototypeOf(value) === Object.prototype;
const keysOf = (value: object) =>
  Reflect.ownKeys(value).filter(key => Object.prototype.propertyIsEnumerable.call(value, key));

// Whether two values are the same for a test, compared as they are, with
// nothing converted first: an error is the very object, an array matches
// element by element, a plain object key by key (symbol keys included), and
// any other value by Object.is. So no other value, however it reads, can stand
// in for an expected error. An expected Map, Set or class instance is refused,
// so a test never gets a comparison this does not make.
function same(actual: unknown, expected: unknown): boolean {
  if (expected instanceof Error || actual instanceof Error) return actual === expected;
  if (Array.isArray(expected))
    return Array.isArray(actual) && actual.length === expected.length &&
      expected.every((entry, index) => same(actual[index], entry));
  if (isPlain(expected)) {
    if (!isPlain(actual)) return false;
    const keys = keysOf(expected), others = keysOf(actual);
    return keys.length === others.length &&
      keys.every(key => others.includes(key) && same(Reflect.get(actual, key), Reflect.get(expected, key)));
  }
  if (typeof expected === "object" && expected !== null)
    throw new TypeError(`assertSame compares errors, arrays, plain objects and primitives, not ${inspect(expected)}`);
  return Object.is(actual, expected);
}

// Asserts that `actual` is the same as `expected`, each error as the very object.
export function assertSame(actual: unknown, expected: unknown, message?: string) {
  if (same(actual, expected)) return;
  throw new assert.AssertionError({ actual, expected, operator: "assertSame",
    message: message ?? `Expected the same values, each error as the very object:\n${inspect(actual)}\nshould be\n${inspect(expected)}` });
}
