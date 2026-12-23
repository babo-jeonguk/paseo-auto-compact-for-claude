import { MINUTE_MS, SECOND_MS } from "../shared/units";
import type { StoredOperation } from "./model";

// A wait that reached its limit. What that says depends on the wait: see the
// three kinds below.
export class DeadlineExceeded extends Error {
  constructor(message = "Compaction deadline exceeded") { super(message); }
}
// The part of a work a wait was waiting on, named by the work itself: a call to
// the Paseo host, or something this plugin's own process does with its files
// and queues. The list is closed, so a new wait names its part here.
export type HostStep = "agent" | "config" | "list" | "subscription" | "history" | "send";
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
    this.code = `HOST_TIMEOUT_${step.toUpperCase()}`;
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
// From acceptance to the dispatch marker (`sendBy`). Faults before the marker
// are retried until then; after it nothing is sent and the request expires.
// Someone is waiting on Compact now, so it allows a few quick retries of a
// passing fault and no more. An automatic reservation has time to wait out a
// longer one; its delivery window can shorten that.
export const SEND_DEADLINE_MS = { manual: 10 * SECOND_MS, automatic: 3 * MINUTE_MS } as const;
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
// and every bounded wait runs on. Handles stay opaque so a caller can supply a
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

// An operation stored without a send deadline, an older record, has already
// passed it.
export const sendByOf = (operation: Pick<StoredOperation, "sendBy">): number =>
  operation.sendBy ?? 0;
// The deadline that applies to the operation's current phase.
export const deadlineOf = (operation: Pick<StoredOperation, "sendBy" | "evidence">) =>
  operation.evidence?.dispatchStartedAt !== undefined
    ? operation.evidence.dispatchStartedAt + OBSERVATION_MS
    : sendByOf(operation);
// No observation of work that must start sending by `sendBy` ends later than
// this, so Claude may admit its compaction until then.
export const observationEndBy = (sendBy: number) => sendBy + OBSERVATION_MS;

// One wait's deadline and stop: `deadline` or `stopped` settles it once, unless
// it has already ended. `Infinity` arms no timer. A wait that starts after
// `stop` aborted arms nothing and ends at once with `stopped`. However it ends,
// a timer it armed is cleared and its stop listener detached; a later settle,
// abort or deadline does nothing.
function limit(milliseconds: number, timers: Timers, stop: AbortSignal | undefined,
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
  // Never hand Infinity to setTimeout: Node turns it into 1 ms. A wait after
  // stop arms nothing, since it ends at once.
  if (milliseconds !== Infinity && !stop?.aborted) {
    timer = timers.setTimeout(() => end(deadline), Math.max(0, milliseconds));
    armed = true;
  }
  if (stop?.aborted) abort();
  else stop?.addEventListener("abort", abort, { once: true });
  return { get ended() { return ended; }, end };
}

function waitWithin<T>(work: Promise<T>, milliseconds: number, timers: Timers, late: (error: unknown) => void,
  expired: () => unknown, stop?: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const waiting = limit(milliseconds, timers, stop,
      () => reject(expired()), () => reject(new Stopped()));
    work.then(
      value => waiting.end(() => resolve(value)),
      error => {
        // A rejection the ended wait no longer waits for is its work's own.
        if (waiting.ended) late(error);
        else waiting.end(() => reject(error));
      });
  });
}

