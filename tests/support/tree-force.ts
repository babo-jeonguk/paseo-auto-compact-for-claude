// The forced end of a process tree, as the operating system does it, for a
// child the caller started: the unit tests' scope (scope.ts) and the harness's
// stop (tests/simulation/process-tree.mjs). Each answers what this one attempt
// established, and nothing about an exit: when to force, how long to wait for
// the exit and how a failure is reported stay with the caller.

interface KillHost { kill(pid: number, signal: "SIGKILL" | 0): unknown }
interface TaskkillReply { status: number | null; error?: Error; signal?: string | null; stdout?: string | null; stderr?: string | null }
interface WindowsHost extends KillHost {
  spawnSync(command: string, args: string[], options: { windowsHide: true; encoding: "utf8"; timeout: number }): TaskkillReply;
}

const noSuchProcess = (error: unknown) => (error as NodeJS.ErrnoException).code === "ESRCH";

// POSIX: SIGKILL to the group `leaderPid` leads, which can outlive its leader.
// "sent" when the group still had a member, "gone" when it had none, and
// otherwise why the signal was refused.
export function forceProcessGroup(host: KillHost, leaderPid: number): "sent" | "gone" | { cause: unknown } {
  try {
    host.kill(-leaderPid, "SIGKILL");
    return "sent";
  } catch (error) {
    return noSuchProcess(error) ? "gone" : { cause: error };
  }
}

// Windows: taskkill over the tree of `pid`, a child whose exit Node has not
// reported. Synchronous, so Node keeps the child's handle open throughout and
// its PID cannot pass to another process before taskkill looks it up;
// `timeoutMs` bounds a taskkill that hangs. "sent" when it ended the tree,
// "gone" when the child had exited on its own before taskkill reached it, and
// otherwise taskkill's failed reply. One that could not start or timed out is
// a failure either way.
export function forceRunningWindowsTree(host: WindowsHost, pid: number, timeoutMs: number): "sent" | "gone" | TaskkillReply {
  const reply = host.spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true, encoding: "utf8", timeout: timeoutMs });
  if (reply.status === 0) return "sent";
  if (reply.error) return reply;
  try {
    host.kill(pid, 0);
  } catch (error) {
    if (noSuchProcess(error)) return "gone";
  }
  return reply;
}
