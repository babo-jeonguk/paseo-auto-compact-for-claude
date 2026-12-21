import { spawn as start, spawnSync, type ChildProcess, type SpawnOptions } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { inspect } from "node:util";
import { systemTimers, type Timers } from "../../server/deadline";
import { failureOf } from "../../server/group";
import { causesOf } from "../../server/report";
import { changes } from "./changes";
import { EndedHolding } from "./gate";
import { Unsettled, trackedWorks, type Registration, type TrackedNote, type Work } from "./tracked";

// What the scope needs from a test context; the runner's TestContext has both.
export interface ScopeContext {
  after(hook: () => unknown): void;
  diagnostic(message: string): void;
}

export interface CleanupScope {
  // Registers a release to run when the test ends. Throws TestEnded once it has.
  defer(release: () => unknown): void;
  // Registers a step the test holds (held() and gate() in tests/support/gate.ts
  // do, as they make one): when the test ends, before any release runs, `end`
  // is called with the scope's one TestEndedHolding, and settles the step with
  // it unless the test already has. Settling a step waits on nothing, while a
  // release may wait on work behind a held step, such as draining writes, so
  // the steps go first. Throws TestEnded once the test has ended.
  hold(end: (ended: TestEndedHolding) => void): void;
  // Registers work the code under test waits for (`start`, as the harness's
  // bounded waits do) or that a callback starts (`track`), from its start to
  // its end, by the one rule of tests/support/tracked.ts. When the test ends,
  // after its holds are settled and its releases have run, the scope waits up
  // to TRACK_MS for every such work to settle. A work's failure that no caller
  // received is one of the test's cleanup failures, and so is an Unsettled
  // naming the works still running at that limit. A failure after the scope
  // has ended goes to stderr with a failing exit code.
  start<T>(name: string, work: Work<T>): Registration<T>;
  track<T>(name: string, work: Work<T>): Registration<T>;
  // Creates a folder under the system temp directory and registers its removal
  // in the same call, so no step between the two can leak it.
  folder(prefix: string): Promise<string>;
  // Starts a child process the test owns: its temp directory (TMPDIR, TMP and
  // TEMP) is a folder of the test's, given as `temp`. When the test ends, its
  // whole process tree ends, and once the child has exited and its output
  // has ended, the folder goes with whatever the child and its descendants
  // created there. A tree whose end fails, or a child that has not exited or
  // whose output has not ended within CLEANUP_MS (a descendant the tree end
  // does not reach can hold it open: endTree), fails its cleanup: the folder
  // stays, the release reports a ChildCleanupFailed, and the scope lets go of
  // the child so the test's process can still exit. Only the child's own
  // output pipes are watched, not output it inherits; read them with
  // listeners or readline, since a pipe the test destroys is output the
  // scope cannot see end. `timeout` bounds a hung child: when it passes
  // before the child has exited and its output has ended, `timedOut` is set
  // and the same cleanup runs. Options are spawn()'s. Resolves once
  // the child has started, and rejects with the spawn error, given `temp`,
  // when it could not start. The scope keeps every error the child emits
  // after it started, and the child's release rethrows them, so a caller
  // listens for none.
  spawn(command: string, args: readonly string[], options: ChildOptions): Promise<Child>;
  // Runs a child as spawn() does and collects its output, like execFile:
  // resolves on exit code 0 within the time limit, and otherwise rejects with
  // `code`, `signal`, `timedOut`, `stdout` and `stderr` on the error, and the
  // ChildCleanupFailed as its `cause` when the child's cleanup failed. Both
  // carry the child's `temp`.
  run(command: string, args: readonly string[], options: Omit<ChildOptions, "stdio">): Promise<Output>;
}

// Something was to be acquired or held for a test that has already ended: what
// it acquires is released at once instead, and nothing is held. `what` says which.
export class TestEnded extends Error {
  override readonly name = "TestEnded";
  readonly what: "release" | "folder" | "held step";
  constructor(what: "release" | "folder" | "held step") {
    super(`The test has ended: a ${what} can no longer be registered with its cleanup scope`);
    this.what = what;
  }
}

