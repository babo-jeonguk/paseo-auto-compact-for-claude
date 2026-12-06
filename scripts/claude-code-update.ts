/**
 * Pure decision logic for weekly `@anthropic-ai/claude-code` simulation checks:
 * selects a mature release, parses GitHub PR/issue markers, and plans bump PRs
 * or failure reports. I/O lives in `run-claude-code-update.ts`.
 */

import { z } from "zod";
import { InvalidVersion, compareVersions, isPrerelease } from "./paseo-release";

export const CLAUDE_CODE_PACKAGE = "@anthropic-ai/claude-code";
export const UPDATE_BRANCH = "chore/claude-code-update";
export const UPDATE_LABEL = "claude-code-update";
// One calendar day in milliseconds, used to express the release maturity window.
export const DAY_MS = 24 * 60 * 60_000;
export const DEFAULT_MIN_RELEASE_AGE_DAYS = 3;
// Wait three days after npm publication so retracted or broken releases settle
// before the weekly job tests and proposes a pin bump.
export const DEFAULT_MIN_RELEASE_AGE_MS = DEFAULT_MIN_RELEASE_AGE_DAYS * DAY_MS;

export interface PackumentVersion {
  deprecated?: string | boolean;
}

export interface Packument {
  distTags: Record<string, string>;
  versions: Record<string, PackumentVersion>;
  time: Record<string, string>;
}

export interface TrackedPr {
  number: number;
  version: string | null;
}

export interface FailureIssue {
  number: number;
  state: "OPEN" | "CLOSED";
  versions: string[];
}

export type SelectionDecision =
  | { kind: "none"; reason: "up-to-date" }
  | { kind: "none"; reason: "pr-already-open"; candidate: string; pr: number }
  | { kind: "none"; reason: "failure-already-reported"; candidate: string; issue: number }
  | { kind: "test"; candidate: string; pinned: string };

export type PrAction =
  | { kind: "none"; reason: "already-pinned"; candidate: string; pinned: string }
  | { kind: "create"; candidate: string; pinned: string }
  | { kind: "update"; pr: number; candidate: string; pinned: string };

export type FailureAction =
  | { kind: "open"; candidate: string; pinned: string }
  | { kind: "comment"; issue: number; candidate: string; pinned: string }
  | { kind: "none"; issue: number; candidate: string };

// `tests/simulation/package.json` pins no `@anthropic-ai/claude-code` version.
export class NoPinnedClaudeCodeVersion extends Error {
  override readonly name = "NoPinnedClaudeCodeVersion";
  constructor() {
    super(`the simulation pins no ${CLAUDE_CODE_PACKAGE} version`);
  }
}

// The npm registry packument lacked a required field or had the wrong shape.
export class InvalidPackument extends Error {
  override readonly name = "InvalidPackument";
  readonly url: string;
  readonly field: string;
  constructor(url: string, field: string) {
    super(`invalid npm packument from ${url}: ${field}`);
    this.url = url;
    this.field = field;
  }
}

// A `gh` JSON response did not match the expected schema.
export class InvalidGhPayload extends Error {
  override readonly name = "InvalidGhPayload";
  readonly command: string;
  readonly field: string;
  constructor(command: string, field: string) {
    super(`invalid gh payload for ${command}: ${field}`);
    this.command = command;
    this.field = field;
  }
}

// External JSON is validated at the boundary; each field gets its own schema so
// a malformed payload names the field that failed.
const packumentVersionSchema = z.object({
  deprecated: z.union([z.string(), z.boolean()]).optional(),
});

const versionsSchema = z
  .record(z.string(), packumentVersionSchema)
  .refine((versions) => Object.keys(versions).length > 0);

const timeSchema = z
  .record(z.string(), z.string())
  .refine((time) => Object.keys(time).length > 0);

const distTagsSchema = z.record(z.string(), z.string());

const packumentRootSchema = z.record(z.string(), z.unknown());

const openPrsSchema = z.array(
  z.object({
    number: z.number().int().positive(),
    body: z.string(),
  }),
);

