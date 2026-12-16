import assert from "node:assert/strict";
import { changes } from "./changes";
import { drainer } from "./drained";
import { fakeTimers } from "./timers";
import { recordedFiles, type RecordedFiles } from "./recorded-files";

// A server test's clock and timers: how the scheduler, the operation worker and
// the gateway tests drive time. Time moves only when the test moves it, by an
// amount or to a time the test names. There is one time: the fake timers' own
// (elapsed time, from 0), which the code under test reads through `timers` for
// its bounds and intervals, and the wall clock `now()` reads it too, from
// `start`. `tick` moves it on by `ms` at once and runs what came due; `jump`
// and `to` move it to each timer's due time in turn. A move of the wall clock
// alone, as a clock correction or a sleep makes, is its own named step
// (`stepWall`); `fakeTimers().stepClock` would move the elapsed time the code
// under test reads from `timers.now()` with it.
//
// The clock's `files` record the disk work of the code under test that is
// given them (tests/support/recorded-files.ts), and every move of the clock
// waits for that work to end: a tick before it moves, when some is pending,
// and a jump (so `to`, `endsAt` and `finish` too) before each due timer runs
// and before it ends, so what a read's continuation does happens before the
// next timer. A test that moves the clock gives every component it builds
// these files; disk work they do not record is caught by `drained()` only if
// it is in flight there.
//
// No helper decides when to move time from which fake timers are pending: a
// test waits on what the code under test did to the fixture's fakes (the
// change signal `until`, woken by a `recorder` call) and on works it `watch`es,
// and checks a time limit with `endsAt`. Arming a timer wakes no wait, so a
// wait the work under test never signals fails at the runner's bound instead
// of passing on a timer.
export function testClock(start = 1_000_000, disk: RecordedFiles = recordedFiles()) {
  const signal = changes();
  const timers = fakeTimers();
  // What the code under test schedules on and a test reads (`now`, `pending`,
  // `dueTimes`): without `stepClock`, which moves the time `timers.now()` reads
  // and so the elapsed time the code under test measures by (a wall-only move
  // is `stepWall`), and without `tick` and `jump`, so every move of time goes
  // through the clock's own.
  const scheduled: Omit<typeof timers, "stepClock" | "tick" | "jump"> = timers;
  // How far `stepWall` has moved the wall clock from start plus elapsed time.
  let stepped = 0;
  // Nothing is left to run but what the test holds; see tests/support/drained.ts.
  const drained = drainer();
  // Moves the time on by `ms` at once, as `timers.tick` does, within the call
  // when no recorded disk work is pending, and otherwise once it has ended.
  const tick = (ms: number): Promise<void> => disk.busy() ? disk.settled().then(() => timers.tick(ms)) : timers.tick(ms);
  // Moves the time on by `ms` as the fake timers' `jump` does, waiting for the
  // recorded disk work before each due timer and before it ends: the one move
  // `to`, `finish` and a test's own `jump` all make.
  const jump = (ms: number) => timers.jump(ms, disk.settled);
  // Moves the time to `at` on the timers' own clock, running each timer due by
  // then at its due time, as `jump` does, and then everything that work started
  // (`drained()`), so what the test reads next is the state at `at`. A test
  // names the time it moves to.
  async function to(at: number) {
    assert.ok(at >= timers.now(), `the clock moves on, not back from ${timers.now()} to ${at}`);
    await jump(at - timers.now());
    await drained();
  }
  // Keeps when `work` settles, on the timers' own clock, and wakes the change
  // signal then. Its outcome is held for the test, so a rejection the test
  // awaits later is never unhandled.
  function watch<T>(work: Promise<T>): Watched<T> {
    let at: number | null = null;
    const end = () => { at = timers.now(); signal.changed(); };
    work.then(end, end);
    return { outcome: work, get settled() { return at !== null; }, get at() { return at; } };
  }
  // A time limit, as the Tests standard asks: the timers due up to a
  // millisecond before `at` run and the work is still pending; the last
  // millisecond is its own step, after which the work has settled, at `at`.
  // A work that would settle later fails here at once instead of at the
  // runner's bound.
  // `lastMoment` checks what else must still hold a millisecond before `at`.
  async function endsAt<T>(work: Watched<T>, at: number, what: string, lastMoment = () => {}): Promise<T> {
    await to(at - 1);
    assert.equal(work.settled, false, `${what}: still pending a millisecond before ${at}`);
    lastMoment();
    await to(at);
    assert.equal(work.settled, true, `${what}: settled by ${at}`);
    assert.equal(work.at, at, `${what}: settled at ${at}`);
    return work.outcome;
  }
  // A work whose outcome, not its time, is what the test checks: the time moves
  // on by `ms`, the most the test lets it take, through every timer due on the
  // way, and the work must have settled by then.
  async function finish<T>(work: Promise<T>, ms: number): Promise<T> {
    const watched = watch(work);
    await jump(ms);
    await drained();
    assert.equal(watched.settled, true, `settled within ${ms} ms`);
    return work;
  }
  return { now: () => start + timers.now() + stepped, timers: scheduled, files: disk.files, disk, tick,
    jump, to, watch, drained, endsAt, finish,
    // Moves the wall clock `now()` alone by `ms` (back when negative), as a
    // clock correction or a sleep does: the elapsed time the timers run on, and
    // every bound and interval measured on it, stays where it is.
    stepWall(ms: number) { stepped += ms; },
    // The elapsed time at which the wall clock reads (or read) `wall`, with the
    // wall steps so far, so a time the code under test saved from `now()` is
    // compared with a recorded call's time on one clock.
    elapsedAt: (wall: number) => wall - start - stepped,
    // Resolves once `done` holds when a fake records a call or a watched work
    // settles, or at once.
    until: signal.until, changed: signal.changed };
}
export type TestClock = ReturnType<typeof testClock>;
// A work the test started, and when it settled on the timers' own clock.
export type Watched<T> = { outcome: Promise<T>; readonly settled: boolean; readonly at: number | null };

