// Process stop in the harness: spawn a child in its own group, request a stop,
// wait a bounded time for the direct child, force the tree, wait again, and
// give back one outcome. Each function runs its steps in order and awaits each
// one; a `run` supplies the clock, the sink for failures with no caller, the
// list its leak check reads and the registration of the work it waits for
// (`run.start`). Every OS call goes through the injected `host`, so the unit
// tests drive it.
import { spawn as nodeSpawn, spawnSync as nodeSpawnSync } from "node:child_process";
import { failureOf, waitAll } from "../../shared/wait-all.ts";
import { SECOND_MS } from "../../shared/units.ts";
import { TimedOut, bounded, pause } from "./scope.mjs";

// How long a forced stop waits for the child to exit after the force signal,
// and how long a command's output may take to end after the command.
const FORCE_MS = 15 * SECOND_MS;
// How often a stop checks whether a pid the harness did not spawn has gone.
const PID_POLL_MS = 100;

// Node as the host: the default for every function here.
const nodeHost = {
  platform: process.platform,
  spawn: (command, args, options) => nodeSpawn(command, args, options),
  spawnSync: (command, args, options) => nodeSpawnSync(command, args, options),
  kill: (pid, signal) => process.kill(pid, signal),
};

// A stop did not end cleanly: a step failed, or the process outlived it.
// `outcome` says which: `requested` is "none", "ok" or the request's failure;
// `graceful` whether it exited within its grace; `forced` is "skipped", "sent"
// (the signal was delivered), "gone" (nothing was left to signal) or the
// force's failure; `exited` whether it was seen gone in the end.
export class StopFailed extends Error {
  name = "StopFailed";

  constructor(what, outcome) {
    super(`${what} did not stop cleanly: ${JSON.stringify(outcome, (key, value) => (value instanceof Error ? String(value) : value))}`);
    this.what = what;
    this.outcome = outcome;
  }
}

// A command did not succeed, by its own outcome: it exited non-zero (`code`,
// `signal`), it was cut (`cut` is "timeout" when its own limit ended it and
// "signal" when its caller's signal did, and `cause` is that limit's error or
// the signal's reason), or its input or output failed (`io`: its stdin broke,
// or its output did not end; both together as one failureOf). `stdout` and
// `stderr` are what it wrote, Buffers when it ran with encoding "buffer". A
// stop of a cut command that failed is not here: it was noted to the run.
export class CommandFailed extends Error {
  name = "CommandFailed";

  constructor(what, { code, signal, stdout, stderr, cause, cut, io }) {
    super(`Command ${what} failed (exit ${code}, signal ${signal}${cut ? `, cut by its ${cut}` : ""})`, { cause });
    Object.assign(this, { what, code, signal, stdout, stderr, cut, io });
  }
}

// Output a command wrote is not known whole: its pipe `stream` ("stdout" or
// "stderr") closed before it ended.
export class OutputIncomplete extends Error {
  name = "OutputIncomplete";

  constructor(what, stream) {
    super(`Output of ${what} (${stream}) closed before it ended`);
    this.what = what;
    this.stream = stream;
  }
}

// The input a command was given is not known written whole: its stdin closed
// before the write finished, with no error of its own.
export class InputIncomplete extends Error {
  name = "InputIncomplete";

  constructor(what) {
    super(`Input of ${what} closed before it was written whole`);
    this.what = what;
  }
}

// Whether a command ended on its own: a CommandFailed with its own numeric
// exit code and no cut or input/output failure beside it.
export const exitedOnItsOwn = error => error instanceof CommandFailed &&
  typeof error.code === "number" && error.cut === undefined && error.io === undefined;

// Whether a child has ended, by its exit code or by the signal that ended it.
export const hasExited = child => child.exitCode !== null || child.signalCode !== null;
const failed = outcome => outcome.requested instanceof Error || outcome.forced instanceof Error || !outcome.exited;

