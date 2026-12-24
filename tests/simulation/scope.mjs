// The run of a simulation or E2E suite: what it acquires, how that is released,
// and how every failure reaches its reports (docs/testing.md, "The run").
//
// A runner is sequential: a promise is awaited where it is made, so when a
// scope ends none of its steps is still running. What can still run is work
// the run owns (`run.start`, `run.track`): every wait registers its work there
// from its start to its end (tests/support/tracked.ts), and so does work a
// callback starts. So a scope is no more than a list of releases, an
// interrupt no more than an abort of the run's signal, and the run's end one
// function read from top to bottom (Table B of the run's design): holds, then
// releases, then a drain of the owned work, then the checks and the reports.
import { renameSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { once } from "node:events";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import { Stopped, pause as pauseFor } from "../../server/runtime/deadline.ts";
import { MINUTE_MS, SECOND_MS } from "../../shared/units.ts";
import { failureOf } from "../../shared/wait-all.ts";
import { EndedHolding } from "../support/gate.ts";
import { TimedOut, Unsettled, trackedWorks } from "../support/tracked.ts";
import { hasExited } from "./process-tree.mjs";

export { TimedOut };

// How long one release may take: a client closes, a browser shuts down, a
// daemon stops. A release that hangs must not hold the rest.
const RELEASE_MS = 30 * SECOND_MS;
// How long the run's whole end may take, from its first release to its
// reports: every stop in a run at its own limit still fits, and a run that
// cannot end still reports and exits.
const TEARDOWN_MS = 5 * MINUTE_MS;
// How long the leak check waits for a port to refuse, from its first dial. A
// daemon that was killed can leave its listener accepting for a moment while
// the OS takes the process apart. The worst delay forced on Windows was 2.3 s,
// a real daemon's a few milliseconds. A process that outlives the run never
// refuses, so a longer limit would only report it later.
const PORT_RELEASE_MS = 5 * SECOND_MS;
// How long the run waits, after its releases, for the work it owns to settle:
// a model request or an approval still in flight ends within seconds once the
// daemon and the browser are gone, so this bounds only work that hangs.
const DRAIN_MS = 30 * SECOND_MS;
// How often, and how far apart, removing the temporary root is tried again: a
// Windows handle that closes late gets time to go.
const REMOVE_RETRIES = 12;
const REMOVE_RETRY_DELAY_MS = 400;
// How long removing the temporary root may take, its retries included.
const REMOVE_MS = MINUTE_MS;
// Removes a run's temporary root, retrying a Windows handle that closes late.
const removeTree = path => rm(path, { recursive: true, force: true, maxRetries: REMOVE_RETRIES, retryDelay: REMOVE_RETRY_DELAY_MS });
// The pause between two attempts of a polling wait.
const POLL_MS = 150;

// What a wait and the run need from an owner, clock or port registry: a
// component started without a required dependency fails with MissingDependency
// naming the dependency, so a test tells which check fired.
export class MissingDependency extends TypeError {
  name = 'MissingDependency';

  constructor(what, dependency, description) {
    super(`${what} needs ${description}`);
    this.dependency = dependency;
  }
}

// Every wait and the run read time only from the clock they are given (the
// harness clock, tests/simulation/real-clock.mjs in a runner, a fake in a
// test), and a wait registers its work with the owner it is given. One started
// without either fails at once and starts nothing.
const missingClock = what => new MissingDependency(what, 'clock', "the run's clock");
const missingOwner = what => new MissingDependency(what, 'owner', 'the owner of its work');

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

// Something was to be held after the run's work had ended: nothing is held
// after the end.
export class RunEnded extends Error {
  name = "RunEnded";

  constructor() {
    super("The run's work has ended: a step can no longer be held");
  }
}

// The one rejection a step the run still holds when its work ends is settled
// with, so the code waiting on it takes its failure path; an EndedHolding, so
// that code can tell its owner's end by type.
export class RunEndedHolding extends EndedHolding {
  name = "RunEndedHolding";

  constructor() {
    super("The run's work ended while holding this step");
  }
}

// What the leak check found still there once the run had ended: a port that
// still accepts at its limit, a process group that exists, or a child that has not exited.
export class Leaked extends Error {
  name = "Leaked";

  constructor(kind, id) {
    super(kind === "port" ? `Port ${id} still accepts connections`
      : kind === "group" ? `Process group ${id} still exists` : `Child ${id} has not exited`);
    this.kind = kind;
    this.id = id;
  }
}

// At the limit the probe was still connecting to itself, leaving the port's
// status unknown.
export class InconclusivePortProbe extends Error {
  name = "InconclusivePortProbe";

  constructor(port) {
    super(`Port ${port} could not be told apart from its own connection`);
    this.port = port;
  }
}

// Text for stderr for a failure of any value.
const textOf = error => (error instanceof Error ? error.stack ?? `${error.name}: ${error.message}` : String(error));

// One list of what the run saw. An entry before the reports are published
// joins it; a late entry cannot reach them, so it goes to stderr with the
// list's name as one line and leaves the exit code alone.
class EvidenceList extends Array {
  static get [Symbol.species]() { return Array; }

  #name;
  #isPublished;
  #proc;

  constructor(name, { isPublished, proc }) {
    super();
    this.#name = name;
    this.#isPublished = isPublished;
    this.#proc = proc;
  }

  push(...entries) {
    if (!this.#isPublished()) return super.push(...entries);
    for (const entry of entries) this.#proc.stderr.write(`${this.#name}: ${inspect(entry, { depth: 6 })}\n`);
    return 0;
  }
}

// Waits for `work(signal)` up to `ms`, or until `signal` aborts, and registers
// the work with `owner` from its start to its end (W0-W7 of tracked.ts). At
// either end the wait rejects (with `deadline`, or with the abort's reason)
// and aborts the work's own signal with that same error; what the work ends
// with after that goes to the owner, unless it honours the abort. Work that
// settles in time reaches the caller alone. A caller whose signal has already
// aborted starts nothing and registers nothing.
export function bounded(what, work, { ms, signal, clock, owner, deadline }) {
  if (!clock) return Promise.reject(missingClock(`bounded wait "${what}"`));
  if (!owner) return Promise.reject(missingOwner(`bounded wait "${what}"`));
  if (signal?.aborted) return Promise.reject(signal.reason);
  return owner.start(what, work).wait({ ms, clock, signal, deadline });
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
export async function waitFor(fn, label, timeout, { retry, signal, clock, owner } = {}) {
  if (!clock) throw missingClock(`wait "${label}"`);
  if (!owner) throw missingOwner(`wait "${label}"`);
  signal?.throwIfAborted();
  const until = clock.now() + timeout;
  let lastRetried;
  for (;;) {
    const left = until - clock.now();
    const deadline = new WaitTimedOut(label, timeout, lastRetried);
    if (left <= 0) throw deadline;
    try {
      const value = await bounded(label, attemptSignal => fn({ signal: attemptSignal }), { ms: left, signal, clock, owner, deadline });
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

  #releaseFailed;

  // `releaseFailed` tells the run of any release that failed, here or in a
  // scope within this one, whoever takes the failure itself.
  constructor(run, releaseFailed) {
    this.run = run;
    this.signal = run.signal;
    this.#releaseFailed = releaseFailed;
  }

  // Registers the release of something that already exists.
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
    this.add(name, () => release(value), options);
    return value;
  }

  // Runs `work` in a child scope, releases what it registered, and gives back
  // its value or throws its failure together with every release failure.
  async within(work) {
    this.signal.throwIfAborted();
    const child = new Scope(this.run, this.#releaseFailed);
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
        await bounded(`release ${name}`, () => release(), { ms, clock: this.run.clock, owner: this.run });
      } catch (error) {
        const failure = { phase: "release", name, error };
        failures.push(failure);
        this.#releaseFailed();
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
  const failures = outcome.failures.map(({ phase, id, name, error }) => ({ phase, ...(id ? { id } : {}), ...(name ? { name } : {}),
    error: inspect(error, { depth: 6 }) }));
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

// Binds `server` on loopback port 0 and registers the port it chose with
// `ports` before resolving. A bind that fails rejects with its error and
// registers nothing.
export async function listenLoopback(ports, server, what) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  ports.port(port, what);
  return port;
}

// One leak target's failure, or null when what it names is gone: a port that
// refuses, a process group that no longer exists, a child that has exited.
async function leakOf(run, proc, target, connect) {
  if ("port" in target) {
    try {
      await portRefuses(run, target, connect);
      return null;
    } catch (error) {
      return error;
    }
  }
  if ("group" in target) {
    const pid = target.group.pid;
    try {
      proc.kill(-pid, 0);
      return new Leaked("group", pid);
    } catch (error) {
      return error.code === "ESRCH" ? null : error;
    }
  }
  return hasExited(target.child.child) ? null : new Leaked("child", target.child.pid);
}

// One dial of the port, settled by its first event only: the flat endpoint
// sample captured before the socket is destroyed, or the socket's error.
function dial({ port, connect }) {
  return new Promise(resolve => {
    const socket = connect({ port, host: "127.0.0.1" });
    let settled = false;
    socket.once("connect", () => {
      if (settled) return;
      settled = true;
      const sample = {
        localAddress: socket.localAddress, localFamily: socket.localFamily, localPort: socket.localPort,
        remoteAddress: socket.remoteAddress, remoteFamily: socket.remoteFamily, remotePort: socket.remotePort,
      };
      socket.destroy();
      resolve({ sample });
    });
    socket.once("error", error => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve({ error });
    });
  });
}

// Whether a dial connected to itself: only a full IPv4 loopback tuple with
// `port` at both ends can be that.
const isSelfConnection = (sample, port) => sample.localAddress === "127.0.0.1" && sample.localFamily === "IPv4" && sample.localPort === port
  && sample.remoteAddress === "127.0.0.1" && sample.remoteFamily === "IPv4" && sample.remotePort === port;

// Resolves once `port` refuses. A dial that connects, to a listener or to
// itself, is kept as evidence and the port is dialled again until the limit,
// where the last dial decides: Leaked when something accepted it,
// InconclusivePortProbe when it was the probe itself, and the wait's own
// timeout when it had no answer. Any other socket error is the probe's failure.
// An answer after the limit cannot pass: it is kept marked `late`, and a
// listener or an error reaches the run as the late work's own failure.
async function portRefuses(run, { port, what }, connect) {
  const { clock } = run;
  const startedAt = clock.now();
  let attempt = 0;
  // What the last dial came to: "accepted", "self", or "unanswered" so far.
  let last;
  const record = (result, details) => {
    const at = clock.now();
    run.evidence.diagnostics.push(Object.freeze({ what, port, attempt, at, elapsedMs: at - startedAt, result, ...details }));
  };
  const refused = async ({ signal }) => {
    const answered = (result, details) => { record(result, signal.aborted ? { ...details, late: true } : details); };
    attempt += 1;
    last = "unanswered";
    const { sample, error } = await dial({ port, connect });
    if (error?.code === "ECONNREFUSED") {
      if (attempt > 1 || signal.aborted) answered("refused", { code: error.code });
      return true;
    }
    if (error !== undefined) {
      answered("error", { code: error.code });
      throw error;
    }
    last = isSelfConnection(sample, port) ? "self" : "accepted";
    answered(last, sample);
    if (signal.aborted && last === "accepted") throw new Leaked("port", port);
    return false;
  };
  try {
    await waitFor(refused, `port ${port}`, PORT_RELEASE_MS, { clock, owner: run });
  } catch (error) {
    if (!(error instanceof WaitTimedOut)) throw error;
    record("deadline", { last });
    if (last === "accepted") throw new Leaked("port", port);
    if (last === "self") throw new InconclusivePortProbe(port);
    throw error;
  }
}

// Runs a whole suite: `work(root)`, then the run's end (Table B of the run's
// design), then `publish(outcome)` and the exit.
//
// - `run` is the owner of everything the suite starts: `run.hold(end)` holds
//   a step (held() and gate() in tests/support/gate.ts take it), `run.defer`
//   registers a release on the root scope, `run.start` and `run.track`
//   register work (every wait registers its work through `run.start`), and
//   `run.tempRoot(prefix)` makes the run's temporary root. `run.evidence` is
//   what the reports are written from, filled as things happen; after `publish`
//   an entry goes to stderr with its list, never to the outcome or exit code.
// - The end: every step still held is settled with the run's one
//   RunEndedHolding, then the releases run, then the run takes no new work
//   without noting it (TrackedAfterRelease) and waits up to `drainMs` for
//   what it owns to settle, then every registered leak target is probed. The
//   temporary root is removed, as one work the run owns (`removal of
//   <root>`), only after a run with no failure, no interrupt and no work
//   still open; `remove` is the host's (a fake in a test).
// - `run.takeNativeSlot(acquire)` takes this machine's slot for native runs
//   (`acquireNativeSlot` in execution.mjs), so the next run does not start
//   beside what this one left. It goes back after the leak checks, and stays
//   when a release, a held step or a process stop failed, a work outlasted the
//   drain or something leaked. A failed check or an interrupt alone gives it
//   back.
// - A failure of any step is kept and the next step still runs; the outcome is
//   `failed` when there is any failure or an interrupt, and the exit code
//   follows it. A work still open when the reports are written is named once,
//   in one Unsettled, and fails the run.
// - The first SIGINT or SIGTERM aborts the run's signal with `Interrupted`.
//   Whatever is waiting on it rejects and the run ends as on any failure,
//   keeping the root; no step after the work
//   takes the signal, so the end goes on. Once a clean end has committed to
//   removing its root, a signal is late: it is written to stderr once and the
//   removal goes on. A second signal, or one after the reports are written,
//   exits at once with 130.
// - `publish` is synchronous and runs once, so a report is never half
//   written, rewritten or overtaken. A failure noted after it goes to stderr
//   with a failing exit code.
// - One limit covers everything after the work (`teardownMs`): past it the run
//   publishes a failed outcome, naming what was still running, and exits. The
//   limits inside it say what hung; that the run ends rests on this one.
// - The run exits by itself once published, so work left running cannot hold
//   the process open.
// - `clock` is required: the run and every wait in it read time from it.
export async function runHarness(work, { publish, teardownMs = TEARDOWN_MS, drainMs = DRAIN_MS, clock,
  process: proc = process, signals = ["SIGINT", "SIGTERM"], remove = removeTree, connect = createConnection }) {
  if (!clock) throw missingClock("the run");
  const controller = new AbortController();
  const failures = [];
  let interrupted = null;
  let outcome = null;
  let workEnded = false;
  let published = false;
  // The temporary root while it exists.
  let root = null;
  // Set in the same step the run commits to removing its root, before its
  // removal is awaited: a signal from then on is late and does not abort it.
  let removing = false;
  let lateSignal = null;
  // Set once something this run started may still be running.
  let mayRemain = false;
  const remains = () => { mayRemain = true; };
  const note = failure => {
    if (failure.phase === "stop") remains();
    if (outcome === null) {
      failures.push(failure);
      return;
    }
    proc.exitCode = 1;
    proc.stderr.write(`${textOf(failure.error)}\n`);
  };
  const works = trackedWorks({ note, clock });
  const holds = [];
  const evidenceList = name => new EvidenceList(name, { isPublished: () => published, proc });
  const run = {
    signal: controller.signal, clock, note, leaks: [],
    evidence: { daemonStarts: evidenceList("daemonStarts"), daemonStops: evidenceList("daemonStops"),
      diagnostics: evidenceList("diagnostics"), approvals: evidenceList("approvals") },
    port(port, what) { run.leaks.push({ port, what }); },
    hold(end) {
      if (workEnded) throw new RunEnded();
      holds.push(end);
    },
    defer(release) { rootScope.add(release.name || "deferred release", release); },
    start: works.start,
    track: works.track,
    async tempRoot(prefix) {
      if (root !== null) throw new TypeError("A run has one temporary root");
      root = await mkdtemp(join(tmpdir(), prefix));
      return root;
    },
    async takeNativeSlot(acquire) { await slotScope.use("native slot", () => acquire(clock), release => release()); },
  };
  const rootScope = new Scope(run, remains);
  const slotScope = new Scope(run, remains);
  for (const name of signals) {
    proc.on(name, () => {
      if (interrupted !== null || outcome !== null || lateSignal !== null) {
        proc.exit(130);
        return;
      }
      if (removing) {
        lateSignal = name;
        proc.stderr.write(`${name} is late: it came after the run committed to removing its root; the removal goes on\n`);
        return;
      }
      interrupted = name;
      controller.abort(new Interrupted(name));
    });
  }
  const finish = () => {
    if (outcome !== null) return;
    // Whatever is still running is named once, as it is at this moment.
    const open = works.open();
    if (open.length > 0) failures.push({ phase: "unsettled", error: new Unsettled(open) });
    outcome = { result: interrupted !== null || failures.length > 0 ? "failed" : "passed", interrupted, failures: failures.slice(),
      evidence: run.evidence, ...(root === null ? {} : { root }) };
    if (outcome.result === "failed") proc.exitCode = 1;
    published = true;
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
      // The work can fail and leave nothing; a step of the end that failed may not have ended what it was to end.
      if (phase !== "work") remains();
    }
  };

  await step("work", () => work(rootScope));
  workEnded = true;
  const watchdog = clock.setTimeout(() => {
    failures.push({ phase: "teardown", error: new TimedOut("the run's end", teardownMs) });
    finish();
    proc.exit(1);
  }, teardownMs);
  // Every step still held is settled before any release runs.
  const ending = new RunEndedHolding();
  for (const end of holds.splice(0)) await step("hold", () => end(ending));
  // Each release failure is kept as it happens: the watchdog reports what it has.
  await rootScope.release(failure => failures.push(failure));
  works.close();
  // What is still open after the drain stays open: it is named at publication.
  await step("tracked", async () => { if ((await works.drain(drainMs)).length > 0) remains(); });
  for (const target of run.leaks) {
    const leak = await leakOf(run, proc, target, connect);
    if (!leak) continue;
    failures.push({ phase: "leak", error: leak });
    remains();
  }
  if (!mayRemain && works.open().length === 0) {
    await slotScope.release(failure => failures.push(failure));
    // A return that outlasted its limit gets the drain every other release has.
    await step("tracked", () => works.drain(drainMs));
  }
  // A work still running may still need the root.
  if (root !== null && interrupted === null && failures.length === 0 && works.open().length === 0) {
    const removingRoot = root;
    // The decision and the commit are one synchronous step: a signal after it
    // is late and the removal goes on.
    removing = true;
    await step("removal", async () => {
      await bounded(`removal of ${removingRoot}`, () => remove(removingRoot), { ms: REMOVE_MS, clock, owner: run });
      root = null;
    });
  }
  clock.clearTimeout(watchdog);
  if (outcome !== null) return outcome;
  finish();
  // The exit waits for what was already written to the two streams.
  await new Promise(resolve => { proc.stdout.write("", resolve); });
  await new Promise(resolve => { proc.stderr.write("", resolve); });
  proc.exit(proc.exitCode ?? 0);
  return outcome;
}
