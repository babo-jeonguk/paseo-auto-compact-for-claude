import { Stopped, waitUntil, WindowEnded, type Timers } from "../../server/runtime/deadline";
import { createGroup } from "../../server/runtime/group";

// The clock a wait, a join, a drain and the list of open works read: elapsed
// time and the timers that run on it (the harness clock, or fake timers).
export type WorkClock = Timers;
// Who receives a registered work's outcome: its starter while the starter
// waits (`caller`), otherwise its owner (`owner`).
export type Route = "caller" | "owner";
// A work still open, as the owner's drain, watchdog and report name it.
export interface OpenWork { id: string; name: string; route: Route; abandoned: boolean; openMs: number }
// What the owner is told about a work nobody waits for that failed.
export interface TrackedNote { phase: "tracked"; id: string; name: string; error: unknown }
// One registration, from the work's start to its end (Table W).
export interface Registration<T> {
  readonly id: string;
  readonly name: string;
  wait(options: { ms: number; clock: WorkClock; signal?: AbortSignal; deadline?: unknown }): Promise<T>;
  join(options: { ms: number; clock: WorkClock; signal?: AbortSignal; deadline?: unknown }): Promise<{ id: string; ok: boolean }>;
}
export type Work<T> = (signal: AbortSignal) => T | Promise<T>;
export interface TrackedWorks {
  start<T>(name: string, work: Work<T>): Registration<T>;
  track<T>(name: string, work: Work<T>): Registration<T>;
  close(): void;
  drain(ms: number): Promise<OpenWork[]>;
  open(): OpenWork[];
}

// A wait reached its limit. The work it waited for may still be running.
export class TimedOut extends Error {
  override readonly name: string = "TimedOut";
  readonly what: string;
  readonly ms: number;
  // `what` names the work and `ms` the limit it passed.
  constructor(what: string, ms: number) {
    super(`${what} did not end within ${ms} ms`);
    this.what = what;
    this.ms = ms;
  }
}

// A callback started work after its owner's releases had begun.
export class TrackedAfterRelease extends Error {
  override readonly name = "TrackedAfterRelease";
  readonly id: string;
  readonly what: string;
  constructor(id: string, what: string) {
    super(`${what} (${id}) started after its owner's releases began`);
    this.id = id;
    this.what = what;
  }
}

// Works still running when their owner had to report: each by its id, name
// and route, and how long it had been open.
export class Unsettled extends Error {
  override readonly name = "Unsettled";
  readonly works: OpenWork[];
  constructor(works: OpenWork[]) {
    super(`${works.length} work(s) still running: ${works.map(work => `${work.name} (${work.id}, ${work.route}, ${Math.round(work.openMs)} ms)`).join(", ")}`);
    this.works = works;
  }
}

// Whether a work's rejection is the work honouring the give-up error its
// waiter aborted it with: that very error, or one that carries it as its cause
// with no input or output failure of its own beside it (`io`, as a command
// cut while its stdin broke carries: CommandFailed in the process tree).
function honours(error: unknown, gaveUp: unknown) {
  if (error === gaveUp) return true;
  return error instanceof Error && error.cause === gaveUp && (!("io" in error) || error.io === undefined);
}

