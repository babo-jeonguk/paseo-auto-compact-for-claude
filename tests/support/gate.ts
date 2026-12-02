import type { CleanupScope } from "./scope";

// A work the test settles when it chooses.
export function held<T>(_scope: CleanupScope) {
  const settle: { resolve: (value: T) => void; reject: (error: unknown) => void } = { resolve: () => {}, reject: () => {} };
  const promise = new Promise<T>((resolve, reject) => { settle.resolve = resolve; settle.reject = reject; });
  return { promise, resolve: (value: T) => settle.resolve(value), reject: (error: unknown) => settle.reject(error) };
}

// A step the code under test waits on, held by the test: `pass` is the step,
// which resolves `reached` and then waits for `release`, so a test waits for the
// code to reach the step instead of guessing when it has.
export function gate(scope: CleanupScope) {
  const reach = held<void>(scope), released = held<void>(scope);
  return { reached: reach.promise, release: () => released.resolve(), pass: async () => { reach.resolve(); await released.promise; } };
}
export type Gate = ReturnType<typeof gate>;
