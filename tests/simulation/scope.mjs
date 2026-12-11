// The run scope shared by the simulation and E2E suites (design §8, C1–C7): the
// one owner of what a run acquires, how it is released, and how every failure
// reaches the run's reports. All timing goes through the injected `timers`, and
// a signal arrives through the injected `process`, so the unit tests drive both.
import { rename, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { failureOf } from "../../shared/wait-all.ts";

// How long an acquisition's start may take before the scope stops waiting for
// it: a local start is a client connect or a daemon spawn, and the value it
// resolves with late is released at once.
const ACQUIRE_MS = 30_000;
// How long one release may take: a client closes, a browser shuts down, a daemon
// stops, so a release that hangs must not hold the rest.
const RELEASE_MS = 30_000;
// How long an owned operation may take before the caller stops waiting for it;
// callers pass their own limit, and this only bounds a forgotten one.
const OWN_MS = 60_000;
// How long one report write may take before the publication gives up on it.
const PUBLISH_MS = 30_000;
// How long the run's end waits for outstanding owned work before it marks what
// is left abandoned: long enough for an in-flight read to settle.
const SETTLE_MS = 15_000;

// Something was asked of a scope that has already begun ending.
export class ScopeClosed extends Error {
  name = "ScopeClosed";

  // `scope` is the scope that closed and `what` the acquisition it refused.
  constructor(scope, what) {
    super(`The scope has closed: ${what} can no longer start`);
    this.scope = scope;
    this.what = what;
  }
}

// An owned operation did not settle before its deadline.
export class TimedOut extends Error {
  name = "TimedOut";

  // `what` names the operation and `ms` the limit it passed.
  constructor(what, ms) {
    super(`${what} did not end within ${ms} ms`);
    this.what = what;
    this.ms = ms;
  }
}

// Owned work was still pending when the run took its reports.
export class Abandoned extends Error {
  name = "Abandoned";

  // `what` names the operation and `ms` the limit it had.
  constructor(what, ms) {
    super(`${what} was still pending after ${ms} ms`);
    this.what = what;
    this.ms = ms;
  }
}

// Whether a failure is the harness's own stop rather than a fault: the scope
// closing, a deadline, or an abandoned wait, also when an operation honouring
// its abort signal rejects with Node's AbortError carrying that stop as cause.
export function isExpectedStop(error) {
  if (error instanceof ScopeClosed || error instanceof TimedOut || error instanceof Abandoned) return true;
  return error?.code === "ABORT_ERR" && error.cause !== undefined && isExpectedStop(error.cause);
}

// A promise and the one function that settles it, so a wait for the work to end
// never rejects and never needs the resolver handed out through a collection.
function change() {
  let fire;
  const promise = new Promise(resolve => { fire = resolve; });
  return { promise, fire };
}

// Text a report can carry for a failure of any value, including a value that
// cannot be serialized; the serialization failure is kept, not dropped.
function describeError(error) {
  if (error instanceof Error) return error.stack ?? `${error.name}: ${error.message}`;
  try {
    return typeof error === "string" ? error : JSON.stringify(error);
  } catch (serializationError) {
    return `${String(error)} (unserializable: ${String(serializationError)})`;
  }
}

// One scope in the run's tree: the root is the run itself, and each child is a
// check or scenario whose work runs while its own releases are held.
class Scope {
  constructor(run, name) {
    this.run = run;
    this.name = name;
    this.controller = new AbortController();
    this.signal = this.controller.signal;
    this.entries = [];
    this.admissions = new Set();
    this.ending = false;
    this.ended = null;
  }

  // A scope is closed once its end begins or the run has been interrupted.
  get closed() {
    return this.ending || this.run.interrupted !== null;
  }

  // Acquires a value whose start runs under `own` and whose release the scope
  // holds from the moment it resolves; a value that resolves after the end
  // began is released at once and the acquirer gets ScopeClosed.
  acquire(name, start, release, { ms = ACQUIRE_MS } = {}) {
    const admission = (async () => {
      if (this.closed) throw new ScopeClosed(this, name);
      const started = Promise.resolve().then(() => start(this.signal));
      const value = await this.own(name, started, {
        ms,
        foreground: true,
        // The wait ended on a deadline or an interrupt but the start still
        // resolved: the scope owns the value and releases it itself.
        onLateValue: late => this.releaseLate(name, release, late),
      });
      if (this.closed) {
        await this.releaseLate(name, release, value);
        throw new ScopeClosed(this, name);
      }
      const entry = { name, release, value, handle: null };
      this.entries.push(entry);
      entry.handle = makeHandle(this, entry, name);
      return entry.handle;
    })();
    this.admissions.add(admission);
    return admission;
  }

  // Registers a release for something made synchronously; its release takes no
  // value and runs with the rest when the scope ends.
  defer(name, release) {
    this.entries.push({ name, release, value: undefined, handle: null });
  }

  // Holds an operation the caller may stop waiting for: it settles with the
  // promise before `ms`, and otherwise rejects TimedOut, runs `onTimeout`, and
  // keeps both the promise and the timeout action's late failure for the run.
  own(name, promise, { ms = OWN_MS, onTimeout, foreground = true, onLateValue, track = true } = {}) {
    const run = this.run;
    const source = Promise.resolve(promise);
    const settled = change();
    const operation = { name, ms, scope: this, pending: true, settled: settled.promise, outer: null, taken: false };
    // A release wrapper is bounded by own but is not outstanding work the
    // run's settle wait should report abandoned.
    if (track) run.owned.add(operation);
    const abortSignal = foreground ? this.signal : null;
    let done = false;
    let timer;
    let abort;
    const clear = () => {
      if (timer !== undefined) run.timers.clearTimeout(timer);
      if (abortSignal && abort) abortSignal.removeEventListener("abort", abort);
    };
    const outer = new Promise((resolve, reject) => {
      const finishResolve = value => {
        if (done) return false;
        done = true;
        clear();
        resolve(value);
        return true;
      };
      const finishReject = error => {
        if (done) return false;
        done = true;
        clear();
        reject(error);
        return true;
      };
      // A scope's own end does not cut an operation it has already taken over;
      // that operation keeps its own deadline. An interrupt ends everything.
      abort = () => {
        if (operation.taken && run.interrupted === null) return;
        finishReject(new ScopeClosed(this, name));
      };
      timer = run.timers.setTimeout(() => {
        if (!finishReject(new TimedOut(name, ms))) return;
        if (onTimeout) {
          try {
            const result = onTimeout();
            Promise.resolve(result).then(() => {}, error => run.recordFailure({ name, error }));
          } catch (error) {
            run.recordFailure({ name, error });
          }
        }
      }, ms);
      if (abortSignal) {
        if (abortSignal.aborted) {
          // An end that began before this operation started does not cut it:
          // it has a caller and its own deadline. An interrupt still does.
          if (!(this.ending && run.interrupted === null)) abort();
        } else {
          abortSignal.addEventListener("abort", abort, { once: true });
        }
      }
      source.then(
        value => {
          operation.pending = false;
          settled.fire();
          if (finishResolve(value)) return;
          if (!onLateValue) return;
          try {
            Promise.resolve(onLateValue(value)).then(() => {}, error => run.recordFailure({ name, error }));
          } catch (error) {
            run.recordFailure({ name, error });
          }
        },
        error => {
          operation.pending = false;
          settled.fire();
          // A failure after this operation settled (a deadline, an interrupt or
          // a scope's end) is the run's; one delivered in time is the caller's.
          if (done) {
            if (!isExpectedStop(error)) run.recordFailure({ name, error });
            return;
          }
          finishReject(error);
        },
      );
    });
    operation.outer = outer;
    return outer;
  }

  // Runs `work` in a child scope, then ends the child and rethrows one failure
  // combining the work's own failure with every release failure, in that order.
  async child(name, work) {
    if (this.closed) throw new ScopeClosed(this, name);
    const child = new Scope(this.run, name);
    this.run.scopes.add(child);
    const failures = [];
    let value;
    try {
      value = await work(child);
    } catch (error) {
      failures.push(error);
    }
    const releaseFailures = await child.end();
    this.run.scopes.delete(child);
    for (const failure of releaseFailures) failures.push(failure.error);
    if (failures.length > 0) throw failureOf(failures);
    return value;
  }

  // Ends the scope once: takes over work still pending, aborts the foreground
  // signal, awaits admitted starts, runs releases in reverse order, and resolves
  // their failures.
  end() {
    if (this.ended) return this.ended;
    this.ending = true;
    // Work still pending here has lost its caller (end runs after the scope's
    // work settled), so the run owns its outcome from now on.
    for (const operation of this.run.owned) {
      if (operation.scope !== this || !operation.pending || operation.taken) continue;
      operation.taken = true;
      operation.outer.catch(error => {
        // The scope's own end or the deadline is an expected stop, not a failure.
        if (isExpectedStop(error)) return;
        this.run.recordFailure({ name: operation.name, error });
      });
    }
    this.controller.abort();
    this.ended = this.finishEnd();
    return this.ended;
  }

  async finishEnd() {
    while (this.admissions.size > 0) {
      const admissions = [...this.admissions];
      this.admissions.clear();
      // A refused acquisition is its acquirer's failure; here it only has to be
      // awaited, so each outcome is read rather than discarded.
      await Promise.all(admissions.map(admission => admission.then(() => null, error => error)));
    }
    const failures = [];
    const entries = this.entries.splice(0).reverse();
    for (const entry of entries) {
      try {
        await this.own(entry.name, Promise.resolve().then(() => entry.release(entry.value)), {
          ms: RELEASE_MS,
          foreground: false,
          track: false,
        });
      } catch (error) {
        failures.push({ name: entry.name, error });
      }
    }
    return failures;
  }

  // Releases a value that arrived after the scope stopped waiting for it, and
  // keeps the release's own failure for the run.
  async releaseLate(name, release, value) {
    try {
      await release(value);
    } catch (error) {
      this.run.recordFailure({ name, error });
    }
  }

  // Registers a leak target the run's final check inspects: a port, a process
  // group or a tracked child.
  leakCheck(target) {
    this.run.leaks.push(target);
  }
}

// The handle for an acquired value: `value` follows a replacement, and
// `replace` releases the old value, calls onStopped, then starts and registers
// the new value in the entry's old position.
function makeHandle(scope, entry, name) {
  return {
    get value() {
      return entry.value;
    },
    // Releases the old value, calls onStopped, then starts and registers a new
    // value in the entry's old position; a failed old release removes the entry
    // and rejects with that failure, and a closed scope refuses the replacement.
    replace(start, { onStopped } = {}) {
      const admission = (async () => {
        if (scope.closed) throw new ScopeClosed(scope, name);
        try {
          await entry.release(entry.value);
        } catch (error) {
          const index = scope.entries.indexOf(entry);
          if (index >= 0) scope.entries.splice(index, 1);
          throw error;
        }
        if (onStopped) await onStopped();
        if (scope.closed) throw new ScopeClosed(scope, name);
        const started = Promise.resolve().then(() => start(scope.signal));
        const value = await scope.own(name, started, {
          ms: ACQUIRE_MS,
          foreground: true,
          onLateValue: late => scope.releaseLate(name, entry.release, late),
        });
        if (scope.closed) {
          await scope.releaseLate(name, entry.release, value);
          throw new ScopeClosed(scope, name);
        }
        entry.value = value;
        return entry.handle;
      })();
      scope.admissions.add(admission);
      return admission;
    },
  };
}

// The run's root scope and the ledger every failure and stop reaches.
class Run extends Scope {
  constructor({ timers = globalThis, signals = ["SIGINT", "SIGTERM"], process: proc = globalThis.process, onLateFailure } = {}) {
    super(null, "run");
    this.run = this;
    this.timers = timers;
    this.process = proc;
    this.owned = new Set();
    this.scopes = new Set([this]);
    this.leaks = [];
    this.failures = [];
    this.stops = [];
    this.checks = [];
    this.interrupted = null;
    this.snapshotted = false;
    this.onLateFailure = onLateFailure ?? (failure => {
      globalThis.process.stderr.write(`${describeError(failure.error)}\n`);
    });
    this.listeners = new Map();
    for (const name of signals) {
      const listener = () => this.handleSignal(name);
      this.listeners.set(name, listener);
      this.process.on(name, listener);
    }
  }

  // The first signal records the interrupt, sets the failing exit code and
  // aborts every open scope; the second exits at once with 130.
  handleSignal(name) {
    if (this.interrupted !== null) {
      this.process.exit(130);
      return;
    }
    this.interrupted = name;
    this.process.exitCode = 1;
    for (const scope of this.scopes) scope.controller.abort();
  }

  // Keeps a failure until the snapshot, then reports it beside the reports and
  // fails the exit code.
  recordFailure(failure) {
    if (this.snapshotted) {
      this.process.exitCode = 1;
      this.onLateFailure(failure);
      return;
    }
    this.failures.push(failure);
  }

  // Freezes the run's ledgers so a later failure cannot change what the reports
  // were rendered from.
  snapshot() {
    this.snapshotted = true;
    return {
      interrupted: this.interrupted,
      failures: this.failures.slice(),
      checks: this.checks.slice(),
      stops: this.stops.slice(),
    };
  }

  removeSignalHandlers() {
    for (const [name, listener] of this.listeners) this.process.removeListener(name, listener);
    this.listeners.clear();
  }
}

// Creates the run's root scope with its failure, stop and check ledgers and its
// signal handlers; the caller removes the handlers after publication.
export function createRun(options) {
  return new Run(options);
}

// One leak target's failure, or null when what it names is gone; a port that
// refuses, a group that no longer exists and a tracked child that exited pass.
async function leakOf(run, target) {
  if ("port" in target) {
    const port = target.port;
    const state = await portState(port);
    if (state === null) return null;
    if (state === true) return new Error(`Port ${port} still accepts connections`);
    return state;
  }
  if ("group" in target) {
    const pid = target.group.pid;
    try {
      run.process.kill(-pid, 0);
      return new Error(`Process group ${pid} still exists`);
    } catch (error) {
      if (error.code === "ESRCH") return null;
      return error;
    }
  }
  if ("child" in target) {
    const child = target.child.child;
    if (child.exitCode !== null || child.signalCode !== null) return null;
    return new Error(`Child ${target.child.pid} has not exited`);
  }
  return null;
}

// Whether anything accepts on `port`: true when it does, null when the port
// refuses (ECONNREFUSED), and the error when the check could not tell.
function portState(port) {
  return new Promise(resolve => {
    let settled = false;
    let socket;
    const done = result => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(result);
    };
    socket = createConnection({ port, host: "127.0.0.1" });
    socket.once("connect", () => done(true));
    socket.once("error", error => done(error.code === "ECONNREFUSED" ? null : error));
  });
}

