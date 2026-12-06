import assert from "node:assert/strict";
import test from "node:test";
import { anInstanceOf, sameAs } from "../tests/support/same";
import { InvalidGhPayload, appendMarker } from "./github-records";
import { InvalidVersion, isPrerelease } from "./paseo-release";
import {
  BASE_BRANCH,
  CLAUDE_CODE_PACKAGE,
  DAY_MS,
  DEFAULT_MIN_RELEASE_AGE_DAYS,
  DEFAULT_MIN_RELEASE_AGE_MS,
  InvalidPackument,
  NoPinnedClaudeCodeVersion,
  UPDATE_BRANCH,
  failureCommentBody,
  failureIssueBody,
  failureIssueTitle,
  failureIssues,
  failureTracker,
  parseOpenPrs,
  parsePackument,
  pinnedClaudeCode,
  planFailureAction,
  planPrAction,
  planSelection,
  prBody,
  prTitle,
  readFailureIssue,
  readTrackedPr,
  selectMatureCandidate,
  type FailureIssue,
  type Packument,
} from "./claude-code-update";

const PACKUMENT_URL = "https://registry.npmjs.org/@anthropic-ai%2Fclaude-code";
const NOW_MS = Date.parse("2026-12-07T09:00:00.000Z");

function samplePackument(): Packument {
  return {
    distTags: { latest: "2.1.337", stable: "2.1.332" },
    versions: {
      "2.1.306": {},
      "2.1.332": {},
      "2.1.335": {},
      "2.1.336": { deprecated: "retracted" },
      "2.1.337-beta.1": {},
      "2.1.337": {},
      "2.1.338": {},
    },
    time: {
      created: "2025-01-01T00:00:00.000Z",
      modified: "2026-12-06T00:00:00.000Z",
      "2.1.306": "2026-10-20T00:00:00.000Z",
      "2.1.332": "2026-11-25T00:00:00.000Z",
      "2.1.335": "2026-12-02T21:54:01.311Z",
      "2.1.336": "2026-12-03T00:00:00.000Z",
      "2.1.337-beta.1": "2026-12-01T00:00:00.000Z",
      "2.1.337": "2026-12-05T17:10:04.750Z",
      "2.1.338": "2026-12-01T00:00:00.000Z",
    },
  };
}

test("isPrerelease classifies stable, prerelease, and malformed versions", () => {
  assert.equal(isPrerelease("2.1.306"), false);
  assert.equal(isPrerelease("2.1.306+build.1"), false);
  assert.equal(isPrerelease("2.1.307-beta.1"), true);
  assert.throws(
    () => isPrerelease("latest"),
    sameAs(anInstanceOf(InvalidVersion, { name: "InvalidVersion", text: "latest" })),
  );
});

test("release maturity timing constants match the agreed 3-day window", () => {
  assert.equal(DAY_MS, 24 * 60 * 60_000);
  assert.equal(DEFAULT_MIN_RELEASE_AGE_DAYS, 3);
  assert.equal(DEFAULT_MIN_RELEASE_AGE_MS, 3 * 24 * 60 * 60_000);
});

test("pinnedClaudeCode reads and validates the exact simulation pin", () => {
  assert.equal(
    pinnedClaudeCode({ [CLAUDE_CODE_PACKAGE]: "2.1.306", "@getpaseo/cli-0-19-0": "npm:@getpaseo/cli@0.19.0" }),
    "2.1.306",
  );
  assert.throws(
    () => pinnedClaudeCode({ "@getpaseo/cli-0-19-0": "npm:@getpaseo/cli@0.19.0" }),
    sameAs(anInstanceOf(NoPinnedClaudeCodeVersion, { name: "NoPinnedClaudeCodeVersion" })),
  );
  assert.throws(
    () => pinnedClaudeCode({ [CLAUDE_CODE_PACKAGE]: "^2.1.306" }),
    sameAs(anInstanceOf(InvalidVersion, { name: "InvalidVersion", text: "^2.1.306" })),
  );
});

