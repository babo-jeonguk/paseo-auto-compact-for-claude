/**
 * CLI runner for the weekly `Claude Code update` workflow:
 * - `select [--min-age-days <N>] [--force] [--github-output <path>]`
 * - `report --candidate <ver> --pinned <ver> --result <success|failure|cancelled|skipped> --run-url <url> [--dry-run]`
 */

import { appendFile, readFile } from "node:fs/promises";
import { PACKUMENT_TIMEOUT_MS, fetchRegistryJson, gh, runCommand, runNpm } from "./ci-io";
import {
  CLAUDE_CODE_PACKAGE,
  DAY_MS,
  DEFAULT_MIN_RELEASE_AGE_DAYS,
  InvalidGhPayload,
  UPDATE_BRANCH,
  UPDATE_LABEL,
  failureCommentBody,
  failureIssueBody,
  failureIssueTitle,
  parseFailureIssues,
  parseOpenPrs,
  parsePackument,
  pinnedClaudeCode,
  planFailureAction,
  planPrAction,
  planSelection,
  prBody,
  prTitle,
  type FailureIssue,
  type TrackedPr,
} from "./claude-code-update";
import { compareVersions } from "./paseo-release";
import { stablePaseoVersions } from "../tests/simulation/paseo-versions.mjs";

const PACKUMENT_URL = "https://registry.npmjs.org/@anthropic-ai%2Fclaude-code";

export class MissingArgument extends Error {
  override readonly name = "MissingArgument";
  readonly argument: string;
  constructor(argument: string) {
    super(`missing required argument: ${argument}`);
    this.argument = argument;
  }
}

export class UnknownOption extends Error {
  override readonly name = "UnknownOption";
  readonly option: string;
  constructor(option: string) {
    super(`unknown option: ${option}`);
    this.option = option;
  }
}

export class UnknownSubcommand extends Error {
  override readonly name = "UnknownSubcommand";
  readonly subcommand: string;
  constructor(subcommand: string) {
    super(`unknown subcommand: ${subcommand}`);
    this.subcommand = subcommand;
  }
}

export class InvalidMinAgeDays extends Error {
  override readonly name = "InvalidMinAgeDays";
  readonly value: string;
  constructor(value: string) {
    super(`invalid --min-age-days value: ${value}`);
    this.value = value;
  }
}

export class InvalidSimulationResult extends Error {
  override readonly name = "InvalidSimulationResult";
  readonly value: string;
  constructor(value: string) {
    super(`invalid --result value: ${value}`);
    this.value = value;
  }
}

type SimulationResult = "success" | "failure" | "cancelled" | "skipped";

interface SelectOptions {
  minAgeDays: number;
  force: boolean;
  githubOutput: string | undefined;
}

interface ReportOptions {
  candidate: string;
  pinned: string;
  result: SimulationResult;
  runUrl: string;
  dryRun: boolean;
}

function flagValue(args: string[], index: number, flag: string): string {
  const value = args[index + 1];
  if (value === undefined) throw new MissingArgument(flag);
  return value;
}

function parseMinAgeDays(value: string): number {
  const parsed = Number(value);
  if (value.trim() === "" || !Number.isFinite(parsed) || parsed < 0) throw new InvalidMinAgeDays(value);
  return parsed;
}

function parseSimulationResult(value: string): SimulationResult {
  switch (value) {
    case "success":
    case "failure":
    case "cancelled":
    case "skipped":
      return value;
    default:
      throw new InvalidSimulationResult(value);
  }
}

function parseSelectArgs(args: string[]): SelectOptions {
  let minAgeDays = DEFAULT_MIN_RELEASE_AGE_DAYS;
  let force = false;
  let githubOutput: string | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--force") {
      force = true;
    } else if (arg === "--min-age-days") {
      minAgeDays = parseMinAgeDays(flagValue(args, index, arg));
      index += 1;
    } else if (arg === "--github-output") {
      githubOutput = flagValue(args, index, arg);
      index += 1;
    } else {
      throw new UnknownOption(arg);
    }
  }
  return { minAgeDays, force, githubOutput };
}

