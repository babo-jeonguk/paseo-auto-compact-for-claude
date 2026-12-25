import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_SETTINGS } from "../../shared/settings";
import type { Job, Observation } from "../state/model";
import { dueAt } from "../compaction/policy";
import { afterActivity, afterInspection, createReservationSkips } from "./reservation-skips";

const ENDED_AT = 1_000;
const DUE_AT = dueAt(ENDED_AT, DEFAULT_SETTINGS);
const REVISION = "2026-01-01T00:00:00.000Z";
const agent: Observation = {
  agentId: "a", title: null, workspace: "w", provider: "claude", revision: REVISION, tokens: 1,
  eligible: true, idle: true, sessionId: "session", activityKey: "launch:generation:1",
};
// A blocked reservation, so every test also sees what happens to its reason.
const pending: Job = { agentId: "a", revision: REVISION, endedAt: ENDED_AT, activityKey: "launch:generation:1", sessionId: "session",
  status: "blocked", detail: "before", blockedReason: "claude_working", operationId: "earlier" };
const window = { id: "window", dueAt: DUE_AT, sessionId: "session" };
const skipped: Job = { ...pending, status: "skipped", skipCause: "user", skip: window };

const at = (time: number) => createReservationSkips(() => time, () => "issued");
const skipIt = { kind: "skip", revision: REVISION } as const;
const undoIt = { kind: "undo", revision: REVISION, skipId: "window" } as const;
// The details each change stores: the row shows them.
const SKIPPED = "This reservation skipped; session policy unchanged";
const UNDONE = "Skip undone; original reservation time preserved";
const CHANGED = "Activity or session state changed";
const without = (job: Job, ...names: (keyof Job)[]) =>
  Object.fromEntries(Object.entries(job).filter(([name]) => !names.some(gone => gone === name)));

test("skip keeps every other field and opens an undo window until the reservation's own due time", () => {
  const before = structuredClone(pending);
  const result = at(DUE_AT - 1).command(pending, skipIt, { ...agent, sessionId: "other", activityKey: "launch:generation:2" }, DEFAULT_SETTINGS);
  assert.ok(result.changed);
  // The window names the session that was read, not the one the job recorded.
  assert.deepEqual(result.job, { ...pending, status: "skipped", detail: SKIPPED, skipCause: "user",
    skip: { id: "issued", dueAt: DUE_AT, sessionId: "other" } });
  assert.deepEqual(pending, before, "the record given is left as it was");
});

test("skip without the evidence for an undo is still the user's skip, drops an older window and issues no ID", () => {
  const noId = (time: number) => createReservationSkips(() => time, () => assert.fail("an ID was issued"));
  const cases: [string, number, Job, Observation | null, typeof DEFAULT_SETTINGS | null][] = [
    ["due now", DUE_AT, pending, agent, DEFAULT_SETTINGS],
    ["unreadable conversation", 0, pending, null, DEFAULT_SETTINGS],
    ["unreadable settings", 0, pending, agent, null],
    ["not eligible", 0, pending, { ...agent, eligible: false }, DEFAULT_SETTINGS],
    ["working", 0, pending, { ...agent, idle: false }, DEFAULT_SETTINGS],
    ["no session", 0, pending, { ...agent, sessionId: null }, DEFAULT_SETTINGS],
    ["attempted at time zero", 0, { ...pending, attemptedAt: 0 }, agent, DEFAULT_SETTINGS],
  ];
  for (const [what, time, job, read, settings] of cases) {
    const result = noId(time).command({ ...job, skip: window }, skipIt, read, settings);
    assert.ok(result.changed, what);
    assert.deepEqual(result.job, { ...job, status: "skipped", detail: SKIPPED, skipCause: "user" }, what);
  }
});

test("skip refuses a reservation that is gone, over, running or read at another revision", () => {
  const refused = { changed: false, refusal: "reservation_changed" };
  assert.deepEqual(at(0).command(undefined, skipIt, agent, DEFAULT_SETTINGS), refused);
  for (const status of ["running", "expired", "skipped", "completed", "failed", "unknown"] as const)
    assert.deepEqual(at(0).command({ ...pending, status }, skipIt, agent, DEFAULT_SETTINGS), refused, status);
  for (const revision of ["another", null])
    assert.deepEqual(at(0).command(pending, skipIt, { ...agent, revision }, DEFAULT_SETTINGS), refused, String(revision));
});

test("undo restores the schedule and removes the skip, whatever cause was stored", () => {
  for (const skipCause of ["user", "changed", "from-a-newer-release", undefined]) {
    const result = at(DUE_AT - 1).command({ ...skipped, skipCause }, undoIt, agent, DEFAULT_SETTINGS);
    assert.ok(result.changed);
    assert.deepEqual(result.job, { ...pending, status: "scheduled", detail: UNDONE }, String(skipCause));
  }
});