test("parsePackument validates required registry fields and fails closed on malformed payloads", () => {
  const parsed = parsePackument(
    {
      "dist-tags": { latest: "2.1.337", stable: "2.1.332" },
      versions: { "2.1.335": {}, "2.1.336": { deprecated: "broken" } },
      time: { "2.1.335": "2026-12-02T00:00:00.000Z" },
    },
    PACKUMENT_URL,
  );
  assert.deepEqual(parsed.distTags, { latest: "2.1.337", stable: "2.1.332" });
  assert.equal(parsed.versions["2.1.336"]?.deprecated, "broken");

  assert.throws(
    () => parsePackument(null, PACKUMENT_URL),
    sameAs(anInstanceOf(InvalidPackument, { name: "InvalidPackument", url: PACKUMENT_URL, field: "root" })),
  );
  assert.throws(
    () => parsePackument({ versions: {}, time: { "2.1.335": "2026-12-02T00:00:00.000Z" } }, PACKUMENT_URL),
    sameAs(anInstanceOf(InvalidPackument, { name: "InvalidPackument", url: PACKUMENT_URL, field: "versions" })),
  );
  assert.throws(
    () => parsePackument({ versions: { "2.1.335": {} } }, PACKUMENT_URL),
    sameAs(anInstanceOf(InvalidPackument, { name: "InvalidPackument", url: PACKUMENT_URL, field: "time" })),
  );
  assert.throws(
    () => parsePackument(
      { "dist-tags": { latest: 42 }, versions: { "2.1.335": {} }, time: { "2.1.335": "2026-12-02T00:00:00.000Z" } },
      PACKUMENT_URL,
    ),
    sameAs(anInstanceOf(InvalidPackument, { name: "InvalidPackument", url: PACKUMENT_URL, field: "dist-tags" })),
  );
});

test("only same-repository pull requests count as the tracked bump PR", () => {
  const body = prBody("2.1.335", "2.1.306", "https://example.test/runs/1", ["0.16.2", "0.19.0"]);
  assert.deepEqual(
    parseOpenPrs([
      { number: 69, body, isCrossRepository: true },
      { number: 70, body, isCrossRepository: false },
      { number: 71, body: "Manual PR without marker", isCrossRepository: false },
    ]),
    [
      { number: 70, version: "2.1.335" },
      { number: 71, version: null },
    ],
  );
  assert.throws(
    () => parseOpenPrs({ not: "an-array" }),
    sameAs(anInstanceOf(InvalidGhPayload, { name: "InvalidGhPayload", command: "pr list", field: "root" })),
  );
  assert.throws(
    () => parseOpenPrs([{ number: 70, body }]),
    sameAs(anInstanceOf(InvalidGhPayload, { name: "InvalidGhPayload", command: "pr list", field: "root" })),
  );
});

test("failure trackers are read from the markers in bot issue bodies only", () => {
  const body = failureIssueBody("2.1.335", "2.1.306", "https://example.test/runs/2", "maintainer");
  const recorded = appendMarker(body, "<!-- claude-code-update-failure version=2.1.337 -->");
  assert.deepEqual(
    failureIssues([
      { number: 72, body: recorded },
      { number: 73, body: "Hand-written issue under the label" },
    ]),
    [{ number: 72, body: recorded, versions: ["2.1.335", "2.1.337"] }],
  );
});

