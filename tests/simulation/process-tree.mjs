// Process stop in the harness (design §8, C5 and C7): spawn a child in its own
// group, request a stop, wait a bounded time for the direct child, force the
// tree, and record one outcome in the run's stop ledger. Every OS call goes
// through the injected `host` and every wait through the injected `timers`, so
// the unit tests drive both.
import { spawn as nodeSpawn, spawnSync as nodeSpawnSync } from "node:child_process";
import { TimedOut } from "./scope.mjs";

// How long a forced stop waits for the child to exit after the force signal.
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
const nodeTimers = {
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: handle => clearTimeout(handle),
};

// Answers a stop request within `graceMs`: `none` without one, `ok` when it
// answered, and its Error when it failed or did not answer, so force still runs.
async function boundedRequest(run, name, request, graceMs) {
  if (!request) return "none";
  try {
    await run.own(`stop ${name} request`, Promise.resolve().then(() => request()), {
      ms: graceMs,
      foreground: false,
    });
    return "ok";
  } catch (error) {
    if (error instanceof TimedOut) return new Error(`A stop request for ${name} did not answer within ${graceMs} ms`);
    return error;
  }
}

// A child started in its own process group on POSIX (so the group can be
// signalled), with the group or child registered for the run's leak check.
export async function spawnTracked(run, name, command, args, options = {}) {
  const host = options.host ?? nodeHost;
  const spawnOptions = { ...options };
  delete spawnOptions.host;
  delete spawnOptions.timers;
  const detached = host.platform !== "win32";
  const child = host.spawn(command, args, { ...spawnOptions, detached });
  const exited = new Promise(resolve => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  let spawned = false;
  const started = new Promise((resolve, reject) => {
    child.once("spawn", () => {
      spawned = true;
      resolve();
    });
    child.once("error", error => {
      if (!spawned) {
        reject(error);
        return;
      }
      // An error after the child started is the run's to keep, not a stray
      // event: nothing else listens for it.
      run.recordFailure({ phase: "spawn", name, error });
    });
  });
  await started;
  const tracked = { child, pid: child.pid, exited };
  run.leakCheck(detached ? { group: tracked } : { child: tracked });
  return tracked;
}

// Waits up to `ms` for the direct child to exit; true when it has, false when
// the limit passes first.
function waitExit(child, ms, timers) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise(resolve => {
    let settled = false;
    const finish = value => {
      if (settled) return;
      settled = true;
      timers.clearTimeout(handle);
      child.removeListener("exit", onExit);
      resolve(value);
    };
    const onExit = () => finish(true);
    const handle = timers.setTimeout(() => finish(false), ms);
    child.once("exit", onExit);
  });
}

// POSIX force: SIGKILL to the child's process group; a group already gone
// (ESRCH) counts as forced.
function forceGroup(host, pid) {
  try {
    host.kill(-pid, "SIGKILL");
    return "ok";
  } catch (error) {
    return error.code === "ESRCH" ? "ok" : error;
  }
}

// Windows force: a synchronous taskkill over the tree while the child is
// unexited, following endTree's status, timeout and error precedence.
function forceWindows(host, child, forceMs) {
  if (child.exitCode !== null || child.signalCode !== null) return "skipped";
  const ended = host.spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"],
    { windowsHide: true, encoding: "utf8", timeout: forceMs });
  if (ended.status === 0) return "ok";
  // taskkill ran but the child exited on its own before it reached it: still
  // our child's PID, since its handle is open, and no longer running.
  if (!ended.error) {
    try {
      host.kill(child.pid, 0);
    } catch (error) {
      if (error.code === "ESRCH") return "ok";
    }
  }
  return ended.error ?? new Error(`taskkill could not end process tree ${child.pid} (exit ${ended.status}): ${ended.stderr}`);
}

