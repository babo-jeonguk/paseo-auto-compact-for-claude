import { MINUTE_MS, SECOND_MS } from "../../shared/units";

// A wait that reached its limit. What that says depends on the wait: see the
// three kinds below.
export abstract class DeadlineExceeded extends Error {
  constructor(message: string) { super(message); }
}
// The part of a work a wait was waiting on, named by the work itself: a call to
// the Paseo host, or something this plugin's own process does with its files
// and queues. The list is closed, so a new wait names its part here.
export type HostStep = "agent" | "access-status" | "config" | "queue" | "list" | "providers" | "subscription" | "history" | "send";
export type LocalStep = "settings" | "state" | "observer" | "turn" | "preparation" | "marker" | "receipt" | "result";
export type Step = { on: "host"; step: HostStep } | { on: "local"; step: LocalStep };
export const host = (step: HostStep): Step => ({ on: "host", step });
export const local = (step: LocalStep): Step => ({ on: "local", step });
// The host did not answer a call within its limit.
export class HostTimeout extends DeadlineExceeded {
  override readonly name = "HostTimeout";
  readonly step: HostStep;
  readonly code: string;
  constructor(step: HostStep) {
    super(`Paseo did not answer in time (${step})`);
    this.step = step;
    this.code = `HOST_TIMEOUT_${step.toUpperCase().replaceAll("-", "_")}`;
  }
}
// Work inside the plugin did not finish within its limit.
export class LocalTimeout extends DeadlineExceeded {
  override readonly name = "LocalTimeout";
  readonly step: LocalStep;
  readonly code: string;
  constructor(step: LocalStep) {
    super(`The plugin's own work did not finish in time (${step})`);
    this.step = step;
    this.code = `LOCAL_TIMEOUT_${step.toUpperCase()}`;
  }
}
// The caller had no more time to wait, which says nothing about the work.
export class WindowEnded extends DeadlineExceeded {
  override readonly name = "WindowEnded";
  constructor() { super("The time to wait ran out"); }
}
// A wait its caller ended by stopping before the wait finished.
export class Stopped extends Error {
  constructor() { super("Compaction attempt stopped"); }
}

// One read of the host, settings, state or observer before anything is sent.
export const INSPECT_TIMEOUT_MS = 5 * SECOND_MS;
// How long after Paseo confirmed an account's access the state that access is for
// may still be read and acted on. A state read takes milliseconds; after a
// longer one Paseo is asked again.
export const ACCESS_CONFIRMED_MS = SECOND_MS;
// From acceptance to the dispatch marker (`sendBy`). Faults before the marker
// are retried until then; after it nothing is sent and the request expires.
// Someone is waiting on Compact now, so it allows a few quick retries of a
// passing fault and no more. An automatic reservation has time to wait out a
// longer one; its delivery window can shorten that.
export const SEND_DEADLINE_MS = { manual: 10 * SECOND_MS, automatic: 3 * MINUTE_MS } as const;
// How long a Compact now request may take to submit its command. Paseo ends a
// plugin request after 30 seconds and with it the caller's connection, so this
// leaves time to answer; observation goes on without the request.
export const MANUAL_REQUEST_MS = 25 * SECOND_MS;
// From the dispatch marker: how long matching evidence is awaited before the
// outcome becomes unknown. It never depends on when sending started.
export const OBSERVATION_MS = 3 * MINUTE_MS;
// Within an observation: the send call, then the live subscription, which a
// gateway call watches itself. Evidence checks continue to OBSERVATION_MS.
export const SEND_TIMEOUT_MS = 30 * SECOND_MS;
export const LIVE_OBSERVATION_MS = 2 * MINUTE_MS;
// The dispatch marker's save, waited on by the gateway in elapsed time. A
// state save takes milliseconds, so this bounds only a stuck disk; a save that
// outlasts it is abandoned and nothing is sent.
export const MARKER_SAVE_TIMEOUT_MS = 30 * SECOND_MS;
// Releasing the native request and the subscription after a call.
export const CLEANUP_TIMEOUT_MS = SECOND_MS;