test("selectMatureCandidate chooses the newest mature stable version up to dist-tags.latest", () => {
  const packument = samplePackument();
  // 2.1.338 is above dist-tags.latest, 2.1.337 is < 3 days old, 2.1.337-beta.1 is prerelease,
  // 2.1.336 is deprecated, so 2.1.335 is selected.
  assert.equal(selectMatureCandidate(packument, "2.1.306", NOW_MS, DEFAULT_MIN_RELEASE_AGE_MS), "2.1.335");
  // With 0-day maturity window, dist-tags.latest (2.1.337) is selected immediately.
  assert.equal(selectMatureCandidate(packument, "2.1.306", NOW_MS, 0), "2.1.337");
  // Already pinned to the newest mature release.
  assert.equal(selectMatureCandidate(packument, "2.1.335", NOW_MS, DEFAULT_MIN_RELEASE_AGE_MS), null);
  // Already pinned to latest.
  assert.equal(selectMatureCandidate(packument, "2.1.337", NOW_MS, 0), null);
  // Exact boundary: age === minAgeMs is mature; 1 ms younger is not.
  const exactNow = Date.parse("2026-12-05T17:10:04.750Z") + DEFAULT_MIN_RELEASE_AGE_MS;
  assert.equal(selectMatureCandidate(packument, "2.1.335", exactNow, DEFAULT_MIN_RELEASE_AGE_MS), "2.1.337");
  assert.equal(selectMatureCandidate(packument, "2.1.335", exactNow - 1, DEFAULT_MIN_RELEASE_AGE_MS), null);
  // Malformed dist-tags.latest fails closed instead of silently skipping all candidates.
  assert.throws(
    () => selectMatureCandidate({ ...packument, distTags: { latest: "bad-tag" } }, "2.1.306", NOW_MS, 0),
    sameAs(anInstanceOf(InvalidVersion, { name: "InvalidVersion", text: "bad-tag" })),
  );
});

test("one tracker lookup decides whether a candidate is already reported, recorded on a tracker, or needs one", () => {
  const first: FailureIssue = { number: 72, body: "b72", versions: ["2.1.330"] };
  const second: FailureIssue = { number: 74, body: "b74", versions: ["2.1.335"] };
  assert.deepEqual(failureTracker([first, second], "2.1.335"), { kind: "reported", issue: 74 });
  assert.deepEqual(failureTracker([first, second], "2.1.337"), { kind: "record", issue: first });
  assert.deepEqual(failureTracker([], "2.1.337"), { kind: "open" });
});

test("planSelection skips redundant runs unless forced", () => {
  const packument = samplePackument();
  const base = {
    packument,
    pinned: "2.1.306",
    nowMs: NOW_MS,
    minAgeMs: DEFAULT_MIN_RELEASE_AGE_MS,
    openPr: null,
    issues: [] as FailureIssue[],
    force: false,
  };
  const reportedOnSecond = [
    { number: 72, body: "b72", versions: ["2.1.330"] },
    { number: 74, body: "b74", versions: ["2.1.335"] },
  ];

  assert.deepEqual(planSelection(base), { kind: "test", candidate: "2.1.335", pinned: "2.1.306" });
  assert.deepEqual(planSelection({ ...base, pinned: "2.1.335" }), { kind: "none", reason: "up-to-date" });
  assert.deepEqual(planSelection({ ...base, openPr: { number: 70, version: "2.1.335" } }), {
    kind: "none",
    reason: "pr-already-open",
    candidate: "2.1.335",
    pr: 70,
  });
  assert.deepEqual(planSelection({ ...base, openPr: { number: 70, version: "2.1.332" } }), {
    kind: "test",
    candidate: "2.1.335",
    pinned: "2.1.306",
  });
  assert.deepEqual(planSelection({ ...base, issues: reportedOnSecond }), {
    kind: "none",
    reason: "failure-already-reported",
    candidate: "2.1.335",
    issue: 74,
  });
  assert.deepEqual(planSelection({ ...base, force: true, issues: reportedOnSecond }), {
    kind: "test",
    candidate: "2.1.335",
    pinned: "2.1.306",
  });
  assert.deepEqual(planSelection({ ...base, force: true, openPr: { number: 70, version: "2.1.335" } }), {
    kind: "test",
    candidate: "2.1.335",
    pinned: "2.1.306",
  });
});