// Stops a child the harness started: request, a bounded grace wait, force, a
// bounded wait, then one outcome in the run's stop ledger.
export async function stop(run, name, tracked, options = {}) {
  const { request = null, graceMs = 0, forceMs = FORCE_MS, host = nodeHost, timers = nodeTimers } = options;
  const child = tracked.child;
  const errors = [];
  const requested = await boundedRequest(run, name, request, graceMs);
  if (requested instanceof Error) errors.push(requested);
  const graceful = await waitExit(child, graceMs, timers);
  let forced;
  if (host.platform === "win32") {
    forced = graceful ? "skipped" : forceWindows(host, child, forceMs);
  } else {
    // The group can outlive the direct child, so POSIX forces it even then.
    forced = forceGroup(host, tracked.pid);
  }
  const exited = graceful || await waitExit(child, forceMs, timers);
  const outcome = { requested, graceful, forced, exited };
  run.stops.push({ name, outcome });
  for (const error of errors) run.recordFailure({ phase: "stop", name, error });
  if (forced instanceof Error) run.recordFailure({ phase: "stop", name, error: forced });
  if (!exited) {
    // The child is treated as let go: its pipes are destroyed and its handle
    // unref'd so the run's process can still exit.
    run.recordFailure({ phase: "stop", name, error: new Error(`Child ${tracked.pid} did not exit after the stop`) });
    for (const pipe of child.stdio ?? []) {
      if (pipe && typeof pipe.destroy === "function") pipe.destroy();
    }
    child.unref?.();
  }
  return outcome;
}

// Whether a pid the harness did not spawn is still alive: ESRCH means gone,
// EPERM means alive, and any other error is unexpected.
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

// Polls up to `ms` for the pid to go, calling `then(alive, error)` from the
// timer that sees the change, so the stop can settle in that same step. A
// `kill` that fails for another reason is handed back as an error, not thrown
// from the timer.
function pollPid(host, pid, ms, timers, then) {
  const check = () => {
    try {
      return { alive: alivePid(host, pid) };
    } catch (error) {
      return { error };
    }
  };
  const first = check();
  if (first.error) {
    then(false, first.error);
    return;
  }
  if (!first.alive) {
    then(false);
    return;
  }
  let waited = 0;
  const poll = () => {
    waited += PID_POLL_MS;
    const next = check();
    if (next.error) {
      then(false, next.error);
      return;
    }
    if (!next.alive) {
      then(false);
      return;
    }
    if (waited >= ms) {
      then(true);
      return;
    }
    timers.setTimeout(poll, Math.min(PID_POLL_MS, ms - waited));
  };
  timers.setTimeout(poll, Math.min(PID_POLL_MS, ms));
}

// Stops a pid the harness did not spawn (the desktop daemon), observing exit
// through kill(pid, 0) and forcing only while identity still holds.
export function stopPid(run, name, pid, options = {}) {
  const { request = null, graceMs = 0, forceMs = FORCE_MS, verify, host = nodeHost, timers = nodeTimers } = options;
  return new Promise((resolve, reject) => {
    const errors = [];
    const complete = (requested, graceful, forced, alive, failure) => {
      const exited = !alive;
      if (failure) errors.push(failure);
      const outcome = { requested, graceful, forced, exited };
      run.stops.push({ name, outcome });
      for (const error of errors) run.recordFailure({ phase: "stop", name, error });
      if (forced instanceof Error) run.recordFailure({ phase: "stop", name, error: forced });
      if (!exited && !failure) run.recordFailure({ phase: "stop", name, error: new Error(`Process ${pid} did not exit after the stop`) });
      resolve(outcome);
    };
    const afterGrace = requested => {
      pollPid(host, pid, graceMs, timers, (alive, error) => {
        if (error) {
          complete(requested, false, "skipped", true, error);
          return;
        }
        if (!alive) {
          complete(requested, true, "skipped", false);
          return;
        }
        if (!verify) {
          complete(requested, false, "skipped", true);
          return;
        }
        Promise.resolve().then(() => verify()).then(verified => {
          if (!verified) {
            complete(requested, false, "skipped", true);
            return;
          }
          let forced;
          try {
            host.kill(pid, "SIGKILL");
            forced = "ok";
          } catch (error) {
            forced = error.code === "ESRCH" ? "ok" : error;
          }
          pollPid(host, pid, forceMs, timers, (stillAlive, pollError) => {
            if (pollError) complete(requested, false, forced, true, pollError);
            else complete(requested, false, forced, stillAlive);
          });
        }, error => {
          complete(requested, false, error, true);
        });
      });
    };
    boundedRequest(run, name, request, graceMs).then(requested => {
      if (requested instanceof Error) errors.push(requested);
      try {
        afterGrace(requested);
      } catch (error) {
        complete(requested, false, "skipped", true, error);
      }
    }, reject);
  });
}