function parseReportArgs(args: string[]): ReportOptions {
  let candidate: string | undefined;
  let pinned: string | undefined;
  let result: SimulationResult | undefined;
  let runUrl: string | undefined;
  let dryRun = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    switch (arg) {
      case "--candidate":
        candidate = flagValue(args, index, arg);
        index += 1;
        break;
      case "--pinned":
        pinned = flagValue(args, index, arg);
        index += 1;
        break;
      case "--result":
        result = parseSimulationResult(flagValue(args, index, arg));
        index += 1;
        break;
      case "--run-url":
        runUrl = flagValue(args, index, arg);
        index += 1;
        break;
      case "--dry-run":
        dryRun = true;
        break;
      default:
        throw new UnknownOption(arg);
    }
  }
  if (candidate === undefined) throw new MissingArgument("--candidate");
  if (pinned === undefined) throw new MissingArgument("--pinned");
  if (result === undefined) throw new MissingArgument("--result");
  if (runUrl === undefined) throw new MissingArgument("--run-url");
  // The versions reach `compareVersions` in the planners; validate them here so
  // a malformed argument names itself before any npm or gh call.
  compareVersions(candidate, candidate);
  compareVersions(pinned, pinned);
  return { candidate, pinned, result, runUrl, dryRun };
}

async function readPinned(): Promise<string> {
  const url = new URL("../tests/simulation/package.json", import.meta.url);
  const pkg = JSON.parse(await readFile(url, "utf8")) as { dependencies?: Record<string, string> };
  return pinnedClaudeCode(pkg.dependencies ?? {});
}

function parseGhJson(output: string, command: string): unknown {
  try {
    return JSON.parse(output);
  } catch (error) {
    if (error instanceof SyntaxError) throw new InvalidGhPayload(command, "json");
    throw error;
  }
}

async function readOpenPrs(): Promise<TrackedPr[]> {
  const output = await gh(["pr", "list", "--state", "open", "--head", UPDATE_BRANCH, "--json", "number,body"]);
  return parseOpenPrs(parseGhJson(output, "pr list"));
}

async function readFailureIssues(): Promise<FailureIssue[]> {
  const output = await gh([
    "issue",
    "list",
    "--state",
    "all",
    "--label",
    UPDATE_LABEL,
    "--limit",
    "200",
    "--json",
    "number,state,body,comments",
  ]);
  return parseFailureIssues(parseGhJson(output, "issue list"));
}

async function runSelect(options: SelectOptions): Promise<void> {
  const pinned = await readPinned();
  const paseoVersions = stablePaseoVersions();
  const packument = parsePackument(await fetchRegistryJson(PACKUMENT_URL, PACKUMENT_TIMEOUT_MS), PACKUMENT_URL);
  const openPrs = await readOpenPrs();
  const issues = await readFailureIssues();
  const decision = planSelection({
    packument,
    pinned,
    nowMs: Date.now(),
    minAgeMs: options.minAgeDays * DAY_MS,
    openPr: openPrs[0] ?? null,
    issues,
    force: options.force,
  });
  console.log(JSON.stringify({ pinned, paseoVersions, decision }));
  if (options.githubOutput !== undefined) {
    const candidate = decision.kind === "test" ? decision.candidate : "";
    await appendFile(
      options.githubOutput,
      `candidate=${candidate}\npinned=${pinned}\npaseo_versions=${JSON.stringify(paseoVersions)}\n`,
    );
  }
}