// Timers the scheduler, the operation worker and the gateway schedule through,
// and every wait runs on. Handles stay opaque so a caller can supply a
// fake implementation.
export type Timers = {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  // A callback run every `ms` until cleared, such as the server entry's pass.
  setInterval(callback: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
  // Elapsed time on the clock these timers run by, for a bound or an interval
  // computed ahead: a wall-clock step moves neither.
  now(): number;
};

// Elapsed time on a clock a wall-clock step does not move, for measuring how
// long something has lasted.
export const elapsedNow = (): number => performance.now();

// The system default unrefs its timeouts so a pending wake-up never keeps the process alive.
export const systemTimers: Timers = {
  setTimeout(callback, milliseconds) {
    const timer = setTimeout(callback, milliseconds);
    timer.unref?.();
    return timer;
  },
  clearTimeout(handle) { clearTimeout(handle as ReturnType<typeof setTimeout>); },
  // Not unref'd, unlike a timeout: the entry's ten-second pass held the plugin
  // process's event loop before it moved onto these timers, and the plugin does
  // not rely on Paseo's channel alone to keep the process running.
  setInterval(callback, milliseconds) { return setInterval(callback, milliseconds); },
  clearInterval(handle) { clearInterval(handle as ReturnType<typeof setInterval>); },
  now: elapsedNow,
};

// When an observation that starts at `startedAt` ends. No observation of work
// ends later than the one its send deadline would start, so Claude may admit
// its compaction until then.
export const observationEndBy = (startedAt: number) => startedAt + OBSERVATION_MS;

// One wait's deadline and stop: `deadline` or `stopped` settles it once, unless
// it has already ended. `Infinity` arms no timer. A wait that starts after
// `stop` aborted arms nothing and ends at once with `stopped`. However it ends,
// a timer it armed is cleared and its stop listener detached; a later settle,
// abort or deadline does nothing.
function limit(until: number, timers: Timers, stop: AbortSignal | undefined,
  deadline: () => void, stopped: () => void) {
  let ended = false;
  let armed = false;
  let timer: unknown;
  const end = (settle: () => void) => {
    if (ended) return;
    ended = true;
    if (armed) timers.clearTimeout(timer);
    stop?.removeEventListener("abort", abort);
    settle();
  };
  const abort = () => end(stopped);
  // A fractional delay can wake early. Only the elapsed clock decides.
  const arm = () => {
    if (ended || until === Infinity) return;
    const delay = until - timers.now();
    if (delay <= 0) return end(deadline);
    timer = timers.setTimeout(arm, delay);
    armed = true;
  };
  if (stop?.aborted) abort();
  else {
    stop?.addEventListener("abort", abort, { once: true });
    arm();
  }
  return { get ended() { return ended; }, end };
}

// The timer, subsequent stages and final answer all use the same elapsed end.
// Even when startup consumed the whole window, observe the original rejection.
function waitWithin<T>({ result, endsWhen }: Waited<T>, until: number, timers: Timers,
  late: (error: unknown) => void, expired: () => unknown, stop?: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const deadline = () => reject(expired());
    const waiting = limit(until, timers, stop, deadline, () => reject(new Stopped()));
    const over = () => {
      if (timers.now() >= until) waiting.end(deadline);
      return waiting.ended;
    };
    endsWhen(over);
    result.then(
      value => { if (!over()) waiting.end(() => resolve(value)); },
      error => {
        if (error instanceof Abandoned) return;
        // A rejection the ended wait no longer waits for is its work's own.
        if (over()) late(error);
        else waiting.end(() => reject(error));
      });
  });
}
// Ends a work of several parts whose wait is over. The wait itself says how it
// ended, so this reaches no owner.
class Abandoned extends Error { override readonly name = "Abandoned"; }
// A work and the part of it running now. The work names its part itself, so a
// wait that reaches its limit can say what it was waiting on. The one wait on
// it tells it through `endsWhen` how to see that the wait is over: the part
// under way then runs to its end, and what it fails with still goes to its
// owner, but no further part starts.
export type Pending<T> = {
  readonly result: Promise<T>; readonly step: () => Step; readonly endsWhen: (over: () => boolean) => void;
};
type Waited<T> = Pick<Pending<T>, "result" | "endsWhen">;
// A work of one part.
export function pending<T>(step: Step, result: Promise<T>): Pending<T> { return { ...whole(result), step: () => step }; }
// A work of several parts, one after another: it calls `at` before it starts
// each next part. The first part is `first`.
export function staged<T>(first: Step, work: (at: (step: Step) => void) => Promise<T>): Pending<T> {
  let current = first, over = () => false;
  const result = work(step => {
    if (over()) throw new Abandoned();
    current = step;
  });
  return { result, step: () => current, endsWhen: ended => { over = ended; } };
}
// The same work with its result passed through `change`.
export function mapped<T, R>(work: Pending<T>, change: (value: T) => R | Promise<R>): Pending<R> {
  return { ...work, result: work.result.then(change) };
}
// Whether an error only marks the end of a wait: the host did not answer, the
// caller's time ran out or it stopped. Local work that did not finish is a
// failure of its own.
export function waitEnded(error: unknown): boolean {
  return error instanceof HostTimeout || error instanceof WindowEnded || error instanceof Stopped;
}
// All ends are absolute readings of timers.now(). A shorter caller window
// says nothing about the operation. At a tie the operation reached its limit.
export function joinUntil<T>(work: Pending<T>, windowEnd: number, operationEnd: number, timers: Timers,
  late: (error: unknown) => void, stop?: AbortSignal): Promise<T> {
  if (windowEnd < operationEnd) return waitUntil(work, windowEnd, timers, late, stop);
  return waitWithin(work, operationEnd, timers, late, () => {
    const step = work.step();
    return step.on === "host" ? new HostTimeout(step.step) : new LocalTimeout(step.step);
  }, stop);
}
const whole = <T>(result: Promise<T>): Waited<T> => ({ result, endsWhen: () => {} });
export function waitUntil<T>(work: Promise<T> | Pending<T>, end: number, timers: Timers,
  late: (error: unknown) => void, stop?: AbortSignal): Promise<T> {
  return waitWithin("result" in work ? work : whole(work), end, timers, late, () => new WindowEnded(), stop);
}

