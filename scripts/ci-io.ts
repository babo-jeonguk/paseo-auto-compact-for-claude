/**
 * Shared CI script I/O: npm registry fetches, `gh` CLI calls, and external
 * commands (`git`, `npm`). Kept side-effect-free so unit tests can import its
 * constants and error types directly.
 */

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

export function gh(_args: string[], _input?: string): Promise<string> {
  throw new TypeError("not implemented");
}

export function runCommand(_command: string, _args: string[], _input?: string): Promise<string> {
  throw new TypeError("not implemented");
}

export function runNpm(_args: string[]): Promise<string> {
  throw new TypeError("not implemented");
}

export async function fetchRegistryJson(_url: string, _timeoutMs: number): Promise<unknown> {
  throw new TypeError("not implemented");
}