// A child started in its own process group on POSIX (so the group can be
// signalled), with the group or the child registered for the run's leak check
// as it starts. It spawns before it first awaits, so a caller that owns what
// it starts owns the child in the same step.
// Rejects with the spawn's error when it could not start; an error the child
// emits later has no caller and is noted. Its exit is registered with the run
// once, as `exit` (`exit of <name>`): every later wait for it joins that one
// registration, so a child that never exits is named once when the run ends.
export async function spawnTracked(run, name, command, args, { host = nodeHost, ...options } = {}) {
  const detached = host.platform !== "win32";
  const child = host.spawn(command, args, { ...options, detached });
  // A child that started has its pid now: it is registered for the leak check
  // in the step it starts in, before its spawn event.
  if (child.pid !== undefined) run.leaks.push(detached ? { group: { pid: child.pid } } : { child: { child, pid: child.pid } });
  const exited = new Promise(resolve => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  await new Promise((resolve, reject) => {
    let spawned = false;
    child.once("spawn", () => {
      spawned = true;
      resolve();
    });
    child.on("error", error => {
      if (spawned) run.note({ phase: "spawn", name, error });
      else reject(error);
    });
  });
  return { child, pid: child.pid, exited, exit: run.start(`exit of ${name}`, () => exited) };
}

// Whether a child's exit (its one registration) came within `ms`.
async function exitedWithin(run, tracked, ms) {
  const deadline = new TimedOut(tracked.exit.name, ms);
  try {
    await tracked.exit.join({ ms, clock: run.clock, deadline });
    return true;
  } catch (error) {
    if (error === deadline) return false;
    throw error;
  }
}

// Asks for the stop within `ms`: "none" without a request, "ok" when it
// answered, and its failure otherwise, so the rest of the stop still runs.
async function ask(run, name, request, ms) {
  if (!request) return "none";
  try {
    await bounded(`stop request for ${name}`, () => request(), { ms, clock: run.clock, owner: run });
    return "ok";
  } catch (error) {
    return error;
  }
}

// POSIX force: SIGKILL to the child's process group.
function forceGroup(host, pid) {
  try {
    host.kill(-pid, "SIGKILL");
    return "sent";
  } catch (error) {
    return error.code === "ESRCH" ? "gone" : error;
  }
}

// Windows force: a synchronous taskkill over the tree, while the child is unexited.
function forceWindows(host, child, forceMs) {
  const ended = host.spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"],
    { windowsHide: true, encoding: "utf8", timeout: forceMs });
  if (ended.status === 0) return "sent";
  // taskkill ran but the child exited on its own before it reached it: its
  // handle is still open, so the PID is still ours, and it no longer runs.
  if (!ended.error) {
    try {
      host.kill(child.pid, 0);
    } catch (error) {
      if (error.code === "ESRCH") return "gone";
    }
  }
  return ended.error ?? new CommandFailed("taskkill", { code: ended.status, signal: ended.signal, stdout: ended.stdout, stderr: ended.stderr });
}

// Stops a child the harness started and resolves its outcome, or rejects with
// StopFailed. The request and the wait for the exit share `graceMs`; force
// then runs whatever came before (on POSIX also after a graceful exit, since
// the group can outlive the child), and the force and the wait for the exit
// share `forceMs`: a taskkill that takes part of it leaves the rest to the wait.
export async function stopTree(run, name, tracked, { request = null, graceMs = 0, forceMs = FORCE_MS, host = nodeHost } = {}) {
  const child = tracked.child;
  const graceEnds = run.clock.now() + graceMs;
  const outcome = { requested: await ask(run, name, request, graceMs), graceful: false, forced: "skipped", exited: false };
  const graceLeft = graceEnds - run.clock.now();
  outcome.graceful = hasExited(child) || (graceLeft > 0 && await exitedWithin(run, tracked, graceLeft));
  const forceEnds = run.clock.now() + forceMs;
  if (host.platform !== "win32") outcome.forced = forceGroup(host, tracked.pid);
  else if (!outcome.graceful) outcome.forced = forceWindows(host, child, forceMs);
  outcome.exited = outcome.graceful || await exitedWithin(run, tracked, Math.max(0, forceEnds - run.clock.now()));
  if (!outcome.exited) {
    // The child is let go: its pipes are destroyed and its handle unref'd, so
    // the run's process can still exit.
    for (const pipe of child.stdio ?? []) pipe?.destroy?.();
    child.unref?.();
  }
  if (failed(outcome)) throw new StopFailed(name, outcome);
  return outcome;
}

