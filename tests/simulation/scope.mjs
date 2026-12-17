// The run of a simulation or E2E suite: what it acquires, how that is released,
// and how every failure reaches its reports (docs/testing.md, "The run").
//
// A runner is sequential: a promise is awaited where it is made, so when a
// scope ends none of its work is still running, and the only place work can be
// left behind is a wait that reached its limit (`bounded`). That is why a scope
// is no more than a list of releases, an interrupt no more than an abort of the
// run's signal, and the run's end one function read from top to bottom.
import { renameSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { inspect } from "node:util";
import { DeadlineExceeded, Stopped, bounded as deadlineWait, pause as pauseFor } from "../../server/deadline.ts";
import { failureOf } from "../../shared/wait-all.ts";

// How long one release may take: a client closes, a browser shuts down, a
// daemon stops. A release that hangs must not hold the rest.
const RELEASE_MS = 30_000;
// How long the run's whole end may take, from its first release to its
// reports: every stop in a run at its own limit still fits, and a run that
// cannot end still reports and exits.
const TEARDOWN_MS = 300_000;
// How long the leak check waits for a port to answer or refuse.
const PORT_MS = 5000;
// The pause between two attempts of a polling wait.
const POLL_MS = 150;

// Every wait and the run read time only from the clock they are given (the
// harness clock, tests/simulation/real-clock.mjs in a runner, a fake in a
// test). One started without it fails at once and starts nothing.
const missingClock = what => new TypeError(`${what} needs the run's clock`);

// A wait reached its limit. The work it waited for may still be running.
export class TimedOut extends Error {
  name = "TimedOut";

  // `what` names the work and `ms` the limit it passed.
  constructor(what, ms) {
    super(`${what} did not end within ${ms} ms`);
    this.what = what;
    this.ms = ms;
  }
}

// A polling wait did not see its condition before its deadline.
export class WaitTimedOut extends TimedOut {
  name = "WaitTimedOut";

  // `label` names the condition, `timeout` the limit, and `cause` the last
  // failure the caller asked to retry, when there was one.
  constructor(label, timeout, cause) {
    super(label, timeout);
    this.message = `Timed out: ${label} after ${timeout} ms`;
    this.label = label;
    this.timeout = timeout;
    this.cause = cause;
  }
}

// The run was told to stop by `signal`.
export class Interrupted extends Error {
  name = "Interrupted";

  constructor(signal) {
    super(`Interrupted by ${signal}`);
    this.signal = signal;
  }
}

// Something was to be held after the run's work had ended.
export class RunEnded extends Error {
  name = "RunEnded";
}

// The one rejection a step the run still holds when its work ends is settled with.
export class RunEndedHolding extends Error {
  name = "RunEndedHolding";
}

// Text for stderr for a failure of any value.
const textOf = error => (error instanceof Error ? error.stack ?? `${error.name}: ${error.message}` : String(error));

// The run of this process, once a runner script has started it (`runProcess`).
// A runner is one process with one run, so what a wait its scenarios start
// without naming a run leaves behind is noted there.
let processRun = null;

// A failure with no caller goes to the process's run, and without one still
// fails the process, on stderr.
function noteAnywhere(failure) {
  if (processRun) {
    processRun.note(failure);
    return;
  }
  process.exitCode = 1;
  process.stderr.write(`${textOf(failure.error)}\n`);
}

// Waits for `work(signal)` up to `ms`, or until `signal` aborts. At either the
// wait rejects (with `deadline`, or with the abort's reason), aborts the
// work's own signal with that same error, and stops following the work: a
// failure the work ends with later goes to `note`, unless it is that very
// error or carries it as its cause, which is the work honouring the abort.
// Work that fails in time reaches the caller alone.
export function bounded(what, work, { ms, signal, clock, note = noteAnywhere, deadline = new TimedOut(what, ms) }) {
  if (!clock) return Promise.reject(missingClock(`bounded wait "${what}"`));
  if (signal?.aborted) return Promise.reject(signal.reason);
  const own = new AbortController();
  // The error this wait gave up with, once it has.
  let gaveUp;
  // The work's own failure, so a deadline it fails with is not taken for this wait's.
  let failed = false;
  const started = Promise.resolve().then(() => work(own.signal)).catch(error => { failed = true; throw error; });
  const late = error => {
    if (error === gaveUp || error?.cause === gaveUp) return;
    note({ phase: "late", name: what, error });
  };
  return deadlineWait(started, ms, clock, late, signal).catch(error => {
    if (failed) throw error;
    if (error instanceof DeadlineExceeded) gaveUp = deadline;
    else if (error instanceof Stopped) gaveUp = signal.reason;
    else throw error;
    own.abort(gaveUp);
    throw gaveUp;
  });
}

// A pause of `ms` that an abort of `signal` ends with its reason.
export async function pause(ms, { signal, clock } = {}) {
  if (!clock) throw missingClock("pause");
  try {
    await pauseFor(ms, clock, signal);
  } catch (error) {
    if (error instanceof Stopped) throw signal.reason;
    throw error;
  }
}

// Polls `fn` until it returns a truthy value or `timeout` passes. `fn` gets a
// signal aborted when the wait ends. A falsy value means "not yet"; a thrown
// error rejects at once unless `retry` names it, so a wait retries only what
// its caller knows to be "not yet". `signal` is the caller's: the run's for
// work, none for a step after the work, so an interrupt never cuts teardown.
export async function waitFor(fn, label, timeout, { retry, signal, clock, note = noteAnywhere } = {}) {
  if (!clock) throw missingClock(`wait "${label}"`);
  const until = clock.now() + timeout;
  let lastRetried;
  for (;;) {
    const left = until - clock.now();
    const deadline = new WaitTimedOut(label, timeout, lastRetried);
    if (left <= 0) throw deadline;
    try {
      const value = await bounded(label, attemptSignal => fn({ signal: attemptSignal }), { ms: left, signal, clock, note, deadline });
      if (value) return value;
    } catch (error) {
      if (error === deadline || (signal?.aborted && error === signal.reason)) throw error;
      if (!retry?.(error)) throw error;
      lastRetried = error;
    }
    await pause(Math.min(POLL_MS, Math.max(0, until - clock.now())), { signal, clock });
  }
}

// The releases one function call registered, in order. Only the function that
// opened the scope ends it (`within`, or the run for its root), after the work
// inside has settled, so a scope has no end of its own to call.
class Scope {
  #releases = [];

  constructor(run) {
    this.run = run;
    this.signal = run.signal;
  }

  // Registers the release of something that already exists. The release is
  // told whether a release before it in this scope's end failed (`failed`),
  // for one that guards what the others leave behind.
  add(name, release, { ms = RELEASE_MS } = {}) {
    this.#releases.push({ name, release, ms });
  }

  // Acquires a value and registers its release. `acquire` gets the run's
  // signal, and undoes its own partial work before it rejects. Nothing starts
  // once the run is interrupted; a value acquired across the interrupt is
  // registered like any other and released in its turn.
  async use(name, acquire, release, options) {
    this.signal.throwIfAborted();
    const value = await acquire(this.signal);
    this.add(name, state => release(value, state), options);
    return value;
  }

  // Runs `work` in a child scope, releases what it registered, and gives back
  // its value or throws its failure together with every release failure.
  async within(work) {
    this.signal.throwIfAborted();
    const child = new Scope(this.run);
    const failures = [];
    let value;
    try {
      value = await work(child);
    } catch (error) {
      failures.push(error);
    }
    for (const failure of await child.release()) failures.push(failure.error);
    if (failures.length > 0) throw failureOf(failures);
    return value;
  }

  // Runs every release in reverse order, each up to its limit, and resolves
  // the failures. `keep` gets each failure as it happens, for a caller that
  // must hold them even if a later release never returns. The run's signal is
  // not passed: an interrupt never cuts a release.
  async release(keep) {
    const failures = [];
    for (const { name, release, ms } of this.#releases.splice(0).reverse()) {
      try {
        await bounded(`release ${name}`, () => release({ failed: failures.length > 0 }), { ms, clock: this.run.clock, note: this.run.note });
      } catch (error) {
        const failure = { phase: "release", name, error };
        failures.push(failure);
        keep?.(failure);
      }
    }
    return failures;
  }
}

// An outcome as a report keeps it: each failure as text that carries its
// causes, grouped errors and fields, and `error` as the first of them (or the
// interrupt), for a reader who wants one line.
export function reported(outcome) {
  const failures = outcome.failures.map(({ phase, name, error }) => ({ phase, ...(name ? { name } : {}), error: inspect(error, { depth: 6 }) }));
  const error = failures[0]?.error ?? (outcome.interrupted ? `Interrupted by ${outcome.interrupted}` : undefined);
  return { result: outcome.result, interrupted: outcome.interrupted, failures, ...(error === undefined ? {} : { error }) };
}

// Writes one report file whole or not at all, without yielding: no signal and
// no other write can come between its steps.
export function writeReport(path, text) {
  const temporary = `${path}.tmp`;
  writeFileSync(temporary, text);
  renameSync(temporary, path);
}

// One leak target's failure, or null when what it names is gone: a port that
// refuses, a process group that no longer exists, a child that has exited.
async function leakOf(run, proc, target) {
  if ("port" in target) {
    const state = await bounded(`port ${target.port}`, () => portState(target.port), { ms: PORT_MS, clock: run.clock, note: run.note });
    if (state === null) return null;
    return state === true ? new Error(`Port ${target.port} still accepts connections`) : state;
  }
  if ("group" in target) {
    const pid = target.group.pid;
    try {
      proc.kill(-pid, 0);
      return new Error(`Process group ${pid} still exists`);
    } catch (error) {
      return error.code === "ESRCH" ? null : error;
    }
  }
  const child = target.child.child;
  return child.exitCode !== null || child.signalCode !== null ? null : new Error(`Child ${target.child.pid} has not exited`);
}

// Whether anything accepts on `port`: true when it does, null when the port
// refuses, and the error when the check could not tell.
function portState(port) {
  return new Promise(resolve => {
    const socket = createConnection({ port, host: "127.0.0.1" });
    socket.once("connect", () => { socket.destroy(); resolve(true); });
    socket.once("error", error => { socket.destroy(); resolve(error.code === "ECONNREFUSED" ? null : error); });
  });
}

// Runs a whole suite: `work(root)`, then the root's releases, the post-release
// checks, the leak check and retention, then `publish(outcome)` and the exit.
//
// - A failure of any step is kept and the next step still runs; the outcome is
//   `failed` when there is any failure or an interrupt, and the exit code
//   follows it.
// - The first SIGINT or SIGTERM aborts the run's signal with `Interrupted`.
//   Whatever is waiting on it rejects and the run ends as on any failure,
//   without the post-release checks and retention. A second signal, or one
//   after the reports are written, exits at once with 130.
// - `publish` is synchronous and runs once, so a report is never half
//   written, rewritten or overtaken. A failure noted after it goes to stderr
//   with a failing exit code.
// - One limit covers everything after the work (`teardownMs`): past it the run
//   publishes a failed outcome and exits. The limits inside it say what hung;
//   that the run ends rests on this one.
// - The run exits by itself once published, so work a wait left behind cannot
//   hold the process open.
// - `clock` is required: the run and every wait in it read time from it.
export async function runHarness(work, { publish, postRelease, leakCheck, retention, teardownMs = TEARDOWN_MS,
  clock, process: proc = process, signals = ["SIGINT", "SIGTERM"], adopt }) {
  if (!clock) throw missingClock("the run");
  const controller = new AbortController();
  const failures = [];
  let interrupted = null;
  let outcome = null;
  const note = failure => {
    if (outcome === null) {
      failures.push(failure);
      return;
    }
    proc.exitCode = 1;
    proc.stderr.write(`${textOf(failure.error)}\n`);
  };
  const run = { signal: controller.signal, clock, note, leaks: [] };
  adopt?.(run);
  for (const name of signals) {
    proc.on(name, () => {
      if (interrupted !== null || outcome !== null) {
        proc.exit(130);
        return;
      }
      interrupted = name;
      controller.abort(new Interrupted(name));
    });
  }
  const finish = () => {
    if (outcome !== null) return;
    outcome = { result: interrupted !== null || failures.length > 0 ? "failed" : "passed", interrupted, failures: failures.slice() };
    if (outcome.result === "failed") proc.exitCode = 1;
    try {
      const written = publish(outcome);
      if (written !== undefined) throw new TypeError("publish must write its reports synchronously and return nothing");
    } catch (error) {
      proc.exitCode = 1;
      proc.stderr.write(`${textOf(error)}\n`);
    }
  };
  const step = async (phase, fn) => {
    try {
      await fn();
    } catch (error) {
      failures.push({ phase, error });
    }
  };

  const root = new Scope(run);
  await step("work", () => work(root));
  const watchdog = clock.setTimeout(() => {
    failures.push({ phase: "teardown", error: new TimedOut("the run's end", teardownMs) });
    finish();
    proc.exit(1);
  }, teardownMs);
  // Each release failure is kept as it happens: the watchdog reports what it has.
  await root.release(failure => failures.push(failure));
  if (postRelease && interrupted === null) await step("post-release", () => postRelease(run));
  await step("leak", async () => {
    if (leakCheck) await leakCheck(run);
    for (const target of run.leaks) {
      const leak = await leakOf(run, proc, target);
      if (leak) failures.push({ phase: "leak", error: leak });
    }
  });
  if (retention && interrupted === null && failures.length === 0) await step("retention", () => retention(run));
  clock.clearTimeout(watchdog);
  if (outcome !== null) return outcome;
  finish();
  // The exit waits for what was already written to the two streams.
  await new Promise(resolve => { proc.stdout.write("", resolve); });
  await new Promise(resolve => { proc.stderr.write("", resolve); });
  proc.exit(proc.exitCode ?? 0);
  return outcome;
}

// Runs a runner script's whole suite as this process's run (see `processRun`).
export function runProcess(work, options) {
  return runHarness(work, { ...options, adopt: run => { processRun = run; } });
}
