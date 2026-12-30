/**
 * Shared CI script I/O: npm registry fetches, `gh` CLI calls, and external
 * commands (`git`, `npm`). Kept side-effect-free so unit tests can import its
 * constants and error types directly.
 */

import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { finished } from "node:stream";
import { z } from "zod";
import { SECOND_MS } from "../shared/units";
import {
  parseCommentPages,
  parseGhJson,
  parseIssuePages,
  type BotRecord,
} from "./github-records";
import { npmInstallEnv } from "./npm-env";

// The npm registry answers a small `dist-tags` document in well under a second;
// a stalled request should fail the run, which the next day's run repeats,
// rather than hold the job until its own timeout.
export const REGISTRY_TIMEOUT_MS = 15 * SECOND_MS;

// The full `@anthropic-ai/claude-code` packument (needed for per-version `time`
// stamps) is ~1.6 MB; allow double the dist-tags bound while still failing
// promptly on a stalled registry connection.
export const PACKUMENT_TIMEOUT_MS = 30 * SECOND_MS;

// A gh CLI call that failed: it could not be started, exited with an error, or
// its input could not be written even if it then exited 0. `args` is what was
// run, `stderr` what gh printed, and `cause` the underlying failure.
export class GhCommandFailed extends Error {
  override readonly name = "GhCommandFailed";
  readonly args: string[];
  readonly stderr: string;
  constructor(args: string[], stderr: string, cause: Error) {
    super(`gh ${args.join(" ")} failed: ${stderr.trim() || cause.message}`, { cause });
    this.args = args;
    this.stderr = stderr;
  }
}

// An external CLI command (`git`, `npm`) that failed: it could not be started,
// exited with an error, or its input could not be written even if it then exited 0.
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

// `tests/simulation/package.json` is not JSON (`field: "json"`), or is not an object
// whose `dependencies`, if present, is a record of strings (`field: "dependencies"`).
// An object without `dependencies` reads as having none.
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
//
// A command can exit before reading all of its input: writing the rest then
// fails with EPIPE even though the command's own exit reports. Both outcomes
// must be heard before settling, so a write that did not reach the command is
// rejected rather than reported as success. Rejecting a gh write that may still
// have landed is safe: the next run reads any record it made back.
function execText(
  command: string,
  args: string[],
  input: string | undefined,
  toError: (stderr: string, cause: Error) => Error,
  env?: NodeJS.ProcessEnv,
): Promise<string> {
  return new Promise((resolve, reject) => {
    let commandError: Error | null | undefined;
    let commandStdout = "";
    let commandStderr = "";
    let commandDone = false;
    let stdinError: Error | null = null;
    let stdinDone = false;
    const settle = () => {
      if (!commandDone || !stdinDone) return;
      if (commandError) reject(toError(commandStderr, commandError));
      else if (stdinError) reject(toError(commandStderr, stdinError));
      else resolve(commandStdout);
    };
    const child = execFile(command, args, { maxBuffer: 16 * 1024 * 1024, env }, (error, stdout, stderr) => {
      commandError = error;
      commandStdout = stdout;
      commandStderr = stderr;
      commandDone = true;
      settle();
    });
    if (child.stdin) {
      // `finished` also attaches the error listener that keeps a broken pipe
      // from becoming an unhandled event.
      finished(child.stdin, (error) => {
        stdinError = error ?? null;
        stdinDone = true;
        settle();
      });
      child.stdin.end(input ?? "");
    } else {
      stdinDone = true;
      settle();
    }
  });
}

export function gh(args: string[], input?: string): Promise<string> {
  return execText("gh", args, input, (stderr, cause) => new GhCommandFailed(args, stderr, cause));
}

export function runCommand(command: string, args: string[], input?: string, env?: NodeJS.ProcessEnv): Promise<string> {
  return execText(command, args, input, (stderr, cause) => new ExternalCommandFailed(command, args, stderr, cause), env);
}

// npm is started only through the npm that runs this script, so every platform
// gets the same executable without a `.cmd` shim.
export function runNpm(args: string[]): Promise<string> {
  const execPath = process.env.npm_execpath;
  if (!execPath) throw new NotRunThroughNpm();
  return runCommand(process.execPath, [execPath, ...args], undefined, npmInstallEnv(process.env));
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

// Every REST read goes through here so pagination (`--paginate --slurp` wraps
// each page's array in one outer array) and JSON handling are stated once.
export async function readRestPages(endpoint: string, read: string): Promise<unknown> {
  return parseGhJson(await gh(["api", "--paginate", "--slurp", endpoint]), read);
}

/** The bot's records under `label`: each issue's body, then the bot's comments on it. */
export async function listBotRecords(label: string, state: "open" | "all"): Promise<BotRecord[]> {
  const issuesPages = await readRestPages(
    `repos/{owner}/{repo}/issues?labels=${encodeURIComponent(label)}&state=${state}&per_page=100`,
    "issues",
  );
  const issues = parseIssuePages(issuesPages);
  const records: BotRecord[] = [];
  for (const issue of issues) {
    const commentsPages = await readRestPages(
      `repos/{owner}/{repo}/issues/${issue.number}/comments?per_page=100`,
      "comments",
    );
    const comments = parseCommentPages(commentsPages);
    records.push({ number: issue.number, texts: [issue.body, ...comments] });
  }
  return records;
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

// The one top-level owner of a CI script's failure: runs `main` with the
// script's arguments and, if it fails, prints the error (type, fields, stack)
// and exits nonzero.
export function runCli(main: (argv: string[]) => Promise<void>): void {
  main(process.argv.slice(2)).catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
}