// The tracked works of one owner (the run, or a unit test's cleanup scope):
// the one rule for work the harness waits for or a callback starts. Each work
// gets one registration at its start and keeps it until it settles; only the
// route of its outcome changes, from its waiting starter to the owner once the
// starter gives up (Table W). The count and the idle rule are the product's
// group (server/runtime/group.ts); the registrations are kept beside it, and each is
// closed before the group can go idle.
//
// The work's result is held as a value that never rejects, and every route
// reads that one value, so nothing is swallowed and no resolver is captured:
// a caller's wait gets it within its limit, a joiner gets whether it
// succeeded, and a work nobody waits for any more reports its failure to
// `note` once. `clock` times the drain and how long a work has been open.
export function trackedWorks({ note, clock }: { note: (failure: TrackedNote) => void; clock: WorkClock }): TrackedWorks {
  type Result = { ok: true; value: unknown } | { ok: false; error: unknown };
  type Entry = { id: string; name: string; route: Route; gaveUp: unknown; abandoned: boolean; closed: boolean;
    startedAt: number; own: AbortController; fresh: boolean; waited: boolean };
  const group = createGroup();
  const entries = new Map<string, Entry>();
  let count = 0;
  let closed = false;

  // Waits for `outcome` up to `ms`, or until `signal` aborts: the result, or
  // the reason the wait ended (`deadline` at its limit, the signal's reason).
  const within = async (outcome: Promise<Result>, ms: number, waitClock: WorkClock, signal: AbortSignal | undefined,
    deadline: unknown): Promise<{ result: Result } | { ended: unknown }> => {
    try {
      // The outcome never rejects, so nothing arrives late.
      return { result: await waitUntil(outcome, waitClock.now() + ms, waitClock, () => {}, signal) };
    } catch (error) {
      if (error instanceof WindowEnded) return { ended: deadline };
      if (error instanceof Stopped && signal) return { ended: signal.reason };
      throw error;
    }
  };

  const register = <T>(name: string, work: Work<T>): Registration<T> => {
    const entry: Entry = { id: `w${++count}`, name, route: "owner", gaveUp: undefined, abandoned: false, closed: false,
      startedAt: clock.now(), own: new AbortController(), fresh: true, waited: false };
    entries.set(entry.id, entry);
    // Only the starter's own step may make it the caller (W2).
    queueMicrotask(() => { entry.fresh = false; });
    const settled: Promise<Result> = Promise.resolve()
      .then(() => work(entry.own.signal))
      .then(value => ({ ok: true as const, value }), (error: unknown) => ({ ok: false as const, error }));
    // Closed first, then classified, so no drain or snapshot sees a work that
    // has already been classified, and none misses one that has not (W-I3).
    const outcome = group.track(settled.then(result => {
      entries.delete(entry.id);
      entry.closed = true;
      if (entry.route === "owner" && !result.ok && !(entry.abandoned && honours(result.error, entry.gaveUp)))
        note({ phase: "tracked", id: entry.id, name, error: result.error });
      return result;
    }));
    return {
      id: entry.id,
      name,
      async wait({ ms, clock: waitClock, signal, deadline = new TimedOut(name, ms) }) {
        if (!entry.fresh || entry.waited)
          throw new TypeError(`Only the starter of ${name} waits for it, in the step that started it; another waiter joins`);
        entry.waited = true;
        entry.route = "caller";
        const waited = await within(outcome, ms, waitClock, signal, deadline);
        if ("ended" in waited && !entry.closed) {
          // Given up on: the owner receives what the work does from now on (W4).
          entry.route = "owner";
          entry.abandoned = true;
          entry.gaveUp = waited.ended;
          entry.own.abort(waited.ended);
          throw waited.ended;
        }
        // Settled within the wait, or in the same turn as its end: the caller's.
        const result = "result" in waited ? waited.result : await outcome;
        if (result.ok) return result.value as T;
        throw result.error;
      },
      async join({ ms, clock: joinClock, signal, deadline = new TimedOut(name, ms) }) {
        const joined = await within(outcome, ms, joinClock, signal, deadline);
        if ("ended" in joined) throw joined.ended;
        return { id: entry.id, ok: joined.result.ok };
      },
    };
  };

  const open = (): OpenWork[] => [...entries.values()].map(({ id, name, route, abandoned, startedAt }) =>
    ({ id, name, route, abandoned, openMs: clock.now() - startedAt }));

  return {
    start: register,
    track(name, work) {
      const registration = register(name, work);
      if (closed) note({ phase: "tracked", id: registration.id, name, error: new TrackedAfterRelease(registration.id, name) });
      return registration;
    },
    close() { closed = true; },
    async drain(ms) {
      const quiet = await within(group.idle().then(() => ({ ok: true as const, value: undefined })), ms, clock, undefined, null);
      return "ended" in quiet ? open() : [];
    },
    open,
  };
}
