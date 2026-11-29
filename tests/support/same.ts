import assert from "node:assert/strict";
import { inspect } from "node:util";

// An expected entry that an instance of `type` matches when each of `fields`
// (symbol keys included) is present on it and the same as its own (by these
// rules, so a field may be another anInstanceOf, such as a cause). For an error the code under test makes
// itself, where there is no object to compare by identity, a test states the
// type and what the error must carry together instead of picking fields out.
class OfType {
  constructor(readonly type: abstract new (...args: never[]) => unknown, readonly fields: Record<PropertyKey, unknown>) {}
}
export const anInstanceOf = (type: abstract new (...args: never[]) => unknown, fields: Record<PropertyKey, unknown> = {}) =>
  new OfType(type, fields);

const isPlain = (value: unknown): value is object =>
  typeof value === "object" && value !== null && Object.getPrototypeOf(value) === Object.prototype;
const keysOf = (value: object) =>
  Reflect.ownKeys(value).filter(key => Object.prototype.propertyIsEnumerable.call(value, key));

// Whether two values are the same for a test, compared as they are, with
// nothing converted first: an error is the very object, an array matches
// element by element, a plain object key by key (symbol keys included), and
// any other value by Object.is; `anInstanceOf(type, fields)` matches by type
// and fields. So no other value, however it reads, can stand in for an
// expected error. An array's hole matches only a hole. An expected
// Map, Set or class instance is refused, whatever the actual value is, so a
// test never gets a comparison this does not make.
function same(actual: unknown, expected: unknown): boolean {
  if (expected instanceof OfType)
    return actual instanceof expected.type && typeof actual === "object" && actual !== null &&
      keysOf(expected.fields).every(key => key in actual && same(Reflect.get(actual, key), Reflect.get(expected.fields, key)));
  if (typeof expected === "object" && expected !== null && !(expected instanceof Error) &&
    !Array.isArray(expected) && !isPlain(expected))
    throw new TypeError(`assertSame compares errors, arrays, plain objects and primitives, not ${inspect(expected)}`);
  if (expected instanceof Error || actual instanceof Error) return actual === expected;
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual) || actual.length !== expected.length) return false;
    for (let index = 0; index < expected.length; index++)
      if (index in actual !== index in expected || !same(actual[index], expected[index])) return false;
    return true;
  }
  if (isPlain(expected)) {
    if (!isPlain(actual)) return false;
    const keys = keysOf(expected), others = keysOf(actual);
    return keys.length === others.length &&
      keys.every(key => others.includes(key) && same(Reflect.get(actual, key), Reflect.get(expected, key)));
  }
  return Object.is(actual, expected);
}

// Asserts that `actual` is the same as `expected`, each error as the very object.
export function assertSame(actual: unknown, expected: unknown, message?: string) {
  if (same(actual, expected)) return;
  throw new assert.AssertionError({ actual, expected, operator: "assertSame",
    message: message ?? `Expected the same values, each error as the very object:\n${inspect(actual)}\nshould be\n${inspect(expected)}` });
}

// The error matcher for `assert.rejects` and `assert.throws`: the failure must
// be the same as `expected` by the rules above, so a test names an error by
// its type and fields (`anInstanceOf`), or, when the test made it, as the very
// object, never by its wording.
export const sameAs = (expected: unknown) => (actual: unknown): true => {
  assertSame(actual, expected);
  return true;
};