// The one rejection a step the test still holds when it ends is settled with,
// so the code under test waiting on it takes its failure path. The scope makes
// one per test; a test reporter leaves it, and any failure it caused, out of
// the reports the test did not expect. An EndedHolding, as the run's is, so a
// work can tell its owner's end by type.
export class TestEndedHolding extends EndedHolding {
  override readonly name = "TestEndedHolding";
  constructor() {
    super("The test ended while holding this step");
  }
}

// The scope refuses a child an IPC channel, which it could not close for it;
// `option` names the spawn option that asked for one.
export class IpcChannelRefused extends Error {
  override readonly name = "IpcChannelRefused";
  readonly option: "stdio";
  constructor(option: "stdio") {
    super("A child started through the scope takes no IPC channel");
    this.option = option;
  }
}

// The scope could not confirm a child's cleanup, for one of two reasons:
// `treeEndFailed`, its tree end threw (that failure is the `cause`), or
// `incomplete`, within CLEANUP_MS of the cleanup starting the child did not
// exit or its output did not end. Either way its folder `temp` is kept. The
// other fields are what the scope saw when it gave up: whether the tree end
// delivered a signal, whether the direct child had exited, and whether its
// output had ended on its own, read through to its end. A child with no
// output pipes has none to end; output that reached its end but was not read
// yet when the tree end failed counts as not ended.
export class ChildCleanupFailed extends Error {
  override readonly name = "ChildCleanupFailed";
  readonly reason: "treeEndFailed" | "incomplete";
  readonly pid: number | undefined;
  readonly temp: string;
  readonly signalled: boolean;
  readonly exited: boolean;
  readonly outputEnded: boolean;
  constructor(seen: { pid: number | undefined; temp: string; signalled: boolean; exited: boolean; outputEnded: boolean },
    failure?: { cause: unknown }) {
    const what = failure ? "its process tree could not be ended"
      : `it did not ${seen.exited ? "end its output" : "exit"} within ${CLEANUP_MS} ms of its cleanup starting`;
    super(`Child process ${seen.pid ?? "(never started)"} was not cleaned up: ${what}; its folder is kept: ${seen.temp}`, failure);
    this.reason = failure ? "treeEndFailed" : "incomplete";
    ({ pid: this.pid, temp: this.temp, signalled: this.signalled, exited: this.exited, outputEnded: this.outputEnded } = seen);
  }
}

export type ChildOptions = Omit<SpawnOptions, "timeout" | "detached"> & { timeout: number };
export type Child = ChildProcess & { temp: string; timedOut: boolean };
// What run() collected from a child that exited 0, and the child's temp folder.
export interface Output { stdout: string; stderr: string; temp: string }

// Removal retries, so a file a Windows process held until it was ended has
// time to be released: up to 10 tries 20 ms apart, well past how long a killed
// process takes to close its handles.
const REMOVE_RETRIES = 10;
const REMOVE_RETRY_DELAY_MS = 20;
// How long a child's cleanup may take, from its start to the child having
// exited and its output having ended: a killed process is gone and its pipes
// drained within milliseconds, and taskkill normally returns within a second,
// so this bounds only a cleanup that cannot finish, such as output a
// descendant the tree end did not reach holds open. taskkill runs inside this
// limit and gets it as its own timeout, so a taskkill that hangs fails the
// tree end, and one that takes nearly all of it leaves the cleanup incomplete.
const CLEANUP_MS = 5_000;
// How long the end of a test waits for the work the scope tracks, once its
// held steps are settled and its releases have run: such work settles within
// milliseconds then, so this bounds only work that hangs.
const TRACK_MS = 2_000;
// The time the scope's tracked works keep: the elapsed clock of the one real
// Timers, with a timeout that keeps the test's process running while the end
// of the test waits on it.
const trackClock: Timers = { ...systemTimers,
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: handle => { clearTimeout(handle as ReturnType<typeof setTimeout>); } };

// The one way a test-owned folder is removed: the retries give a Windows
// handle that closes late time to go.
export function removeFolder(path: string) {
  return rm(path, { recursive: true, force: true, maxRetries: REMOVE_RETRIES, retryDelay: REMOVE_RETRY_DELAY_MS });
}

