// Work in flight that a caller must later wait for.
export function createGroup(): {
  track<T>(work: Promise<T>): Promise<T>;
  idle(): Promise<void>;
  busy(): boolean;
} {
  let inFlight = 0;
  // Waiters of the current quiet stretch. They resolve the next time the count
  // reaches 0, and the next `idle` after that starts a fresh wait.
  let waiters: Array<() => void> = [];

  return {
    track<T>(work: Promise<T>): Promise<T> {
      inFlight += 1;
      return (async () => {
        try {
          // `await` forwards the work's value or rejection to the caller's
          // promise; the group counts the work and never observes its outcome,
          // so a caller that drops the promise gets the unhandled rejection.
          return await work;
        } finally {
          inFlight -= 1;
          if (inFlight === 0) {
            const resolving = waiters;
            waiters = [];
            for (const resolve of resolving) resolve();
          }
        }
      })();
    },
    idle(): Promise<void> {
      if (inFlight === 0) return Promise.resolve();
      // Work tracked while this waits keeps the count above 0, so the promise
      // resolves only when the group next goes quiet.
      return new Promise<void>(resolve => {
        waiters.push(resolve);
      });
    },
    busy(): boolean {
      return inFlight > 0;
    },
  };
}

// The failure of several works: the only one as itself, several as one group
// in the order given.
export function failureOf(failures: readonly unknown[]): unknown {
  // A single failure keeps its own type, so callers can still tell a refusal or
  // a stop from a defect. Every caller has at least one failure.
  return failures.length === 1 ? failures[0] : new AggregateError(failures, `${failures.length} works failed`);
}

// Waits for every work and resolves with their values in order; if any failed,
// rejects with failureOf() of every failure, once every work has ended.
export function waitAll<const T extends readonly unknown[]>(works: T): Promise<{ -readonly [K in keyof T]: Awaited<T[K]> }> {
  // A fail-fast combinator would consume a sibling's later rejection once one
  // work failed, so this waits on each work itself and keeps every failure.
  return new Promise((resolve, reject) => {
    const values = new Array<unknown>(works.length);
    // Each failure keeps its work's position, so the group is ordered by the
    // list rather than by when each work failed.
    const failures: Array<{ at: number; error: unknown }> = [];
    let remaining = works.length;
    const settled = () => {
      remaining -= 1;
      if (remaining > 0) return;
      if (!failures.length) return resolve(values as { -readonly [K in keyof T]: Awaited<T[K]> });
      failures.sort((left, right) => left.at - right.at);
      reject(failureOf(failures.map(failure => failure.error)));
    };
    if (remaining === 0) {
      resolve(values as { -readonly [K in keyof T]: Awaited<T[K]> });
      return;
    }
    works.forEach((work, at) => {
      Promise.resolve(work).then(
        value => { values[at] = value; settled(); },
        error => { failures.push({ at, error }); settled(); },
      );
    });
  });
}