// Whether a pid the harness did not spawn is alive: ESRCH means gone, EPERM
// alive, and any other error is the caller's.
function alivePid(host, pid) {
  try {
    host.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === "ESRCH") return false;
    if (error.code === "EPERM") return true;
    throw error;
  }
}

// The same question for a caller outside this module.
export const pidAlive = (pid, host = nodeHost) => alivePid(host, pid);

// Polls up to `ms` for the pid to go; true when it has.
async function goneWithin(run, host, pid, ms) {
  const until = run.clock.now() + ms;
  for (;;) {
    if (!alivePid(host, pid)) return true;
    const left = until - run.clock.now();
    if (left <= 0) return false;
    await pause(Math.min(PID_POLL_MS, left), { clock: run.clock });
  }
}

// Stops a pid the harness did not spawn (the desktop app's daemon), seeing its
// exit through kill(pid, 0). A pid number can pass to another process, so
// `owned()` is asked, each time up to `forceMs`, before the request and again
// before the force, and each step is awaited before the next: a pid that is
// gone or no longer the one meant is left alone, and what was meant has then
// exited. Same outcome and StopFailed as stopTree.
export async function stopPid(run, name, pid, { owned, request = null, graceMs = 0, forceMs = FORCE_MS, host = nodeHost }) {
  const outcome = { requested: "none", graceful: false, forced: "skipped", exited: false };
  const mine = async () => alivePid(host, pid)
    && await bounded(`identity of ${name}`, () => owned(), { ms: forceMs, clock: run.clock, owner: run });
  try {
    if (!await mine()) outcome.graceful = true;
    else {
      const graceEnds = run.clock.now() + graceMs;
      outcome.requested = await ask(run, name, request, graceMs);
      outcome.graceful = await goneWithin(run, host, pid, Math.max(0, graceEnds - run.clock.now()));
    }
    outcome.exited = outcome.graceful;
    if (!outcome.graceful) {
      if (!await mine()) outcome.exited = true;
      else {
        try {
          host.kill(pid, "SIGKILL");
          outcome.forced = "sent";
        } catch (error) {
          outcome.forced = error.code === "ESRCH" ? "gone" : error;
        }
        outcome.exited = await goneWithin(run, host, pid, forceMs);
      }
    }
  } catch (error) {
    outcome.forced = error;
  }
  if (failed(outcome)) throw new StopFailed(name, outcome);
  return outcome;
}