// A call the code under test made to one of a fixture's fakes: when it started
// and, once it has, when it ended, on the timers' own clock.
export type Call = { name: string; startedAt: number; endedAt: number | null };
// Records each call `fake` receives under `name` in `calls`, at its start and
// its end, and wakes the clock's change signal at both, so a test waits on and
// measures the code's own work. `event(name)` records a moment, such as a
// listing handing a conversation over, that starts and ends at once; the
// queries read `calls` as a test needs them, one way for every fixture.
export function recorder(clock: TestClock, calls: Call[]) {
  // When each recorded call named `name` started, on the clock's elapsed time.
  const startsOf = (name: string) => calls.filter(call => call.name === name).map(call => call.startedAt);
  const record = <A extends unknown[], R>(name: string, fake: (...args: A) => Promise<R>) => (...args: A): Promise<R> => {
    const call: Call = { name, startedAt: clock.timers.now(), endedAt: null };
    calls.push(call);
    clock.changed();
    const end = () => { call.endedAt = clock.timers.now(); clock.changed(); };
    // The caller gets the call's own value or rejection, on a promise only it
    // holds, so a rejection it never handles is still reported as unhandled.
    return fake(...args).then(value => { end(); return value; },
      (error: unknown) => { end(); throw error; });
  };
  return Object.assign(record, {
    // Records each call of `fake` under `name` and the conversation its first
    // argument names (`send a`), so calls about two conversations stay apart.
    per<A extends unknown[], R>(name: string, fake: (agentId: string, ...rest: A) => Promise<R>) {
      return (agentId: string, ...rest: A) => record(`${name} ${agentId}`, fake)(agentId, ...rest);
    },
    event(name: string) {
      const at = clock.timers.now();
      calls.push({ name, startedAt: at, endedAt: at });
      clock.changed();
    },
    startsOf,
    // When the `nth` recorded call named `name` started, once it has.
    async started(name: string, nth = 0) {
      await clock.until(() => startsOf(name).length > nth);
      return startsOf(name)[nth];
    },
    // The next recorded call named `name`, watched as a work that settles when
    // it starts, so a test checks the time it starts at with `clock.endsAt`.
    nextStart(name: string) {
      const nth = startsOf(name).length;
      return clock.watch(clock.until(() => startsOf(name).length > nth));
    },
  });
}