const failureIssuesSchema = z.array(
  z.object({
    number: z.number().int().positive(),
    state: z.enum(["OPEN", "CLOSED"]),
    body: z.string(),
    comments: z.array(z.object({ body: z.string() })),
  }),
);

const TRACKED_PR_MARKER = /<!-- claude-code-update version=(\S+) -->/;
const FAILURE_MARKER = /<!-- claude-code-update-failure version=(\S+) -->/g;

function trackedPrMarker(version: string): string {
  return `<!-- claude-code-update version=${version} -->`;
}

function failureMarker(version: string): string {
  return `<!-- claude-code-update-failure version=${version} -->`;
}

function releaseNotes(version: string): string {
  return `https://github.com/anthropics/claude-code/releases/tag/v${version}`;
}

function mention(owner: string | undefined): string {
  return owner ? `@${owner} ` : "";
}

export function pinnedClaudeCode(dependencies: Record<string, string>): string {
  const pinned = dependencies[CLAUDE_CODE_PACKAGE];
  if (typeof pinned !== "string") throw new NoPinnedClaudeCodeVersion();
  const version = pinned.trim();
  // An exact pin gives the same version twice; a range such as `^2.1.306`
  // throws `InvalidVersion` from the parser.
  compareVersions(version, version);
  return version;
}

export function parsePackument(raw: unknown, url: string): Packument {
  const root = packumentRootSchema.safeParse(raw);
  if (!root.success) throw new InvalidPackument(url, "root");
  const versions = versionsSchema.safeParse(root.data.versions);
  if (!versions.success) throw new InvalidPackument(url, "versions");
  const time = timeSchema.safeParse(root.data.time);
  if (!time.success) throw new InvalidPackument(url, "time");
  let distTags: Record<string, string> = {};
  const rawDistTags = root.data["dist-tags"];
  if (rawDistTags !== undefined) {
    const parsedDistTags = distTagsSchema.safeParse(rawDistTags);
    if (!parsedDistTags.success) throw new InvalidPackument(url, "dist-tags");
    distTags = parsedDistTags.data;
  }
  return { distTags, versions: versions.data, time: time.data };
}

export function parseOpenPrs(raw: unknown): TrackedPr[] {
  const parsed = openPrsSchema.safeParse(raw);
  if (!parsed.success) throw new InvalidGhPayload("pr list", "root");
  return parsed.data.map(readTrackedPr);
}

export function parseFailureIssues(raw: unknown): FailureIssue[] {
  const parsed = failureIssuesSchema.safeParse(raw);
  if (!parsed.success) throw new InvalidGhPayload("issue list", "root");
  return parsed.data
    .map((issue) =>
      readFailureIssue({
        number: issue.number,
        state: issue.state,
        texts: [issue.body, ...issue.comments.map((comment) => comment.body)],
      }),
    )
    .filter((issue): issue is FailureIssue => issue !== null);
}

export function selectMatureCandidate(
  packument: Packument,
  pinned: string,
  nowMs: number,
  minAgeMs: number,
): string | null {
  // Throws `InvalidVersion` when the pin or `dist-tags.latest` is not an exact version.
  compareVersions(pinned, pinned);
  const latest = packument.distTags.latest;
  if (latest !== undefined) compareVersions(latest, latest);
  const candidates: string[] = [];
  for (const [version, meta] of Object.entries(packument.versions)) {
    if (meta.deprecated) continue;
    try {
      if (isPrerelease(version)) continue;
      if (compareVersions(version, pinned) <= 0) continue;
      if (latest !== undefined && compareVersions(version, latest) > 0) continue;
    } catch (error) {
      if (error instanceof InvalidVersion) continue;
      throw error;
    }
    const published = packument.time[version];
    if (typeof published !== "string") continue;
    const publishedMs = Date.parse(published);
    if (!Number.isFinite(publishedMs)) continue;
    if (nowMs - publishedMs < minAgeMs) continue;
    candidates.push(version);
  }
  return candidates.sort(compareVersions).at(-1) ?? null;
}

export function readTrackedPr(pr: { number: number; body: string }): TrackedPr {
  const match = TRACKED_PR_MARKER.exec(pr.body);
  return { number: pr.number, version: match?.[1] ?? null };
}