// Runs a command to its end and resolves its output, or rejects CommandFailed.
// A command is its process and both its pipes: one deadline (`timeout`) and
// one caller `signal` cover its spawn, exit and output. An exit with a pipe
// still open is not success. A cut at either limit stops its tree and gives
// `forceMs` only as the one grace for that cleanup (stopping what is still
// owned, then waiting for the output to end in what is left of it and
// destroying its pipes if it does not; on Windows a child that already exited
// no longer names its tree, so no stop is claimed and the held output is the
// failure); a stop that fails is noted to the run at once (phase "stop"), so no
// retry of the command and no caller that handles its failure can hide it.
// Without either limit it runs as long as it needs, its output wait still
// registered with the run as `output of <name>` while open so a run that ends
// with it open names it. Partial output is kept; independent I/O and stop
// failures are kept once, and pipes the cleanup destroys add no
// OutputIncomplete. With `encoding: "buffer"` its output is kept as Buffers
// (an image); otherwise as UTF-8 text.
export async function runCommand(run, name, command, args, { input, signal, timeout = Infinity, shell = false, env, cwd,
  encoding = "utf8", host = nodeHost, forceMs = FORCE_MS } = {}) {
  // A shell command is one fixed string the host resolves (Windows npm.cmd);
  // arguments to it could be spliced into the shell line.
  if (shell && args.length > 0) throw new TypeError(`A shell command takes a fixed string and no arguments: ${command}`);
  signal?.throwIfAborted();
  const startedAt = run.clock.now();
  const tracked = await spawnTracked(run, name, command, args, { host, shell, env, cwd, windowsHide: true });
  const child = tracked.child;
  const chunks = { stdout: [], stderr: [] };
  const pipes = [["stdout", child.stdout], ["stderr", child.stderr]].filter(([, pipe]) => pipe);
  for (const [key, pipe] of pipes) pipe.on("data", chunk => { chunks[key].push(Buffer.from(chunk)); });
  const io = [];
  // The streams `runCommand` destroys itself: their close says nothing about the input or output.
  const destroying = new Set();
  // One observation of a stream: it settles on the first of `done` (a pipe's
  // end, the input's finish), an error or a close, which `closed` judges.
  // Every error is the command's input or output failure, also one after the
  // observation settled, until the verdict. The listeners are attached before
  // the exit is awaited, so an early error has one.
  const observe = (stream, done, closed) => new Promise(resolve => {
    let settled = false;
    const settle = push => {
      if (settled) return;
      settled = true;
      push?.();
      resolve();
    };
    stream.once(done, () => settle());
    stream.on("error", error => { io.push(error); settle(); });
    stream.once("close", () => settle(closed));
  });
  const outputEnded = waitAll(pipes.map(([key, pipe]) => observe(pipe, "end", () => {
    if (!destroying.has(pipe)) io.push(new OutputIncomplete(name, key));
  })));
  const output = () => Object.fromEntries(["stdout", "stderr"].map(key => {
    const bytes = Buffer.concat(chunks[key]);
    return [key, encoding === "buffer" ? bytes : bytes.toString("utf8")];
  }));
  // The input is part of the command's lifetime as its output is, so a
  // failure to write it is the command's wherever it falls against the exit.
  const { stdin } = child;
  // A close before the write finished is incomplete input, when there was
  // input to write.
  const inputEnded = stdin ? observe(stdin, "finish", () => {
    if (input !== undefined && !destroying.has(stdin)) io.push(new InputIncomplete(name));
  }) : undefined;
  stdin?.end(input);

  // The output wait, with the input's, is one tracked work of the run, open
  // from its start to its end, so a run that ends while it is open names it.
  const outputWork = run.start(`output of ${name}`, () => waitAll(inputEnded ? [inputEnded, outputEnded] : [outputEnded]));
  const limit = new TimedOut(name, timeout);
  const deadlineAt = timeout === Infinity ? Infinity : startedAt + timeout;
  const remaining = () => (deadlineAt === Infinity ? Infinity : Math.max(0, deadlineAt - run.clock.now()));
  let cause, cut;
  try {
    await tracked.exit.join({ ms: remaining(), clock: run.clock, signal, deadline: limit });
    await outputWork.join({ ms: remaining(), clock: run.clock, signal, deadline: limit });
  } catch (error) {
    cause = error;
    cut = error === limit ? "timeout" : "signal";
    // On a cut, stop what is still owned, then wait for the output in what is
    // left of the same `forceMs`: the cleanup has one grace, whatever the
    // stop's own waits took of it. The pipes the cleanup destroys are no
    // second failure.
    const cleanupEnds = run.clock.now() + forceMs;
    for (const [, pipe] of pipes) destroying.add(pipe);
    if (stdin) destroying.add(stdin);
    try {
      await stopTree(run, name, tracked, { graceMs: 0, forceMs, host });
    } catch (stopError) {
      run.note({ phase: "stop", name, error: stopError });
    }
    const unended = new TimedOut(`output of ${name}`, forceMs);
    try {
      await outputWork.join({ ms: Math.max(0, cleanupEnds - run.clock.now()), clock: run.clock, deadline: unended });
    } catch (error) {
      if (error !== unended) throw error;
      io.push(unended);
      stdin?.destroy();
      for (const [, pipe] of pipes) {
        destroying.add(pipe);
        pipe.destroy();
      }
    }
  }
  if (cut === undefined && io.length === 0 && child.exitCode === 0) return output();
  throw new CommandFailed(name, { code: child.exitCode, signal: child.signalCode, ...output(), cause, cut,
    io: io.length === 0 ? undefined : failureOf(io) });
}