// A timeout bounds waiting; it does not cancel a remote side effect. A work
// that rejects while the wait is still open rejects the wait; one that rejects
// after the wait already ended at its deadline or its stop is handed to `late`
// with the original error, never to both. The wait runs on the caller's timers,
// and `stop`, when given, ends it early when the caller stops, rejecting at
// once without arming a timer if it has already stopped. `Infinity` means no
// deadline of its own: no timer is armed, and the wait ends only when the work
// settles or `stop` aborts. It settles once: a late settle, abort or deadline
// after it ended does nothing. However it ends, a timer it armed is cleared; a
// wait that armed none clears none.
export function bounded<T>(work: Promise<T>, milliseconds: number, timers: Timers, late: (error: unknown) => void,
  stop?: AbortSignal): Promise<T> {
  return waitWithin(work, milliseconds, timers, late, () => new DeadlineExceeded(), stop);
}
// A work and the part of it running now. The work names its part itself, so a
// wait that reaches its limit can say what it was waiting on.
export type Pending<T> = { readonly result: Promise<T>; readonly step: () => Step };
// A work of one part.
export function pending<T>(step: Step, result: Promise<T>): Pending<T> { return { result, step: () => step }; }
// A work of several parts, one after another: it calls `at` before it starts
// each next part. The first part is `first`.
export function staged<T>(first: Step, work: (at: (step: Step) => void) => Promise<T>): Pending<T> {
  let current = first;
  const result = work(step => { current = step; });
  return { result, step: () => current };
}
// The same work with its result passed through `change`.
export function mapped<T, R>(work: Pending<T>, change: (value: T) => R | Promise<R>): Pending<R> {
  return { result: work.result.then(change), step: work.step };
}
// Whether an error only marks the end of a wait: the host did not answer, the
// caller's time ran out or it stopped. Local work that did not finish is a
// failure of its own.
export function waitEnded(error: unknown): boolean {
  return error instanceof HostTimeout || error instanceof WindowEnded || error instanceof Stopped;
}
// Waits for a work up to a limit of its own, and then fails with what it was
// waiting on. Otherwise as every wait (`bounded`).
export function watch<T>(work: Pending<T>, milliseconds: number, timers: Timers, late: (error: unknown) => void,
  stop?: AbortSignal): Promise<T> {
  return waitWithin(work.result, milliseconds, timers, late, () => {
    const stepAtLimit = work.step();
    return stepAtLimit.on === "host" ? new HostTimeout(stepAtLimit.step) : new LocalTimeout(stepAtLimit.step);
  }, stop);
}
// Waits only as long as the caller has time, and then fails with WindowEnded:
// for a wait whose end says nothing about the work.
export function waitWindow<T>(work: Promise<T>, milliseconds: number, timers: Timers, late: (error: unknown) => void,
  stop?: AbortSignal): Promise<T> {
  return waitWithin(work, milliseconds, timers, late, () => new WindowEnded(), stop);
}
// Waits for a work up to `cap`, and never past what is left of the caller's
// time (`remaining`). With less than one read's limit left, reaching the end
// says nothing about the work, so it is the caller's window that ended.
export function capped<T>(work: Pending<T>, cap: number, remaining: number, timers: Timers,
  late: (error: unknown) => void, stop?: AbortSignal): Promise<T> {
  return remaining < INSPECT_TIMEOUT_MS && remaining < cap
    ? waitWindow(work.result, remaining, timers, late, stop)
    : watch(work, Math.min(cap, remaining), timers, late, stop);
}

class NotImplemented extends Error {}

// A component's one lifetime, which `end()` ends. Every await of the
// component goes through `wait`: bounded by its own deadline where it has one
// and by the lifetime where it has none, so ending the lifetime ends them all
// at once and clears their timers. `begin` starts I/O only while the lifetime
// lasts and returns it as it is, for the caller to wait on. A rejection that
// arrives after its wait ended goes to the wait's owner, `late` unless the
// caller names another; each owner decides what a stopped component still
// reports.
export function createLifetime(timers: Timers, late: (error: unknown) => void) {
  const controller = new AbortController();
  const live = () => !controller.signal.aborted;
  const wait = <T>(work: Promise<T>, milliseconds = Infinity, owner = late) =>
    bounded(work, milliseconds, timers, owner, controller.signal);
  return {
    signal: controller.signal,
    live,
    wait,
    begin: <T>(work: () => Promise<T>): Promise<T> => live() ? work() : Promise.reject(new Stopped()),
    // A read that names its parts, started only while the lifetime lasts.
    read: <T>(_work: () => Pending<T>): Pending<T> => { throw new NotImplemented(); },
    watch: <T>(_work: Pending<T>, _milliseconds: number, _owner = late): Promise<T> => Promise.reject(new NotImplemented()),
    window: <T>(_work: Promise<T>, _milliseconds: number, _owner = late): Promise<T> => Promise.reject(new NotImplemented()),
    end: () => controller.abort(),
  };
}

// A pause of `milliseconds`, which `stop` ends early with `Stopped`.
export const pause = (milliseconds: number, timers: Timers, stop?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    limit(milliseconds, timers, stop, resolve, () => reject(new Stopped()));
  });

// A read: at most INSPECT_TIMEOUT_MS, and never past what is left of its
// deadline. `remaining` is the time left as a duration, subtracted on one clock.
export const readWithin = <T>(work: Promise<T>, remaining: number, timers: Timers,
  late: (error: unknown) => void, stop?: AbortSignal) =>
  bounded(work, Math.min(INSPECT_TIMEOUT_MS, remaining), timers, late, stop);