// Waits up to `settleMs` for owned work still pending, and returns the
// operations that were still pending when the limit passed.
async function settleOwned(run, settleMs) {
  const pending = () => [...run.owned].filter(operation => operation.pending);
  if (pending().length === 0) return [];
  const deadline = change();
  const handle = run.timers.setTimeout(() => deadline.fire(), settleMs);
  await Promise.race([Promise.all(pending().map(operation => operation.settled)).then(() => {}), deadline.promise]);
  run.timers.clearTimeout(handle);
  return pending();
}

// Runs a whole suite's work: records its failure, ends the run, runs the
// post-release checks, the leak check, retention and the settle wait, then
// snapshots and publishes the outcome.
export async function runScope(work, { run, postRelease, retention, publish, settleMs = SETTLE_MS }) {
  const outcome = { interrupted: run.interrupted, failures: run.failures, checks: run.checks, stops: run.stops };
  try {
    await work(run);
  } catch (error) {
    run.failures.push({ phase: "work", error });
  }
  let releaseFailures;
  try {
    releaseFailures = await run.end();
  } catch (error) {
    releaseFailures = [{ name: "run", error }];
  }
  for (const failure of releaseFailures) run.failures.push({ phase: "release", name: failure.name, error: failure.error });
  if (postRelease) {
    try {
      await postRelease(run);
    } catch (error) {
      run.failures.push({ phase: "post-release", error });
    }
  }
  for (const target of run.leaks) {
    const error = await leakOf(run, target);
    if (error) run.failures.push({ phase: "leak", error });
  }
  if (retention) {
    try {
      await retention(outcome);
    } catch (error) {
      run.failures.push({ phase: "retention", error });
    }
  }
  for (const operation of await settleOwned(run, settleMs)) {
    run.failures.push({ phase: "abandoned", name: operation.name, error: new Abandoned(operation.name, operation.ms) });
  }
  Object.assign(outcome, run.snapshot());
  outcome.result = outcome.interrupted || outcome.failures.length > 0 ? "failed" : "passed";
  if (publish) await publish(outcome);
  return outcome;
}

