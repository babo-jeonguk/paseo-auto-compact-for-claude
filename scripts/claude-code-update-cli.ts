/**
 * CLI for the weekly `Claude Code update` workflow; `run-claude-code-update.ts`
 * is the entry the workflow starts, and it runs through npm, which names the npm
 * CLI it starts:
 * - `select [--min-age-days <N>] [--force] [--github-output <path>]`
 * - `report --candidate <ver> --pinned <ver> --result <success|failure|cancelled|skipped> --run-url <url> --paseo-versions <json> [--dry-run]`
 *
 * Both subcommands run only on `main`. Locally, set the ref the workflow sets:
 * `GITHUB_REF=refs/heads/main npm run claude-code-update -- select`.
 */

import { appendFile } from "node:fs/promises";
import { z } from "zod";
import { DAY_MS } from "../shared/units";
import {
  PACKUMENT_TIMEOUT_MS,
  ensureLabel,
  fetchRegistryJson,
  gh,
  listBotRecords,
  readRestPages,
  readSimulationDependencies,
  runCommand,
  runNpm,
} from "./ci-io";
import { parsePullPages } from "./github-records";
import {
  BASE_BRANCH,
  CLAUDE_CODE_PACKAGE,
  DEFAULT_MIN_RELEASE_AGE_DAYS,
  UPDATE_BRANCH,
  UPDATE_LABEL,
  failureCommentBody,
  failureIssueBody,
  failureIssueTitle,
  failureIssues,
  parsePackument,
  pinnedClaudeCode,
  planFailureAction,
  planPrAction,
  planSelection,
  prBody,
  prTitle,
  readTrackedPr,
  type FailureIssue,
  type TrackedPr,
} from "./claude-code-update";
import { assertVersion, InvalidVersion } from "./paseo-release";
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

// `select` tests and `report` bumps the base branch's code, and the workflow
// runs this script from that branch's checkout, so both refuse any other ref.
export class NotOnBaseBranch extends Error {
  override readonly name = "NotOnBaseBranch";
  readonly ref: string | undefined;
  constructor(ref: string | undefined) {
    super(`run this script on ${BASE_BRANCH} (GITHUB_REF=refs/heads/${BASE_BRANCH}); GITHUB_REF is ${ref ?? "unset"}`);
    this.ref = ref;
  }
}

// `--paseo-versions` is not a JSON array of exact versions.
export class InvalidPaseoVersions extends Error {
  override readonly name = "InvalidPaseoVersions";
  readonly value: string;
  constructor(value: string) {
    super(`invalid --paseo-versions value: ${value}`);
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
  paseoVersions: string[];
  dryRun: boolean;
}

function flagValue(args: string[], index: number, flag: string): string {
  const value = args[index + 1];
  if (value === undefined || value.startsWith("--")) throw new MissingArgument(flag);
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

const paseoVersionsSchema = z.array(z.string());

function parsePaseoVersions(value: string): string[] {
  let raw: unknown;
  try {
    raw = JSON.parse(value);
  } catch (error) {
    if (error instanceof SyntaxError) throw new InvalidPaseoVersions(value);
    throw error;
  }
  const parsed = paseoVersionsSchema.safeParse(raw);
  if (!parsed.success) throw new InvalidPaseoVersions(value);
  for (const version of parsed.data) {
    try {
      assertVersion(version);
    } catch (error) {
      if (error instanceof InvalidVersion) throw new InvalidPaseoVersions(value);
      throw error;
    }
  }
  return parsed.data;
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
  let paseoVersions: string[] | undefined;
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
      case "--paseo-versions":
        paseoVersions = parsePaseoVersions(flagValue(args, index, arg));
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
  if (paseoVersions === undefined) throw new MissingArgument("--paseo-versions");
  // The versions reach `compareVersions` in the planners; validate them here so
  // a malformed argument names itself before any npm or gh call.
  assertVersion(candidate);
  assertVersion(pinned);
  return { candidate, pinned, result, runUrl, paseoVersions, dryRun };
}

function assertOnBaseBranch(): void {
  const ref = process.env.GITHUB_REF;
  if (ref !== `refs/heads/${BASE_BRANCH}`) throw new NotOnBaseBranch(ref);
}

async function readPinned(): Promise<string> {
  return pinnedClaudeCode(await readSimulationDependencies());
}

// The owner-qualified head names this repository's bot branch exactly: a fork's
// same-named branch is excluded by the query, and there is no page cap.
async function readOpenPr(): Promise<TrackedPr | null> {
  const pages = await readRestPages(
    `repos/{owner}/{repo}/pulls?state=open&head={owner}:${UPDATE_BRANCH}&base=${BASE_BRANCH}&per_page=100`,
    "pulls",
  );
  const pr = parsePullPages(pages)[0];
  return pr ? readTrackedPr(pr) : null;
}

async function readFailureIssues(): Promise<FailureIssue[]> {
  return failureIssues(await listBotRecords(UPDATE_LABEL, "open"));
}

async function runSelect(options: SelectOptions): Promise<void> {
  const pinned = await readPinned();
  const paseoVersions = stablePaseoVersions();
  const packument = parsePackument(await fetchRegistryJson(PACKUMENT_URL, PACKUMENT_TIMEOUT_MS), PACKUMENT_URL);
  const openPr = await readOpenPr();
  const issues = await readFailureIssues();
  const decision = planSelection({
    packument,
    pinned,
    nowMs: Date.now(),
    minAgeMs: options.minAgeDays * DAY_MS,
    openPr,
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

// The update label's one definition: the bump PR and the failure tracker both carry it.
function ensureUpdateLabel(): Promise<string> {
  return ensureLabel(UPDATE_LABEL, "1d76db", "Claude Code simulation updates");
}

async function reportSuccess(options: ReportOptions): Promise<void> {
  const currentPinned = await readPinned();
  const openPr = await readOpenPr();
  const action = planPrAction({ candidate: options.candidate, pinned: currentPinned, openPr });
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
  await ensureUpdateLabel();
  const body = prBody(options.candidate, currentPinned, options.runUrl, options.paseoVersions);
  switch (action.kind) {
    case "create":
      await gh([
        "pr",
        "create",
        "--base",
        BASE_BRANCH,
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
      await ensureUpdateLabel();
      await gh(
        ["issue", "create", "--title", failureIssueTitle(), "--label", UPDATE_LABEL, "--body-file", "-"],
        failureIssueBody(options.candidate, options.pinned, options.runUrl, owner),
      );
      return;
    case "record":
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

export async function main(argv: string[]): Promise<void> {
  const [subcommand, ...rest] = argv;
  if (subcommand === undefined) throw new MissingArgument("subcommand");
  switch (subcommand) {
    case "select": {
      const options = parseSelectArgs(rest);
      assertOnBaseBranch();
      await runSelect(options);
      return;
    }
    case "report": {
      const options = parseReportArgs(rest);
      assertOnBaseBranch();
      await runReport(options);
      return;
    }
    default:
      throw new UnknownSubcommand(subcommand);
  }
}
