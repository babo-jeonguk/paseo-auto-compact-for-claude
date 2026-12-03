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
