
// The rejection a step still held when its owner ends is settled with: the
// unit-test cleanup scope's TestEndedHolding and the run's RunEndedHolding
// extend it, so a work can tell its owner's end by type.
export class EndedHolding extends Error {
  override readonly name: string = "EndedHolding";
}

// What holds a step: a unit test's cleanup scope (tests/support/scope.ts) or
// the harness's run (tests/simulation/scope.mjs). When it ends while the step
// is still held, it calls `end` with its one EndedHolding.
export interface Hold {
  hold(end: (ended: EndedHolding) => void): void;
}

// The one place a promise hands its resolver out, so a held step and a wait
// for a change each have one implementation: what settles the promise is given
// to whoever holds it.
export function settleable<T>() {
  const settle: { resolve: (value: T) => void; reject: (error: unknown) => void } = { resolve: () => {}, reject: () => {} };
  const promise = new Promise<T>((resolve, reject) => { settle.resolve = resolve; settle.reject = reject; });
  return { promise, ...settle };
}

// A work the test settles when it chooses, with a value or a rejection. It is
// held through `scope`, the test's cleanup scope or the run: when that ends
// while still holding it, it rejects it with its end (an EndedHolding),
// so the code under test waiting on it takes its failure path, and a release
// waiting on that code does not wait for the runner's bound. A step the test
// settled is left as it is.
export function held<T>(scope: Hold) {
  const step = settleable<T>();
  let settled = false;
  scope.hold((ended: EndedHolding) => {
    if (settled) return;
    settled = true;
    // Nothing may be awaiting the step, so the end's own rejection is marked
    // handled here; that one error only, by identity.
    step.promise.catch((error: unknown) => { if (error !== ended) throw error; });
    step.reject(ended);
  });
  return {
    promise: step.promise,
    resolve: (value: T) => { settled = true; step.resolve(value); },
    reject: (error: unknown) => { settled = true; step.reject(error); },
  };
}

// A step the code under test waits on, held by the test: `pass` is the step,
// which resolves `reached` and gives back the held release, so a test waits for
// the code to reach the step instead of guessing when it has. `release` lets the
// step go on and `fail` ends it with `error`, as the step's own failure. The
// release is held through the test's cleanup scope as held() is, so `pass`
// rejects with the end of the test if the test ends first, as that same handled
// promise, even where nothing awaits it; `reached` is the test's own signal.
export function gate(scope: Hold) {
  const reach = settleable<void>(), released = held<void>(scope);
  return { reached: reach.promise, release: () => released.resolve(), fail: (error: unknown) => released.reject(error),
    pass: () => { reach.resolve(); return released.promise; } };
}
export type Gate = ReturnType<typeof gate>;