async function reportSuccess(options: ReportOptions): Promise<void> {
  const currentPinned = await readPinned();
  const openPrs = await readOpenPrs();
  const action = planPrAction({ candidate: options.candidate, pinned: currentPinned, openPr: openPrs[0] ?? null });
  console.log(JSON.stringify({ action }));
  if (options.dryRun || action.kind === "none") return;

  await runNpm([
    "install",
    "--prefix",
    "tests/simulation",
    "--ignore-scripts",
    "--no-audit",
    "--no-fund",
    "--save-exact",
    `${CLAUDE_CODE_PACKAGE}@${options.candidate}`,
  ]);
  const status = (
    await runCommand("git", [
      "status",
      "--porcelain",
      "tests/simulation/package.json",
      "tests/simulation/package-lock.json",
    ])
  ).trim();
  // Nothing changed on disk: the lockfile already pins the candidate, so there
  // is no commit to make and no branch to push.
  if (status === "") return;
  await runNpm(["run", "check"]);
  await runCommand("git", ["config", "user.name", "github-actions[bot]"]);
  await runCommand("git", ["config", "user.email", "41898282+github-actions[bot]@users.noreply.github.com"]);
  await runCommand("git", ["checkout", "-B", UPDATE_BRANCH]);
  await runCommand("git", ["add", "tests/simulation/package.json", "tests/simulation/package-lock.json"]);
  await runCommand("git", ["commit", "-m", prTitle(options.candidate)]);
  await runCommand("git", ["push", "--force", "origin", `HEAD:refs/heads/${UPDATE_BRANCH}`]);
  await gh([
    "label",
    "create",
    UPDATE_LABEL,
    "--color",
    "1d76db",
    "--description",
    "Claude Code simulation updates",
    "--force",
  ]);
  const body = prBody(options.candidate, currentPinned, options.runUrl, stablePaseoVersions());
  switch (action.kind) {
    case "create":
      await gh([
        "pr",
        "create",
        "--base",
        "main",
        "--head",
        UPDATE_BRANCH,
        "--title",
        prTitle(options.candidate),
        "--label",
        UPDATE_LABEL,
        "--body-file",
        "-",
      ], body);
      return;
    case "update":
      await gh(
        ["pr", "edit", String(action.pr), "--title", prTitle(options.candidate), "--body-file", "-"],
        body,
      );
      return;
  }
}

async function reportFailure(options: ReportOptions): Promise<void> {
  const issues = await readFailureIssues();
  const action = planFailureAction({ candidate: options.candidate, pinned: options.pinned, issues });
  console.log(JSON.stringify({ action }));
  if (options.dryRun || action.kind === "none") return;
  const owner = process.env.GITHUB_REPOSITORY_OWNER || undefined;
  switch (action.kind) {
    case "open":
      await gh([
        "label",
        "create",
        UPDATE_LABEL,
        "--color",
        "1d76db",
        "--description",
        "Claude Code simulation updates",
        "--force",
      ]);
      await gh(
        ["issue", "create", "--title", failureIssueTitle(), "--label", UPDATE_LABEL, "--body-file", "-"],
        failureIssueBody(options.candidate, options.pinned, options.runUrl, owner),
      );
      return;
    case "comment":
      await gh(
        ["issue", "comment", String(action.issue), "--body-file", "-"],
        failureCommentBody(options.candidate, options.pinned, options.runUrl, owner),
      );
      return;
  }
}

async function runReport(options: ReportOptions): Promise<void> {
  switch (options.result) {
    case "cancelled":
    case "skipped":
      console.log(JSON.stringify({ action: { kind: "none", reason: options.result } }));
      return;
    case "success":
      await reportSuccess(options);
      return;
    case "failure":
      await reportFailure(options);
      return;
  }
}

async function main(): Promise<void> {
  const [subcommand, ...rest] = process.argv.slice(2);
  if (subcommand === undefined) throw new MissingArgument("subcommand");
  switch (subcommand) {
    case "select":
      await runSelect(parseSelectArgs(rest));
      return;
    case "report":
      await runReport(parseReportArgs(rest));
      return;
    default:
      throw new UnknownSubcommand(subcommand);
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
