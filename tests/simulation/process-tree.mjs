// Process stop in the harness: spawn a child in its own group, request a stop,
// wait a bounded time for the direct child, force the tree, wait again, and
// give back one outcome. Each function runs its steps in order and awaits each
// one; a `run` supplies the timers, the sink for failures with no caller and
// the list its leak check reads. Every OS call goes through the injected
// `host`, so the unit tests drive it.
import { spawn as nodeSpawn, spawnSync as nodeSpawnSync } from "node:child_process";
import { TimedOut, bounded, pause } from "./scope.mjs";

// How long a forced stop waits for the child to exit after the force signal,
// and how long a command's output may take to end after the command.
const FORCE_MS = 15_000;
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

// A command did not succeed: it exited non-zero, was cut by its timeout or an
// interrupt (the `cause`), its stdin failed (the `cause`), or its output did
// not end (the `cause`). `stop` is the StopFailed of a cut command whose stop
// failed too.
export class CommandFailed extends Error {
  name = "CommandFailed";

  constructor(what, { code, signal, stdout, stderr, cause, stop }) {
    super(`Command ${what} failed (exit ${code}, signal ${signal})`);
    Object.assign(this, { what, code, signal, stdout, stderr, cause, stop });
  }
}

// Whether a child has ended, by its exit code or by the signal that ended it.
export const hasExited = child => child.exitCode !== null || child.signalCode !== null;
const failed = outcome => outcome.requested instanceof Error || outcome.forced instanceof Error || !outcome.exited;

// A child started in its own process group on POSIX (so the group can be
// signalled), with the group or the child registered for the run's leak check.
// Rejects with the spawn's error when it could not start; an error the child
// emits later has no caller and is noted.
export async function spawnTracked(run, name, command, args, { host = nodeHost, ...options } = {}) {
  const detached = host.platform !== "win32";
  const child = host.spawn(command, args, { ...options, detached });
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
  const tracked = { child, pid: child.pid, exited };
  run.leaks.push(detached ? { group: tracked } : { child: tracked });
  return tracked;
}

// Whether `work` ended within `ms`; any failure but this wait's own limit is thrown.
async function endedWithin(run, what, work, ms) {
  const deadline = new TimedOut(what, ms);
  try {
    await bounded(what, work, { ms, timers: run.timers, note: run.note, deadline });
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
    await bounded(`stop request for ${name}`, () => request(), { ms, timers: run.timers, note: run.note });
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
  return ended.error ?? new Error(`taskkill could not end process tree ${child.pid} (exit ${ended.status}): ${ended.stderr}`);
}

// Stops a child the harness started and resolves its outcome, or rejects with
// StopFailed. The request and the wait for the exit share `graceMs`; force
// then runs whatever came before (on POSIX also after a graceful exit, since
// the group can outlive the child), and the exit is awaited up to `forceMs`.
export async function stopTree(run, name, tracked, { request = null, graceMs = 0, forceMs = FORCE_MS, host = nodeHost } = {}) {
  const child = tracked.child;
  const graceEnds = run.timers.now() + graceMs;
  const outcome = { requested: await ask(run, name, request, graceMs), graceful: false, forced: "skipped", exited: false };
  const graceLeft = graceEnds - run.timers.now();
  outcome.graceful = hasExited(child) || (graceLeft > 0 && await endedWithin(run, `exit of ${name}`, () => tracked.exited, graceLeft));
  if (host.platform !== "win32") outcome.forced = forceGroup(host, tracked.pid);
  else if (!outcome.graceful) outcome.forced = forceWindows(host, child, forceMs);
  outcome.exited = outcome.graceful || await endedWithin(run, `exit of ${name}`, () => tracked.exited, forceMs);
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
  const until = run.timers.now() + ms;
  for (;;) {
    if (!alivePid(host, pid)) return true;
    const left = until - run.timers.now();
    if (left <= 0) return false;
    await pause(Math.min(PID_POLL_MS, left), { timers: run.timers });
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
    && await bounded(`identity of ${name}`, () => owned(), { ms: forceMs, timers: run.timers, note: run.note });
  try {
    if (!await mine()) outcome.graceful = true;
    else {
      const graceEnds = run.timers.now() + graceMs;
      outcome.requested = await ask(run, name, request, graceMs);
      outcome.graceful = await goneWithin(run, host, pid, Math.max(0, graceEnds - run.timers.now()));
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
// A `timeout` or an abort of `signal` stops its tree; without either it runs
// as long as it needs. Its output must end (each pipe read to its end) within
// `forceMs` of the command ending, so output a descendant holds open fails it
// instead of holding it.
export async function runCommand(run, name, command, args, { input, signal, timeout = Infinity, shell = false, env, cwd,
  host = nodeHost, forceMs = FORCE_MS } = {}) {
  // A shell command is one fixed string the host resolves (Windows npm.cmd);
  // arguments to it could be spliced into the shell line.
  if (shell && args.length > 0) throw new TypeError(`A shell command takes a fixed string and no arguments: ${command}`);
  const tracked = await spawnTracked(run, name, command, args, { host, shell, env, cwd, windowsHide: true });
  const child = tracked.child;
  const output = { stdout: "", stderr: "" };
  const pipes = [["stdout", child.stdout], ["stderr", child.stderr]].filter(([, pipe]) => pipe);
  for (const [key, pipe] of pipes) {
    pipe.setEncoding?.("utf8");
    pipe.on("data", chunk => { output[key] += chunk; });
  }
  const outputEnded = Promise.all(pipes.map(([, pipe]) => new Promise(resolve => { pipe.once("end", resolve); })));
  let cause;
  child.stdin?.on("error", error => { cause ??= error; });
  child.stdin?.end(input);

  let stop;
  try {
    await bounded(name, () => tracked.exited, { ms: timeout, signal, timers: run.timers, note: run.note });
  } catch (cut) {
    cause = cut;
    try {
      await stopTree(run, name, tracked, { graceMs: 0, forceMs, host });
    } catch (error) {
      stop = error;
    }
  }
  if (hasExited(child) && !await endedWithin(run, `output of ${name}`, () => outputEnded, forceMs)) {
    cause ??= new TimedOut(`output of ${name}`, forceMs);
    for (const [, pipe] of pipes) pipe.destroy();
  }
  if (cause === undefined && child.exitCode === 0) return output;
  throw new CommandFailed(name, { code: child.exitCode, signal: child.signalCode, ...output, cause, stop });
}