// Waits for the output to end after the command has ended, or at `forceMs`, so
// output a descendant still holds does not hold the command open forever.
function settleOutput(outputEnd, forceMs, timers) {
  return new Promise(resolve => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      timers.clearTimeout(handle);
      resolve();
    };
    const handle = timers.setTimeout(finish, forceMs);
    outputEnd.then(finish);
  });
}

// Runs a tracked command with collected output, stopping it on abort or timeout
// and rejecting with its exit code, signal, timeout flag and output.
export async function run(runContext, name, command, args, options = {}) {
  const { input, signal, timeout, shell = false, env, cwd, host = nodeHost, timers = nodeTimers, forceMs = FORCE_MS } = options;
  // A shell command is one fixed string the host resolves (Windows npm.cmd);
  // arguments to it could be spliced into the shell line.
  if (shell && args.length > 0) throw new TypeError(`A shell command takes a fixed string and no arguments: ${command}`);
  const tracked = await spawnTracked(runContext, name, command, args, { host, timers, shell, env, cwd, windowsHide: true });
  const child = tracked.child;
  let stdout = "";
  let stderr = "";
  let stdinError = null;
  for (const [pipe, add] of [[child.stdout, chunk => { stdout += chunk; }], [child.stderr, chunk => { stderr += chunk; }]]) {
    if (!pipe) continue;
    pipe.setEncoding?.("utf8");
    pipe.on("data", add);
  }
  child.stdin?.on("error", error => {
    if (!stdinError) stdinError = error;
  });
  if (input !== undefined) child.stdin?.end(input);
  else child.stdin?.end();

  const outputs = [child.stdout, child.stderr].filter(pipe => pipe);
  const outputEnd = Promise.all(outputs.map(pipe => new Promise(resolve => {
    pipe.once("end", resolve);
    pipe.once("close", resolve);
  })));

  let timeoutHandle;
  let onAbort;
  const cleanupTimers = () => {
    if (timeoutHandle !== undefined) timers.clearTimeout(timeoutHandle);
    if (signal && onAbort) signal.removeEventListener("abort", onAbort);
  };
  const timed = timeout === undefined ? null : new Promise(resolve => {
    timeoutHandle = timers.setTimeout(() => resolve("timeout"), timeout);
  });
  const aborted = !signal ? null : new Promise(resolve => {
    onAbort = () => resolve("abort");
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
  // Only the command's own exit, timeout or abort ends it; a command with no
  // timeout therefore runs as long as it needs. The output after it is bounded
  // separately, below.
  const first = await Promise.race([
    tracked.exited.then(exit => ({ exit })),
    ...(timed ? [timed] : []),
    ...(aborted ? [aborted] : []),
  ]);
  cleanupTimers();
  const timedOut = first === "timeout";
  const wasAborted = first === "abort";
  if (timedOut || wasAborted) {
    try {
      await stop(runContext, name, tracked, { request: null, graceMs: 0, forceMs, host, timers });
    } catch (error) {
      runContext.recordFailure({ phase: "stop", name, error });
    }
  }
  await settleOutput(outputEnd, forceMs, timers);
  const code = child.exitCode;
  const signalCode = child.signalCode;
  if (!timedOut && !wasAborted && code === 0 && !stdinError) return { stdout, stderr };
  const error = new Error(`Command ${name} failed`);
  error.code = code;
  error.signal = signalCode;
  error.timedOut = timedOut;
  error.stdout = stdout;
  error.stderr = stderr;
  if (stdinError) error.cause = stdinError;
  throw error;
}