// What the scope has seen of a child, which run() and the release wait on:
// whether it has finished (exited with its output ended), and its cleanup
// once that has settled, with the failure it settled on, if any. `signal`
// wakes a wait whenever any of them is recorded.
type Seen = {
  finished: boolean;
  cleaned: boolean;
  failure: ChildCleanupFailed | null;
  signal: ReturnType<typeof changes>;
};

const scopes = new WeakMap<ScopeContext, CleanupScope>();

// A unit test's one cleanup scope. Whatever acquires something that would
// outlive the test (a temporary folder, a started gateway, scheduler or
// observer, a changed environment variable) registers its release here as it
// acquires it, inside the fixture that acquires it. When the test ends,
// however it ends (passing, failing, or stopped at the runner's bound), the
// scope releases everything in reverse order of acquisition, so what was
// started on a folder stops before the folder goes. A release that fails does
// not stop the rest, and every failure is reported.
//
// The platform's AsyncDisposableStack has this contract, but its type
// declarations conflict with React Native's global URL type, so the scope
// keeps the list itself. It registers the test's only t.after() hook; a
// fixture and its caller given the same context share one scope.
export function cleanupScope(t: ScopeContext): CleanupScope {
  const existing = scopes.get(t);
  if (existing) return existing;
  const releases: (() => unknown)[] = [];
  const holds: ((ended: TestEndedHolding) => void)[] = [];
  let ended = false;
  // The failures of tracked work nobody received, until the test's end
  // reports them; after it, on stderr.
  const tracked: unknown[] = [];
  let reported = false;
  const note = ({ error }: TrackedNote) => {
    if (!reported) { tracked.push(error); return; }
    process.exitCode = 1;
    process.stderr.write(`A test's tracked work failed after the test ended: ${inspect(error)}\n`);
  };
  const works = trackedWorks({ note, clock: trackClock });
  t.after(async () => {
    ended = true;
    // Every step the test still holds is settled before any release runs.
    const holding = new TestEndedHolding();
    for (const end of holds) end(holding);
    const failures: unknown[] = [];
    for (const release of releases.reverse()) {
      try { await release(); } catch (error) { failures.push(error); }
    }
    works.close();
    const open = await works.drain(TRACK_MS);
    reported = true;
    failures.push(...tracked);
    if (open.length > 0) failures.push(new Unsettled(open));
    if (failures.length === 0) return;
    // The runner reports only the test's own error when the test failed too,
    // so each cleanup failure is also printed under the test, each cause of a
    // release that failed in several ways on its own.
    for (const failure of failures.flatMap(causesOf))
      t.diagnostic(`cleanup failed: ${inspect(failure)}`);
    throw failures.length === 1 ? failures[0] : new AggregateError(failures, `${failures.length} cleanup steps failed`);
  });
  const defer = (release: () => unknown) => {
    if (ended) throw new TestEnded("release");
    releases.push(release);
  };
  // Creates a folder under the system temp directory and gives its removal,
  // which the caller registers before it next awaits.
  const acquireFolder = async (prefix: string) => {
    const path = await mkdtemp(join(tmpdir(), prefix));
    const remove = () => removeFolder(path);
    // A folder whose test ended while it was being created goes at once.
    if (ended) { await remove(); throw new TestEnded("folder"); }
    return { path, remove };
  };
  // Starts a child as spawn() describes, and gives run() what the scope sees of it.
  const launch = async (command: string, args: readonly string[],
    { timeout, env = process.env, ...options }: ChildOptions): Promise<{ child: Child; state: Seen }> => {
    // An IPC channel is not a pipe the scope can close when it cannot reach
    // a process holding it, and no test needs one.
    if ([options.stdio].flat().includes("ipc")) throw new IpcChannelRefused("stdio");
    // The child's folder is part of the child's release below, which removes
    // it only once the child's cleanup has succeeded. Nothing awaits between
    // acquiring it and registering that release, so the test cannot end in
    // between.
    const { path: temp, remove } = await acquireFolder("compact-child-");
    let launched: ChildProcess;
    try {
      launched = start(command, args, {
        windowsHide: true, ...options,
        // Its own process group on POSIX, so the group can be signalled.
        detached: process.platform !== "win32",
        env: { ...env, TMPDIR: temp, TMP: temp, TEMP: temp },
      });
    } catch (error) {
      // No child to wait for: the folder goes when the test ends, as any other.
      defer(remove);
      throw error;
    }
    const child = Object.assign(launched, { temp, timedOut: false });
    const state: Seen = { finished: false, cleaned: false, failure: null, signal: changes() };
    // The child's output pipes: every stdio entry after stdin, which is what
    // Node counts before it emits 'close'. Each must emit 'end', read through
    // to its end, for its output to count as ended; a pipe destroyed locally,
    // by the scope or the test, never emits 'end', and Node's 'close' fires
    // for a destroyed pipe too, so it cannot stand for the output ending.
    // Output the child inherits has no pipe here to end.
    const outputs: Readable[] = [];
    for (const [index, pipe] of child.stdio.entries())
      if (index > 0 && pipe instanceof Readable) outputs.push(pipe);
    let endedPipes = 0, outputEnded = outputs.length === 0;
    // Node emits 'spawn' once the child has started, or 'error' when it
    // could not start, and a child that never started has no process to wait
    // for and no output to end. An 'error' after it started (a signal or
    // message it could not be sent) is the scope's to keep: the release
    // rethrows it.
    let spawned = false, exited = false;
    const errors: unknown[] = [];
    const started = new Promise<void>((resolve, reject) => {
      child.once("spawn", () => { spawned = true; resolve(); });
      child.on("error", (error: Error) => {
        if (spawned) { errors.push(error); return; }
        if (child.pid === undefined) {
          exited = true;
          outputEnded = true;
          observe();
        }
        reject(Object.assign(error, { temp }));
      });
    });
    // The child's cleanup, run once, from its time limit or the test's end,
    // whichever comes first: it ends the tree, and then the child must have
    // exited and its output ended within CLEANUP_MS of the cleanup starting.
    // A tree end that fails settles it at once as a failure, whatever the
    // output does; a descendant the tree end did not reach can hold the output
    // open past the limit. A failure is recorded before anything is let go of:
    // the scope then destroys its own pipe ends and stops counting the child's
    // process as work, so neither keeps the test's process running, and the
    // folder stays.
    let cleaning = false;
    const settle = (failure: ChildCleanupFailed | null) => {
      clearTimeout(timer);
      state.cleaned = true;
      state.failure = failure;
      state.signal.changed();
      if (!failure) return;
      for (const pipe of child.stdio) pipe?.destroy();
      child.unref();
    };
    // The child has finished once it has exited and all of its output has
    // ended. Called whenever either changes: before the cleanup it stops the
    // execution limit from running, during the cleanup a finished child
    // settles it at once, and it always wakes whoever waits on the state.
    const observe = () => {
      if (exited && outputEnded) {
        state.finished = true;
        if (!cleaning) clearTimeout(timer);
      }
      if (cleaning && state.finished && !state.cleaned) settle(null);
      state.signal.changed();
    };
    for (const pipe of outputs) {
      pipe.once("end", () => { endedPipes += 1; if (endedPipes === outputs.length) outputEnded = true; observe(); });
      // Kept with the child's errors, which the release rethrows, so a pipe
      // that fails is not an unhandled 'error'.
      pipe.on("error", (error: Error) => { errors.push(error); });
    }
    child.once("exit", () => { exited = true; observe(); });
    const cleanup = () => {
      if (cleaning) return;
      cleaning = true;
      let signalled = false;
      const failed = (treeEnd?: { cause: unknown }) => new ChildCleanupFailed(
        { pid: child.pid, temp, signalled, exited, outputEnded }, treeEnd);
      // The limit starts with the cleanup, so it bounds the tree end as well.
      clearTimeout(timer);
      timer = setTimeout(() => { settle(failed()); }, CLEANUP_MS);
      // Output nobody reads any more is dropped, so every pipe can end.
      for (const pipe of outputs) pipe.resume();
      try { signalled = tree.end(child); } catch (error) { settle(failed({ cause: error })); return; }
      if (state.finished) settle(null);
    };
    // The child's time limit, kept by the scope rather than passed as spawn's
    // `timeout`, which would end only the direct child. It holds until the
    // child has finished, not only until it exits: a descendant left holding
    // its output is the hang it bounds. The same timer then bounds the cleanup.
    let timer = setTimeout(() => { child.timedOut = true; cleanup(); }, timeout);
    defer(async () => {
      cleanup();
      await state.signal.until(() => state.cleaned);
      const failures: unknown[] = [];
      if (state.failure) failures.push(state.failure);
      failures.push(...errors);
      // A child whose cleanup failed keeps its folder, which a process of its
      // tree may still use; the failure is reported instead.
      if (!state.failure) {
        try { await remove(); } catch (error) { failures.push(error); }
      }
      if (failures.length) throw failureOf(failures);
    });
    await started;
    return { child, state };
  };
  const scope: CleanupScope = {
    defer,
    start: works.start,
    track: works.track,
    hold(end) {
      if (ended) throw new TestEnded("held step");
      holds.push(end);
    },
    spawn: async (command, args, options) => (await launch(command, args, options)).child,
    async run(command, args, options) {
      const { child, state } = await launch(command, args, { ...options, stdio: ["ignore", "pipe", "pipe"] });
      const { stdout: out, stderr: err } = child;
      if (out === null || err === null) throw new TypeError("run() starts its child with its output piped");
      let stdout = "", stderr = "";
      out.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
      err.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
      // Ends when the child has finished (it exited and its output ended), or
      // when the child's cleanup fails, which can leave it unfinished.
      await state.signal.until(() => state.finished || state.failure !== null);
      const code = child.exitCode, signal = child.signalCode;
      const { failure } = state;
      if (code === 0 && !child.timedOut && !failure) return { stdout, stderr, temp: child.temp };
      const what = child.timedOut ? `timed out after ${options.timeout} ms${failure ? " and was not cleaned up" : ""}`
        : failure ? "was not cleaned up" : "failed";
      throw Object.assign(new Error(`Command ${what}: ${[command, ...args].join(" ")}\n${stderr}`,
        failure ? { cause: failure } : undefined),
        { code, signal, timedOut: child.timedOut, stdout, stderr, temp: child.temp });
    },

    async folder(prefix) {
      const { path, remove } = await acquireFolder(prefix);
      defer(remove);
      return path;
    },
  };
  scopes.set(t, scope);
  return scope;
}

