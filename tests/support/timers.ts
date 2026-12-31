// Timers the code under test schedules through its injected `timers`, and the
// time it reads from them (`now()`, for code such as the client clock that
// takes both together), from `start`. Nothing runs until the test moves time
// with `tick()` or `jump()`, by an amount the test names. A test waits on an
// event the fixture records, such as a fake receiving a call or a held step
// being reached, never on a timer being armed: a timer does not say which
// work armed it. Server tests drive these through the shared test clock
// (tests/support/test-clock.ts).
//
// An interval (`setInterval`) runs each time it comes due and is armed again,
// before its callback runs, a whole interval after the time it ran, as Node's
// does: a `tick` that finds it late runs it once, and a `jump` runs it at each
// time it comes due on the way. Re-arming counts as arming, so among timers due
// at the same time it runs after those armed before it was re-armed.
export function fakeTimers(start = 0) {
  // `every` is an interval's period; a timeout has none.
  type Timer = { at: number; callback: () => void; every?: number };
  const pending = new Map<object, Timer>();
  let time = start;
  // How far `stepClock` has moved the wall clock `now()` reads from the time
  // the timers run on.
  let offset = 0;
  // A callback runs on a later turn than the code that armed it or ran before
  // it, as with real timers: that code finishes first, and the microtasks one
  // callback queued run before the next, so a promise chain it started can
  // still clear a later timer.
  const turn = () => new Promise<void>(resolve => setImmediate(resolve));
  // The pending timer due first by `until`; ties run in the order they were armed.
  // Runs a due timer at the current time: a timeout leaves the pending set, an
  // interval is armed again first.
  const fire = (handle: object, timer: Timer) => {
    pending.delete(handle);
    if (timer.every !== undefined) pending.set(handle, { ...timer, at: time + timer.every });
    timer.callback();
  };
  const earliest = (until: number) => {
    let first: [object, Timer] | undefined;
    for (const entry of pending) if (entry[1].at <= until && (!first || entry[1].at < first[1].at)) first = entry;
    return first;
  };
  return {
    now: () => time + offset,
    // Steps the wall clock `now()` reads by `ms` (back when negative), as a
    // clock correction does, without moving the timers: a pending timer still
    // runs once the delay it was armed with has passed.
    stepClock(ms: number) { offset += ms; },
    setTimeout(callback: () => void, ms: number): unknown {
      const handle = {};
      pending.set(handle, { at: time + Math.max(0, ms), callback });
      return handle;
    },
    clearTimeout(handle: unknown) {
      if (typeof handle === "object" && handle) pending.delete(handle);
    },
    // Node runs an interval of less than a millisecond every millisecond.
    setInterval(callback: () => void, ms: number): unknown {
      const handle = {};
      const every = Math.max(1, ms);
      pending.set(handle, { at: time + every, callback, every });
      return handle;
    },
    clearInterval(handle: unknown) {
      if (typeof handle === "object" && handle) pending.delete(handle);
    },
    get pending() { return pending.size; },
    // When each pending timer comes due on the timers' own time, earliest first.
    get dueTimes() { return [...pending.values()].map(timer => timer.at).sort((a, b) => a - b); },
    // Moves the time on by `ms` at once, as a busy event loop finds it when it
    // gets to its timers, and runs the timers pending now that came due,
    // earliest first, each on a later turn and each seeing the new time. A
    // timer stays pending until it runs, so clearing it before then cancels
    // it. A timer armed by one of them waits for the next tick.
    async tick(ms: number) {
      time += ms;
      const due = [...pending].filter(([, timer]) => timer.at <= time).sort((a, b) => a[1].at - b[1].at);
      for (const [handle, timer] of due) {
        await turn();
        // Cleared since the tick began, or (an interval) already run and armed again.
        if (pending.get(handle) !== timer) continue;
        fire(handle, timer);
      }
      // Without a due timer the tick still ends on a later turn, so a caller
      // never sees it finish within its own turn.
      if (!due.length) await turn();
    },
    // Moves the time on by `ms` as an idle event loop would: to each timer's
    // due time in turn, running it there on a later turn, including timers
    // the callbacks arm that come due before the jump ends. After each turn,
    // before it picks the next timer or ends, it waits on `settle` (nothing
    // by default): the test clock waits there for the disk work in flight.
    async jump(ms: number, settle: () => Promise<void> = () => Promise.resolve()) {
      const until = time + ms;
      while (true) {
        await turn();
        await settle();
        const next = earliest(until);
        if (!next) break;
        time = Math.max(time, next[1].at);
        fire(next[0], next[1]);
      }
      time = until;
    },
  };
}