test("planPrAction refuses downgrade or already-pinned bumps before updating", () => {
  assert.deepEqual(planPrAction({ candidate: "2.1.335", pinned: "2.1.335", openPr: null }), {
    kind: "none",
    reason: "already-pinned",
    candidate: "2.1.335",
    pinned: "2.1.335",
  });
  assert.deepEqual(planPrAction({ candidate: "2.1.335", pinned: "2.1.337", openPr: { number: 70, version: "2.1.332" } }), {
    kind: "none",
    reason: "already-pinned",
    candidate: "2.1.335",
    pinned: "2.1.337",
  });
  assert.deepEqual(planPrAction({ candidate: "2.1.335", pinned: "2.1.306", openPr: null }), {
    kind: "create",
    candidate: "2.1.335",
    pinned: "2.1.306",
  });
  assert.deepEqual(planPrAction({ candidate: "2.1.335", pinned: "2.1.306", openPr: { number: 70, version: "2.1.332" } }), {
    kind: "update",
    pr: 70,
    candidate: "2.1.335",
    pinned: "2.1.306",
  });
});

test("planFailureAction opens one tracker, records new failures in its body, and never records one twice", () => {
  assert.deepEqual(planFailureAction({ candidate: "2.1.335", pinned: "2.1.306", issues: [] }), {
    kind: "open",
    candidate: "2.1.335",
    pinned: "2.1.306",
  });
  const tracker: FailureIssue = { number: 72, body: "tracker body\n", versions: ["2.1.335"] };
  assert.deepEqual(planFailureAction({ candidate: "2.1.337", pinned: "2.1.306", issues: [tracker] }), {
    kind: "record",
    issue: 72,
    candidate: "2.1.337",
    pinned: "2.1.306",
    body: "tracker body\n<!-- claude-code-update-failure version=2.1.337 -->\n",
  });
  assert.deepEqual(planFailureAction({ candidate: "2.1.335", pinned: "2.1.306", issues: [tracker] }), {
    kind: "none",
    issue: 72,
    candidate: "2.1.335",
  });
  const other: FailureIssue = { number: 70, body: "other", versions: ["2.1.330"] };
  assert.deepEqual(
    planFailureAction({ candidate: "2.1.335", pinned: "2.1.306", issues: [other, tracker] }),
    { kind: "none", issue: 72, candidate: "2.1.335" },
    "a failure recorded on any open tracker is not recorded again",
  );
});

test("PR and failure bodies carry their markers, key metadata and the approval step", () => {
  assert.equal(BASE_BRANCH, "main");
  assert.equal(UPDATE_BRANCH, "chore/claude-code-update");
  const runUrl = "https://github.com/babo-jeonguk/paseo-auto-compact-for-claude/actions/runs/99";
  assert.equal(prTitle("2.1.335"), "chore(simulation): bump Claude Code to 2.1.335");
  const body = prBody("2.1.335", "2.1.306", runUrl, ["0.16.2", "0.19.0"]);
  assert.deepEqual(readTrackedPr({ number: 70, body }), { number: 70, version: "2.1.335" });
  assert.match(body, /releases\/tag\/v2\.1\.335/);
  assert.match(body, /0\.16\.2, 0\.19\.0/);
  assert.ok(body.includes(runUrl));
  assert.match(body, /Approve workflows to run/);
  assert.doesNotMatch(body, /re-run/i);
  assert.deepEqual(readTrackedPr({ number: 71, body: "Plain PR" }), { number: 71, version: null });

  assert.match(failureIssueTitle(), /Claude Code/);
  const issue = failureIssueBody("2.1.335", "2.1.306", runUrl, "maintainer");
  assert.match(issue, /@maintainer/);
  assert.ok(issue.includes(runUrl));
  assert.deepEqual(readFailureIssue({ number: 72, body: issue }), { number: 72, body: issue, versions: ["2.1.335"] });
  assert.equal(readFailureIssue({ number: 73, body: "Manual issue" }), null);

  const comment = failureCommentBody("2.1.337", "2.1.306", runUrl, undefined);
  assert.doesNotMatch(comment, /@/);
  assert.doesNotMatch(comment, /<!--/, "a comment carries no marker");
  assert.ok(comment.includes(runUrl));
  assert.match(failureCommentBody("2.1.337", "2.1.306", runUrl, "maintainer"), /@maintainer/);
});