// How the scope ends a child's process tree. A test makes it fail through this
// object (boundary fault injection): mocking process.kill reaches only the
// POSIX path, and Windows ends the tree through spawnSync, a built-in's ESM
// binding that the test context's restore would not put back.
export const tree = { end: endTree };

// Ends a child's process tree, and says whether it delivered a signal. On
// POSIX the child leads its own process group, which outlives the child while
// any descendant is alive, so signalling the group reaches them even after
// the child itself has exited (a descendant that left the group for one of
// its own is not reached; nor can the scope tell a group that has ended from
// a new one that took its ID, which needs another process to start its own
// group with that ID first). The signal counts as delivered when the group
// still had a member, a child not yet reaped included. Windows has no such
// group: the tree is ended through the child while it still runs. A child
// that has exited is not signalled, since its PID may belong to another
// process by then; Node usually ends a Node child's own children with it on
// Windows, but another program's descendants (such as a command npm starts
// through cmd.exe), or a detached one, can be left. A descendant the tree end
// does not reach is not detected here: the cleanup sees it only as output
// that has not ended.
function endTree(child: ChildProcess): boolean {
  if (child.pid === undefined) return false;
  if (process.platform !== "win32") {
    try { process.kill(-child.pid, "SIGKILL"); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return false; // nothing left in the group
      throw error;
    }
    return true;
  }
  if (child.exitCode !== null || child.signalCode !== null) return false;
  // Synchronous, so Node keeps the child's process handle open throughout and
  // its PID cannot pass to another process before taskkill looks it up. It
  // runs within the cleanup's limit, which bounds a taskkill that hangs.
  const ended = spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"],
    { windowsHide: true, encoding: "utf8", timeout: CLEANUP_MS });
  if (ended.status === 0) return true;
  // taskkill ran, but the child exited on its own before it reached it: still
  // our child's PID, since its handle is still open, and no longer running.
  // A taskkill that could not start or timed out is reported either way.
  if (!ended.error) {
    try { process.kill(child.pid, 0); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    }
  }
  throw ended.error ?? new Error(`taskkill could not end process tree ${child.pid} (exit ${ended.status}): ${ended.stderr}`);
}
