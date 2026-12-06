/**
 * Shared CI script I/O: npm registry fetches, `gh` CLI calls, and external
 * commands (`git`, `npm`). Kept side-effect-free so unit tests can import its
 * constants and error types directly.
 */

import { execFile } from "node:child_process";

// The npm registry answers a small `dist-tags` document in well under a second;
// a stalled request should fail the run, which the next day's run repeats,
// rather than hold the job until its own timeout.
export const REGISTRY_TIMEOUT_MS = 15_000;

// The full `@anthropic-ai/claude-code` packument (needed for per-version `time`
// stamps) is ~1.6 MB; allow double the dist-tags bound while still failing
// promptly on a stalled registry connection.
export const PACKUMENT_TIMEOUT_MS = 30_000;

// A gh CLI call that exited with an error: `args` is what was run, `stderr`
// what gh printed, and `cause` the failure the CLI reported.
export class GhCommandFailed extends Error {
  override readonly name = "GhCommandFailed";
  readonly args: string[];
  readonly stderr: string;
  constructor(args: string[], stderr: string, cause: Error) {
    super(`gh ${args[0]} ${args[1]} failed: ${stderr.trim() || cause.message}`, { cause });
    this.args = args;
    this.stderr = stderr;
  }
}

// An external CLI command (`git`, `npm`) that exited with an error.
export class ExternalCommandFailed extends Error {
  override readonly name = "ExternalCommandFailed";
  readonly command: string;
  readonly args: string[];
  readonly stderr: string;
  constructor(command: string, args: string[], stderr: string, cause: Error) {
    super(`${command} ${args[0] ?? ""} failed: ${stderr.trim() || cause.message}`, { cause });
    this.command = command;
    this.args = args;
    this.stderr = stderr;
  }
}

// The npm registry answered an error status to `url`.
export class RegistryError extends Error {
  override readonly name = "RegistryError";
  readonly status: number;
  readonly url: string;
  constructor(url: string, status: number) {
    super(`npm registry answered ${status}`);
    this.url = url;
    this.status = status;
  }
}

export function gh(args: string[], input?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile("gh", args, { maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) reject(new GhCommandFailed(args, stderr, error));
      else resolve(stdout);
    });
    child.stdin?.end(input ?? "");
  });
}

export function runCommand(command: string, args: string[], input?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(command, args, { maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) reject(new ExternalCommandFailed(command, args, stderr, error));
      else resolve(stdout);
    });
    child.stdin?.end(input ?? "");
  });
}

export function runNpm(args: string[]): Promise<string> {
  const execPath = process.env.npm_execpath;
  if (execPath) return runCommand(process.execPath, [execPath, ...args]);
  // On Windows npm is a `.cmd` shim that execFile cannot start directly, so
  // cmd.exe resolves and runs it.
  if (process.platform === "win32") return runCommand("cmd.exe", ["/d", "/c", "npm", ...args]);
  return runCommand("npm", args);
}

export async function fetchRegistryJson(url: string, timeoutMs: number): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) throw new RegistryError(url, response.status);
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}
