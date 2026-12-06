/**
 * Shared CI script I/O: npm registry fetches, `gh` CLI calls, and external
 * commands (`git`, `npm`). Kept side-effect-free so unit tests can import its
 * constants and error types directly.
 */

import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { z } from "zod";
import { parseBotIssues, parseGhJson, type BotIssue } from "./github-records";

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

// npm starts this script (`npm run …`) and names its own CLI in `npm_execpath`;
// without it there is no npm executable this script may safely start.
export class NotRunThroughNpm extends Error {
  override readonly name = "NotRunThroughNpm";
  constructor() {
    super("run this script through npm, which names its own CLI in npm_execpath");
  }
}

// `tests/simulation/package.json` is not JSON or lacks the dependencies record.
export class InvalidSimulationManifest extends Error {
  override readonly name = "InvalidSimulationManifest";
  readonly field: string;
  constructor(field: string) {
    super(`invalid tests/simulation/package.json: ${field}`);
    this.field = field;
  }
}

// One child-process runner for `gh` and the other CLIs: the 4-argument
// `execFile` call and `stdin.end` are the contract the fakes replace, and
// `toError` builds the failure the caller classifies.
function execText(
  command: string,
  args: string[],
  input: string | undefined,
  toError: (stderr: string, cause: Error) => Error,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(command, args, { maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) reject(toError(stderr, error));
      else resolve(stdout);
    });
    child.stdin?.end(input ?? "");
  });
}

export function gh(args: string[], input?: string): Promise<string> {
  return execText("gh", args, input, (stderr, cause) => new GhCommandFailed(args, stderr, cause));
}

export function runCommand(command: string, args: string[], input?: string): Promise<string> {
  return execText(command, args, input, (stderr, cause) => new ExternalCommandFailed(command, args, stderr, cause));
}

// npm is started only through the npm that runs this script, so every platform
// gets the same executable without a `.cmd` shim.
export function runNpm(args: string[]): Promise<string> {
  const execPath = process.env.npm_execpath;
  if (!execPath) throw new NotRunThroughNpm();
  return runCommand(process.execPath, [execPath, ...args]);
}

const simulationManifestSchema = z.object({
  dependencies: z.record(z.string(), z.string()).optional(),
});

/** The simulation's dependency specs; an absent `dependencies` record is empty. */
export async function readSimulationDependencies(): Promise<Record<string, string>> {
  const url = new URL("../tests/simulation/package.json", import.meta.url);
  const text = await readFile(url, "utf8");
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) throw new InvalidSimulationManifest("json");
    throw error;
  }
  const parsed = simulationManifestSchema.safeParse(raw);
  if (!parsed.success) throw new InvalidSimulationManifest("dependencies");
  return parsed.data.dependencies ?? {};
}

/** Creates or updates the label every automation record carries. */
export function ensureLabel(name: string, color: string, description: string): Promise<string> {
  return gh(["label", "create", name, "--color", color, "--description", description, "--force"]);
}

/** The bot-authored issues under `label`; closed ones are included with `"all"`. */
export async function listBotIssues(label: string, state: "open" | "all"): Promise<BotIssue[]> {
  const output = await gh([
    "issue",
    "list",
    "--state",
    state,
    "--label",
    label,
    "--limit",
    "200",
    "--json",
    "number,body,author",
  ]);
  return parseBotIssues(parseGhJson(output, "issue list"));
}

/** Rewrites an issue body from stdin, the read-modify-write a record appends to. */
export function updateIssueBody(issue: number, body: string): Promise<string> {
  return gh(["issue", "edit", String(issue), "--body-file", "-"], body);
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
