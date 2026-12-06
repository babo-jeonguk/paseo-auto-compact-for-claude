/**
 * Pure decision logic for weekly `@anthropic-ai/claude-code` simulation checks:
 * selects a mature release, parses GitHub PR/issue markers, and plans bump PRs
 * or failure reports. I/O lives in `run-claude-code-update.ts`.
 */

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

export function pinnedClaudeCode(_dependencies: Record<string, string>): string {
  throw new TypeError("not implemented");
}

export function parsePackument(_raw: unknown, _url: string): Packument {
  throw new TypeError("not implemented");
}

export function parseOpenPrs(_raw: unknown): TrackedPr[] {
  throw new TypeError("not implemented");
}

export function parseFailureIssues(_raw: unknown): FailureIssue[] {
  throw new TypeError("not implemented");
}

export function selectMatureCandidate(
  _packument: Packument,
  _pinned: string,
  _nowMs: number,
  _minAgeMs: number,
): string | null {
  throw new TypeError("not implemented");
}

export function readTrackedPr(_pr: { number: number; body: string }): TrackedPr {
  throw new TypeError("not implemented");
}

export function readFailureIssue(_issue: { number: number; state: "OPEN" | "CLOSED"; texts: string[] }): FailureIssue | null {
  throw new TypeError("not implemented");
}

export function planSelection(_input: {
  packument: Packument;
  pinned: string;
  nowMs: number;
  minAgeMs: number;
  openPr: TrackedPr | null;
  issues: FailureIssue[];
  force: boolean;
}): SelectionDecision {
  throw new TypeError("not implemented");
}

export function planPrAction(_input: {
  candidate: string;
  pinned: string;
  openPr: TrackedPr | null;
}): PrAction {
  throw new TypeError("not implemented");
}

export function planFailureAction(_input: {
  candidate: string;
  pinned: string;
  issues: FailureIssue[];
}): FailureAction {
  throw new TypeError("not implemented");
}

export function prTitle(_candidate: string): string {
  throw new TypeError("not implemented");
}

export function prBody(_candidate: string, _pinned: string, _runUrl: string, _paseoVersions: string[]): string {
  throw new TypeError("not implemented");
}

export function failureIssueTitle(): string {
  throw new TypeError("not implemented");
}

export function failureIssueBody(
  _candidate: string,
  _pinned: string,
  _runUrl: string,
  _owner: string | undefined,
): string {
  throw new TypeError("not implemented");
}

export function failureCommentBody(
  _candidate: string,
  _pinned: string,
  _runUrl: string,
  _owner: string | undefined,
): string {
  throw new TypeError("not implemented");
}