// Reports a failed report write where no report can carry it: stderr, with the
// failing exit code.
function reportWriteFailure(run, error) {
  if (run.process) run.process.exitCode = 1;
  globalThis.process.stderr.write(`${describeError(error)}\n`);
}

// Writes every report from one snapshot, one writer per destination through a
// temporary file and a rename; a first signal before all renames landed marks
// the snapshot interrupted and publishes every file again with a new generation.
export async function publishReports(run, outcome, files) {
  let generation = 0;
  const interruptedAtStart = run.interrupted;
  const write = async (file, gen) => {
    const temporary = `${file.path}.tmp-${gen}`;
    try {
      await writeFile(temporary, file.render(outcome));
      // A superseded attempt never renames over a newer generation's file.
      if (gen !== generation) return;
      await rename(temporary, file.path);
    } catch (error) {
      reportWriteFailure(run, error);
    }
  };
  const publishOnce = async () => {
    generation += 1;
    const gen = generation;
    const writes = files.map(file => run.own(`publish ${file.path}`, write(file, gen), {
      ms: PUBLISH_MS,
      foreground: false,
    }));
    const outcomes = await Promise.all(writes.map(writeResult => writeResult.then(() => null, error => error)));
    for (const error of outcomes) if (error) reportWriteFailure(run, error);
  };
  await publishOnce();
  if (run.interrupted !== null && interruptedAtStart === null) {
    outcome.interrupted = run.interrupted;
    await publishOnce();
  }
}
