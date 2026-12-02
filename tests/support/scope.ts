import { spawn as start, spawnSync, type ChildProcess, type SpawnOptions } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { failureOf } from "../../server/group";
import { causesOf } from "../../server/report";
import { changes } from "./changes";

// What the scope needs from a test context; the runner's TestContext has both.
export interface ScopeContext {
  after(hook: () => unknown): void;
  diagnostic(message: string): void;
}

export interface CleanupScope {
  // Registers a release to run when the test ends.
  defer(release: () => unknown): void;
  // Creates a folder under the system temp directory and registers its removal
  // in the same call, so no step between the two can leak it.
  folder(prefix: string): Promise<string>;
  // Starts a child process the test owns: its temp directory (TMPDIR, TMP and
  // TEMP) is a folder of the test's, given as `temp`. When the test ends, its
  // whole process tree ends, and then the folder goes with whatever the child
  // and its descendants created there; a tree whose end fails keeps its
  // folder, and the release reports why. On Windows, the descendants of a
  // child that has already exited are not reached (endTree), and the folder
  // goes without them. `timeout` bounds a hung child: when it passes
  // before every process holding the child's output has exited, the tree ends
  // and `timedOut` is set. Options are spawn()'s. Resolves once the child has
  // started, and rejects with the spawn error, given `temp`, when it could
  // not start. The scope keeps every error the child emits after it started,
  // and the child's release rethrows them, so a caller listens for none.
  spawn(command: string, args: readonly string[], options: ChildOptions): Promise<Child>;
  // Runs a child as spawn() does and collects its output, like execFile:
  // resolves on exit code 0 within the time limit, and otherwise rejects with
  // `code`, `signal`, `timedOut`, `stdout` and `stderr` on the error. Both
  // carry the child's `temp`.
  run(command: string, args: readonly string[], options: Omit<ChildOptions, "stdio">): Promise<Output>;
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
// exit or its output did not close. Either way its folder `temp` is kept. The
// other fields are what the scope saw when it gave up: whether the tree end
// delivered a signal, whether the direct child had exited, and whether its
// output had closed on its own.
export class ChildCleanupFailed extends Error {
  override readonly name = "ChildCleanupFailed";
  readonly reason: "treeEndFailed" | "incomplete";
  readonly pid: number | undefined;
  readonly temp: string;
  readonly signalled: boolean;
  readonly exited: boolean;
  readonly outputClosed: boolean;
  constructor(seen: { pid: number | undefined; temp: string; signalled: boolean; exited: boolean; outputClosed: boolean },
    failure?: { cause: unknown }) {
    const what = failure ? "its process tree could not be ended"
      : `it did not ${seen.exited ? "close its output" : "exit"} within ${CLEANUP_MS} ms of its cleanup starting`;
    super(`Child process ${seen.pid ?? "(never started)"} was not cleaned up: ${what}; its folder is kept: ${seen.temp}`, failure);
    this.reason = failure ? "treeEndFailed" : "incomplete";
    ({ pid: this.pid, temp: this.temp, signalled: this.signalled, exited: this.exited, outputClosed: this.outputClosed } = seen);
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
// exited and its output having closed: a killed process is gone and its pipes
// drained within milliseconds, and taskkill, which runs inside this limit,
// normally returns within a second, so this bounds only a cleanup that cannot
// finish, such as output a descendant the tree end did not reach holds open.
const CLEANUP_MS = 5_000;
// How long taskkill may take to end a tree: it normally returns within a
// second, so this bounds only a taskkill that hangs.
const TASKKILL_MS = 10_000;

// What the scope has seen of a child, which run() waits on: its close (with
// how it ended), and a tree end that failed at its time limit. `signal`
// wakes a wait whenever either is recorded.
type Seen = {
  closed: { code: number | null; signal: NodeJS.Signals | null } | null;
  treeFailure: { error: unknown } | null;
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
  let ended = false;
  t.after(async () => {
    ended = true;
    const failures: unknown[] = [];
    for (const release of releases.reverse()) {
      try { await release(); } catch (error) { failures.push(error); }
    }
    if (failures.length === 0) return;
    // The runner reports only the test's own error when the test failed too,
    // so each cleanup failure is also printed under the test, each cause of a
    // release that failed in several ways on its own.
    for (const failure of failures.flatMap(causesOf))
      t.diagnostic(`cleanup failed: ${failure instanceof Error ? failure.stack : String(failure)}`);
    throw failures.length === 1 ? failures[0] : new AggregateError(failures, `${failures.length} cleanup steps failed`);
  });
  const defer = (release: () => unknown) => {
    if (ended) throw new Error("The test has ended: release what it acquired now instead of deferring it");
    releases.push(release);
  };
  // Creates a folder under the system temp directory and gives its removal,
  // which the caller registers before it next awaits.
  const acquireFolder = async (prefix: string) => {
    const path = await mkdtemp(join(tmpdir(), prefix));
    // Retries give a Windows handle that closes late time to go.
    const remove = () => rm(path, { recursive: true, force: true, maxRetries: REMOVE_RETRIES, retryDelay: REMOVE_RETRY_DELAY_MS });
    // A folder whose test ended while it was being created goes at once.
    if (ended) { await remove(); throw new Error("The test ended while its folder was being created"); }
    return { path, remove };
  };
  // Starts a child as spawn() describes, and gives run() what the scope sees of it.
  const launch = async (command: string, args: readonly string[],
    { timeout, env = process.env, ...options }: ChildOptions): Promise<{ child: Child; state: Seen }> => {
    // An IPC channel is not a pipe the scope can close when it cannot reach
    // a process holding it, and no test needs one.
    if ([options.stdio].flat().includes("ipc")) throw new IpcChannelRefused("stdio");
    // The child's folder is part of the child's release below, which removes
    // it only once the tree has ended. Nothing awaits between acquiring it and
    // registering that release, so the test cannot end in between.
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
    const state: Seen = { closed: null, treeFailure: null, signal: changes() };
    // Node emits 'spawn' once the child has started, or 'error' when it
    // could not start, and a child that never started has no process to
    // wait for. An 'error' after it started (a signal or message it could
    // not be sent) is the scope's to keep: the release rethrows it.
    let spawned = false, exited = false;
    const errors: unknown[] = [];
    const started = new Promise<void>((resolve, reject) => {
      child.once("spawn", () => { spawned = true; resolve(); });
      child.on("error", (error: Error) => {
        if (spawned) { errors.push(error); return; }
        if (child.pid === undefined) {
          exited = true;
          state.closed = { code: null, signal: null };
          state.signal.changed();
        }
        reject(Object.assign(error, { temp }));
      });
    });
    child.once("exit", () => { exited = true; state.signal.changed(); });
    // Every stream closes once each process holding it has exited, or once
    // it is destroyed here.
    child.once("close", (code: number | null, signal: NodeJS.Signals | null) => {
      clearTimeout(limit);
      state.closed = { code, signal };
      state.signal.changed();
    });
    // Ends the tree once, at the limit or when the test ends, whichever
    // comes first. A descendant the tree end could not reach would hold the
    // child's pipes open, so the scope closes its ends instead of waiting.
    let ending: Promise<void> | undefined;
    const close = () => { for (const pipe of child.stdio) pipe?.destroy(); };
    const end = () => ending ??= (async () => {
      let reached;
      // A tree that cannot be ended still leaves the scope's own pipe ends
      // to close, so they do not keep the test's process running.
      try { reached = tree.end(child); } catch (error) { close(); throw error; }
      await state.signal.until(() => exited);
      if (!reached) close();
    })();
    // The limit holds until the output closes, not only until the child
    // exits: a descendant left holding it is the hang it bounds. A tree it
    // cannot end is recorded for run(), which fails at once, and the
    // release reports it again.
    // The scope keeps the time limit itself rather than passing spawn's
    // `timeout`, which would end only the direct child.
    const limit = setTimeout(() => {
      child.timedOut = true;
      end().catch((error: unknown) => { state.treeFailure = { error }; state.signal.changed(); });
    }, timeout);
    defer(async () => {
      clearTimeout(limit);
      // Output nobody reads any more is dropped, so the streams can end.
      child.stdout?.resume();
      child.stderr?.resume();
      const failures: unknown[] = [];
      let treeEnded = false;
      try {
        await end();
        await state.signal.until(() => state.closed !== null);
        treeEnded = true;
      } catch (error) { failures.push(error); }
      failures.push(...errors);
      // A tree whose end failed keeps its folder, which a process in
      // it may still use; the tree's failure is reported instead.
      if (treeEnded) {
        try { await remove(); } catch (error) { failures.push(error); }
      }
      if (failures.length) throw failureOf(failures);
    });
    await started;
    return { child, state };
  };
  const scope: CleanupScope = {
    defer,
    spawn: async (command, args, options) => (await launch(command, args, options)).child,
    async run(command, args, options) {
      const { child, state } = await launch(command, args, { ...options, stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "", stderr = "";
      child.stdout!.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
      child.stderr!.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
      // Ends when the output closes, or at once when the time limit could not
      // end the tree, which leaves the output open.
      await state.signal.until(() => state.closed !== null || state.treeFailure !== null);
      const { code, signal } = state.closed ?? { code: child.exitCode, signal: child.signalCode };
      const { treeFailure } = state;
      if (code === 0 && !child.timedOut) return { stdout, stderr, temp: child.temp };
      const failure = !child.timedOut ? "failed"
        : `timed out after ${options.timeout} ms${treeFailure ? " and its process tree could not be ended" : ""}`;
      throw Object.assign(new Error(`Command ${failure}: ${[command, ...args].join(" ")}\n${stderr}`,
        treeFailure ? { cause: treeFailure.error } : undefined),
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

// Ends a child's process tree, and says whether that reached every process in
// it. On POSIX the child leads its own process group, which outlives the
// child while any descendant is alive, so signalling the group reaches them
// even after the child itself has exited (a descendant that left the group
// for one of its own is neither reached nor detected; nor can the scope tell a
// group that has ended from a new one that took its ID, which needs another
// process to start its own group with that ID first). Windows has no such group: the tree is ended through the child
// while it still runs. A child that has exited is not signalled, since its PID
// may belong to another process by then; Node usually ends a Node child's own
// children with it on Windows, but another program's descendants (such as a
// command npm starts through cmd.exe) can be left, unreached.
function endTree(child: ChildProcess): boolean {
  if (child.pid === undefined) return true;
  if (process.platform !== "win32") {
    try { process.kill(-child.pid, "SIGKILL"); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; // nothing left in the group
    }
    return true;
  }
  if (child.exitCode !== null || child.signalCode !== null) return false;
  // Synchronous, so Node keeps the child's process handle open throughout and
  // its PID cannot pass to another process before taskkill looks it up.
  const ended = spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"],
    { windowsHide: true, encoding: "utf8", timeout: TASKKILL_MS });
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