test("undo tells a reservation that changed from a window that ended, the change first", () => {
  const refusal = (job: Job | undefined, read: Observation | null, time = 0, settings: typeof DEFAULT_SETTINGS | null = DEFAULT_SETTINGS,
    request: { kind: "undo"; revision: string; skipId: string } = undoIt) => {
    const result = at(time).command(job, request, read, settings);
    return result.changed ? null : result.refusal;
  };
  // Each of these is past its window too.
  assert.equal(refusal(undefined, agent, DUE_AT), "reservation_changed");
  assert.equal(refusal(skipped, agent, DUE_AT, DEFAULT_SETTINGS, { ...undoIt, revision: "another" }), "reservation_changed");
  assert.equal(refusal(skipped, agent, DUE_AT, DEFAULT_SETTINGS, { ...undoIt, skipId: "older" }), "reservation_changed");
  assert.equal(refusal({ ...skipped, skip: undefined }, agent, DUE_AT), "reservation_changed");
  assert.equal(refusal(skipped, { ...agent, revision: "another" }, DUE_AT), "reservation_changed");
  const ended: [string, string | null][] = [
    ["due now", refusal(skipped, agent, DUE_AT)],
    ["unreadable conversation", refusal(skipped, null)],
    ["unreadable settings", refusal(skipped, agent, 0, null)],
    ["another delay", refusal(skipped, agent, 0, { ...DEFAULT_SETTINGS, idleMinutes: DEFAULT_SETTINGS.idleMinutes + 1 })],
    ["another session", refusal(skipped, { ...agent, sessionId: "other" })],
    ["another activity", refusal(skipped, { ...agent, activityKey: "launch:generation:2" })],
    // A record without an activity is not one read as having none.
    ["no activity recorded", refusal({ ...skipped, activityKey: undefined }, { ...agent, activityKey: null })],
    ["working", refusal(skipped, { ...agent, idle: false })],
    ["not eligible", refusal(skipped, { ...agent, eligible: false })],
    ["attempted at time zero", refusal({ ...skipped, attemptedAt: 0 }, agent)],
    ["no longer skipped", refusal({ ...skipped, status: "blocked" }, agent)],
  ];
  for (const [what, given] of ended) assert.equal(given, "undo_expired", what);
});

test("a row names the cause only while it shows as skipped, and offers the undo whatever it shows", () => {
  const row = (job: Job | undefined, shown: "skipped" | "blocked" = "skipped", active = false, time = 0) =>
    at(time).row(job, agent, DEFAULT_SETTINGS, shown, active);
  const offer = { id: "window", dueAt: DUE_AT };
  assert.deepEqual(row(skipped), { undoSkip: offer, skipCause: "user" });
  assert.deepEqual(row(skipped, "blocked"), { undoSkip: offer });
  assert.deepEqual(row(skipped, "skipped", true), { undoSkip: null, skipCause: "user" });
  assert.deepEqual(row(skipped, "skipped", false, DUE_AT), { undoSkip: null, skipCause: "user" });
  assert.deepEqual(row({ ...skipped, skip: undefined, skipCause: "changed" }), { undoSkip: null, skipCause: "changed" });
  // Only a window tells whose skip a record without a known cause is.
  for (const skipCause of [undefined, "from-a-newer-release"]) {
    assert.deepEqual(row({ ...skipped, skipCause }), { undoSkip: offer, skipCause: "user" });
    assert.deepEqual(row({ ...skipped, skipCause, skip: undefined }), { undoSkip: null });
  }
  assert.deepEqual(row(undefined), { undoSkip: null });
});

test("activity ends a pending reservation and an open or expired window, and leaves every other record alone", () => {
  for (const job of [pending, skipped]) {
    const next = afterActivity(job);
    assert.ok(next);
    assert.deepEqual(next, { ...pending, status: "skipped", detail: CHANGED, skipCause: "changed" });
  }
  assert.equal(afterActivity(undefined), null);
  assert.equal(afterActivity({ ...skipped, skip: undefined }), null, "a user's skip without a window stays the user's");
  for (const status of ["running", "expired", "completed", "failed", "unknown"] as const)
    assert.equal(afterActivity({ ...pending, status }), null, status);
});

test("an inspection's outcome sets the cause and the block reason that belong to it, and keeps a window", () => {
  const held: Job = { ...pending, skipCause: "user", skip: window };
  const kept = without(held, "status", "detail", "blockedReason", "skipCause");
  assert.deepEqual(afterInspection(held, { kind: "skipped", detail: "gone" }), { ...kept, status: "skipped", detail: "gone", skipCause: "changed" });
  assert.deepEqual(afterInspection(held, { kind: "expired", detail: "late" }), { ...kept, status: "expired", detail: "late" });
  assert.deepEqual(afterInspection(held, { kind: "blocked", detail: "resume", reason: "resume_required" }),
    { ...kept, status: "blocked", detail: "resume", blockedReason: "resume_required" });
});