// The harness clock (tests/simulation/real-clock.mjs) on fake time: the fake
// timers, whose `now()` is the elapsed time the harness waits by, and
// `wallNow()`, the epoch time a suite stamps and compares with what the daemon
// recorded, `wallStart` at elapsed 0 and moving with it.
export function fakeHarnessClock(wallStart = 1_800_000_000_000) {
  const timers = fakeTimers();
  return Object.assign(timers, { wallNow: () => wallStart + timers.now() });
}

// Timers whose handles take the forms a wait must still clear by: an
// opaque `Timers` may return no handle at all, or reuse a retired one. The
// handles `fakeTimers()` returns are distinct objects, so it cannot show
// either. A test fires a numbered timer itself, advancing to its due time.
export function undefinedHandleTimers() {
  const cleared: unknown[] = [];
  return {
    cleared,
    setTimeout(_callback: () => void, _ms: number): unknown { return undefined; },
    clearTimeout(handle: unknown) { cleared.push(handle); },
    setInterval(_callback: () => void, _ms: number): unknown { return undefined; },
    clearInterval(handle: unknown) { cleared.push(handle); },
    now: () => 0,
  };
}

// Numbered handles, the lowest free one reused, as some timer implementations do.
export function reusedHandleTimers() {
  let time = 0;
  const due = new Map<number, { at: number; callback: () => void }>();
  const arm = (callback: () => void, ms: number) => {
    let id = 1;
    while (due.has(id)) id++;
    due.set(id, { at: time + ms, callback });
    return id;
  };
  return {
    setTimeout(callback: () => void, ms: number): unknown { return arm(callback, ms); },
    clearTimeout(handle: unknown) { due.delete(handle as number); },
    // An interval takes a number from the same pool; `fire` runs it once and
    // retires it, as these handles are only cleared, never moved on.
    setInterval(callback: () => void, ms: number): unknown { return arm(callback, ms); },
    clearInterval(handle: unknown) { due.delete(handle as number); },
    now: () => time,
    get pending() { return due.size; },
    fire(id: number) {
      const timer = due.get(id);
      if (!timer) throw new Error(`No timer ${id} is pending`);
      due.delete(id);
      time = Math.max(time, timer.at);
      timer.callback();
    },
  };
}

// The clock Claude's Mod runtime gives an observer (`$.clock`), measured on
// Claude Code 2.1.337 and 2.1.339, built on the shared test clock
// (tests/support/test-clock.ts) so observer tests move time as every other
// test does:
// - `now()` is an awaited read of the wall clock, so a wall-only step
//   (`stepWall`) moves it and nothing else;
// - `after` and `every` return a `{ cancel() }` handle synchronously, and
//   `cancel()` is synchronous and idempotent;
// - `every` re-arms at a fixed interval from when it was armed, whether or not
//   the previous callback has finished, so slow callbacks overlap;
// - a callback that throws or rejects stops nothing. The runtime keeps the
//   error to itself, so the adapter keeps it in `failures`, where a test checks
//   that the observer handled its own errors.
export type ModHandle = { cancel(): void };
type ModClockSource = {
  now(): number;
  timers: { setTimeout(callback: () => void, ms: number): unknown; clearTimeout(handle: unknown): void; now(): number };
};
export function modClock(clock: ModClockSource) {
  const failures: unknown[] = [];
  // Runs one callback as the runtime does: its outcome is never awaited, and
  // its error is kept rather than raised.
  const run = (callback: () => unknown) => {
    try {
      Promise.resolve(callback()).catch((error: unknown) => { failures.push(error); });
    } catch (error) {
      failures.push(error);
    }
  };
  return {
    failures,
    now: async (): Promise<number> => clock.now(),
    after(ms: number, callback: () => unknown): ModHandle {
      let pending = true;
      const handle = clock.timers.setTimeout(() => { pending = false; run(callback); }, ms);
      return { cancel() { if (pending) { pending = false; clock.timers.clearTimeout(handle); } } };
    },
    every(ms: number, callback: () => unknown): ModHandle {
      const armedAt = clock.timers.now();
      let ticks = 0;
      let cancelled = false;
      let handle: unknown;
      // The next run is due a whole number of intervals after arming, however
      // late the clock reached this one.
      const arm = () => {
        ticks++;
        handle = clock.timers.setTimeout(fire, Math.max(0, armedAt + ticks * ms - clock.timers.now()));
      };
      const fire = () => {
        if (cancelled) return;
        arm();
        run(callback);
      };
      arm();
      return { cancel() { if (!cancelled) { cancelled = true; clock.timers.clearTimeout(handle); } } };
    },
  };
}
export type ModClock = ReturnType<typeof modClock>;
