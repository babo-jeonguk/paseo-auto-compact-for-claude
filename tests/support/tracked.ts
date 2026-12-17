import type { Timers } from "../../server/deadline";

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

export function trackedWorks(_options: { note: (failure: TrackedNote) => void; clock: WorkClock }): TrackedWorks {
  throw new Error("not implemented");
}