// Admit a new read only while its owner has time. Include synchronous
// acquisition in the operation limit and preserve failures even on overrun.
export function readUntil<T>(start: () => Pending<T>, end: number, timers: Timers,
  late: (error: unknown) => void, stop?: AbortSignal, cap = INSPECT_TIMEOUT_MS): Promise<T> {
  return runUntil(start, end, timers.now() + cap, timers, late, stop);
}

export async function runUntil<T>(start: () => Pending<T>, end: number, operationEnd: number, timers: Timers,
  late: (error: unknown) => void, stop?: AbortSignal): Promise<T> {
  if (stop?.aborted) throw new Stopped();
  if (timers.now() >= Math.min(end, operationEnd)) throw new WindowEnded();
  let work: Pending<T>;
  try { work = start(); }
  catch (error) {
    if (!stop?.aborted && timers.now() < Math.min(end, operationEnd)) throw error;
    late(error);
    if (stop?.aborted) throw new Stopped();
    throw new WindowEnded();
  }
  return joinUntil(work, end, operationEnd, timers, late, stop);
}

// Project a persisted wall-clock deadline once for this wait. A pause between
// samples can only shorten the wait. Admission still checks fresh wall time.
export const elapsedEnd = (by: number, now: () => number, timers: Timers) =>
  timers.now() + (by - now());

// A component's one lifetime, which `end()` ends. Every await of the
// component waits on it: `wait` ends only when its work settles or the
// lifetime ends. A window also ends at its absolute elapsed deadline.
// Ending the lifetime ends them all at once and clears their timers. `begin`
// starts I/O only while the lifetime lasts and returns it as it is,
// for the caller to wait on. A rejection that arrives after its wait ended
// goes to the wait's owner, `late` unless the caller names another; each owner
// decides what a stopped component still reports.
export function createLifetime(timers: Timers, late: (error: unknown) => void) {
  const controller = new AbortController();
  const live = () => !controller.signal.aborted;
  const wait = <T>(work: Promise<T>, owner = late) =>
    waitWithin(whole(work), Infinity, timers, owner, () => new Stopped(), controller.signal);
  return {
    signal: controller.signal,
    live,
    wait,
    begin: <T>(work: () => Promise<T>): Promise<T> => live() ? work() : Promise.reject(new Stopped()),
    window: <T>(work: Promise<T> | Pending<T>, end: number, owner = late): Promise<T> =>
      waitUntil(work, end, timers, owner, controller.signal),
    end: () => controller.abort(),
  };
}

export const pauseUntil = (end: number, timers: Timers, stop?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    limit(end, timers, stop, resolve, () => reject(new Stopped()));
  });

export const pause = (milliseconds: number, timers: Timers, stop?: AbortSignal) =>
  pauseUntil(timers.now() + milliseconds, timers, stop);
