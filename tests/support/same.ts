import assert from "node:assert/strict";

// Deep equality in which an error is the very object, not one that reads
// alike: a test that expects one failure cannot pass on another with the same
// name and message. Each distinct error is shown by its order of first
// appearance (expected first) and its text, so a mismatch still reads plainly.
export function assertSame(actual: unknown, expected: unknown, message?: string) {
  const ids = new Map<Error, number>();
  const mark = (value: unknown): unknown => {
    if (value instanceof Error) {
      const id = ids.get(value) ?? ids.size + 1;
      ids.set(value, id);
      return `error #${id}: ${String(value)}`;
    }
    if (Array.isArray(value)) return value.map(mark);
    if (typeof value === "object" && value !== null && Object.getPrototypeOf(value) === Object.prototype)
      return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, mark(entry)]));
    return value;
  };
  const wanted = mark(expected);
  assert.deepStrictEqual(mark(actual), wanted, message);
}
