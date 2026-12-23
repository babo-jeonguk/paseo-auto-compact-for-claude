// The forced end of a child's process tree, for the unit tests' scope (scope.ts)
// and the harness's stop (tests/simulation/process-tree.mjs). It says nothing
// about an exit: the caller still waits for one.

interface KillHost { kill(pid: number, signal: "SIGKILL" | 0): unknown }
interface TaskkillReply { status: number | null; error?: Error; signal?: string | null; stdout?: string | null; stderr?: string | null }
interface WindowsHost extends KillHost {
  spawnSync(command: string, args: string[], options: { windowsHide: true; encoding: "utf8"; timeout: number }): TaskkillReply;
}

const noSuchProcess = (error: unknown) => (error as NodeJS.ErrnoException).code === "ESRCH";

// The group can outlive its leader.
export function forceProcessGroup(host: KillHost, leaderPid: number): "sent" | "gone" | { cause: unknown } {
  try {
    host.kill(-leaderPid, "SIGKILL");
    return "sent";
  } catch (error) {
    return noSuchProcess(error) ? "gone" : { cause: error };
  }
}

// For a child whose exit Node has not reported. Synchronous, so Node keeps the
// child's handle open and its PID cannot pass to another process before taskkill
// looks it up. A taskkill that could not start or timed out is a failure even
// with the child gone: the rest of its tree may not be.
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
