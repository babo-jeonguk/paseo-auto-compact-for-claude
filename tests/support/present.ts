import assert from "node:assert/strict";

// A value a test needed and did not find, such as a lookup it knew would
// succeed: `what` names the value, `actual` is what the test found instead.
export class ValueMissing extends assert.AssertionError {
  readonly what: string;
  constructor(what: string, actual: unknown) {
    super({ message: `Expected ${what}, found ${String(actual)}`, actual, operator: "present" });
    this.what = what;
  }
}

// Checks that a value the test needs is there, and gives it back narrowed, so
// a test reads it in place instead of asserting it present: `present(rows.get(id),
// "the row of a").status`. A value the test only compares is compared as it is.
export function present<T>(value: T, what: string): NonNullable<T> {
  if (value !== null && value !== undefined) return value;
  throw new ValueMissing(what, value);
}