export function readFailureIssue(issue: { number: number; state: "OPEN" | "CLOSED"; texts: string[] }): FailureIssue | null {
  const versions: string[] = [];
  for (const text of issue.texts) {
    for (const match of text.matchAll(FAILURE_MARKER)) versions.push(match[1]);
  }
  return versions.length > 0 ? { number: issue.number, state: issue.state, versions } : null;
}

export function planSelection(input: {
  packument: Packument;
  pinned: string;
  nowMs: number;
  minAgeMs: number;
  openPr: TrackedPr | null;
  issues: FailureIssue[];
  force: boolean;
}): SelectionDecision {
  const { packument, pinned, nowMs, minAgeMs, openPr, issues, force } = input;
  const candidate = selectMatureCandidate(packument, pinned, nowMs, minAgeMs);
  if (candidate === null) return { kind: "none", reason: "up-to-date" };
  if (!force && openPr?.version === candidate) {
    return { kind: "none", reason: "pr-already-open", candidate, pr: openPr.number };
  }
  if (!force) {
    const reported = issues.find((issue) => issue.state === "OPEN" && issue.versions.includes(candidate));
    if (reported) {
      return { kind: "none", reason: "failure-already-reported", candidate, issue: reported.number };
    }
  }
  return { kind: "test", candidate, pinned };
}

export function planPrAction(input: {
  candidate: string;
  pinned: string;
  openPr: TrackedPr | null;
}): PrAction {
  const { candidate, pinned, openPr } = input;
  if (compareVersions(candidate, pinned) <= 0) {
    return { kind: "none", reason: "already-pinned", candidate, pinned };
  }
  if (openPr) return { kind: "update", pr: openPr.number, candidate, pinned };
  return { kind: "create", candidate, pinned };
}

export function planFailureAction(input: {
  candidate: string;
  pinned: string;
  issues: FailureIssue[];
}): FailureAction {
  const { candidate, pinned, issues } = input;
  const open = issues.find((issue) => issue.state === "OPEN");
  if (!open) return { kind: "open", candidate, pinned };
  if (open.versions.includes(candidate)) return { kind: "none", issue: open.number, candidate };
  return { kind: "comment", issue: open.number, candidate, pinned };
}

export function prTitle(candidate: string): string {
  return `chore(simulation): bump Claude Code to ${candidate}`;
}

export function prBody(candidate: string, pinned: string, runUrl: string, paseoVersions: string[]): string {
  return `${trackedPrMarker(candidate)}
Bumps the simulation pin for \`${CLAUDE_CODE_PACKAGE}\` from \`${pinned}\` to \`${candidate}\`.

- Candidate: ${candidate}
- Pinned: ${pinned}
- Paseo versions: ${paseoVersions.join(", ")}
- Simulation run: ${runUrl}
- Release notes: ${releaseNotes(candidate)}

Pull requests created with \`GITHUB_TOKEN\` do not trigger \`check.yml\` automatically; re-run it or push with a token that starts workflows.`;
}

export function failureIssueTitle(): string {
  return "Claude Code simulation compatibility failure";
}

export function failureIssueBody(
  candidate: string,
  pinned: string,
  runUrl: string,
  owner: string | undefined,
): string {
  return `${failureMarker(candidate)}
${mention(owner)}Claude Code **${candidate}** failed the simulation compatibility check while the plugin pins **${pinned}**.

- Candidate: ${candidate}
- Pinned: ${pinned}
- Simulation run: ${runUrl}
- Release notes: ${releaseNotes(candidate)}

Investigate before bumping the pin; the failure may be a breaking change in Claude Code.`;
}

export function failureCommentBody(
  candidate: string,
  pinned: string,
  runUrl: string,
  owner: string | undefined,
): string {
  return `${failureMarker(candidate)}
${mention(owner)}Claude Code **${candidate}** also failed the simulation compatibility check while the plugin pins **${pinned}**.

- Simulation run: ${runUrl}
- Release notes: ${releaseNotes(candidate)}`;
}
