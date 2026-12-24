// What already happened to a conversation's activity (server/compaction/activity-history.ts):
// the answers for Compact now and automatic work, and the job fields that keep
// Compact now's answer once the operation is gone.
import assert from "node:assert/strict";
import { test } from "node:test";
import { automaticHistory, compactNowHistory, retireOperations, syncJobs } from "./activity-history";
import type { Job, State, StoredOperation } from "../state/model";
import { storedOperation } from "../../tests/support/builders";

const agent = { agentId: "a", revision: "r1", sessionId: "s1", activityKey: "g1" };
const operation = (id: string, partial: Partial<StoredOperation> = {}) => storedOperation({ id, revision: "r1",
  target: { sessionId: "s1", activityKey: "g1" }, state: "succeeded", createdAt: 50,
  result: { code: "completed", message: `result of ${id}` }, evidence: { dispatchStartedAt: 60 }, ...partial });
const job = (partial: Partial<Job> = {}): Job => ({ agentId: "a", revision: "r1", endedAt: 10, status: "completed",
  detail: "job detail", sessionId: "s1", activityKey: "g1", ...partial });
const stateWith = (operations: StoredOperation[], jobs: Job[] = []): State => ({ version: 1, disabled: [], jobs, operations });
const unsent = { state: "failed", evidence: undefined, result: null } as const;

test("Compact now is answered with the first operation of the activity that may have sent, automatic work with the first of any", () => {
  const state = stateWith([
    operation("other-agent", { agentId: "b" }),
    operation("other-session", { target: { sessionId: "s2", activityKey: "g1" } }),
    operation("other-activity", { target: { sessionId: "s1", activityKey: "g2" } }),
    operation("unsent", unsent),
    operation("sent", { owner: "worker", sendBy: 5 }),
    operation("sent-later"),
  ], [job({ attemptedAt: 1 })]);
  const answer = compactNowHistory(state, agent);
  assert.equal(answer?.operationId, "sent");
  assert.equal(answer.status, "completed");
  assert.equal(answer.code, "existing");
  assert.equal(answer.detail, state.operations[4].result?.message);
  assert.deepEqual(Object.keys(answer.operation ?? {}).sort(),
    ["agentId", "createdAt", "id", "kind", "result", "revision", "state", "target", "updatedAt"]);
  assert.equal(automaticHistory(state, agent), "unsent");
  const other = { ...agent, activityKey: "g3" };
  assert.equal(compactNowHistory(state, other), null);
  assert.equal(automaticHistory(state, other), undefined);
});

test("only an expired request, or a failure without the dispatch marker, lets Compact now try the activity again", () => {
  const cases: [string, Partial<StoredOperation>, boolean][] = [
    ["expired", { state: "expired", evidence: undefined }, true],
    ["failed unmarked", unsent, true],
    ["failed, marked at time zero", { state: "failed", evidence: { dispatchStartedAt: 0 } }, false],
    ["unknown", { state: "unknown", evidence: undefined }, false],
    ["pending unmarked", { state: "requested", evidence: undefined }, false],
    ["legacy failure", { ...unsent, kind: "legacy" }, false],
  ];
  for (const [name, partial, again] of cases) {
    const state = stateWith([operation("one", partial)]);
    const answer = compactNowHistory(state, agent);
    assert.equal(answer && answer.operationId, again ? null : "one", name);
    assert.equal(automaticHistory(state, agent), "one", `${name}: automatic work never repeats an activity`);
  }
});

test("an activity is told by its key when both sides have one, else by the host revision, and never across sessions", () => {
  const target = (sessionId: string | null, activityKey: string | null) => ({ target: { sessionId, activityKey } });
  const cases: [string, Partial<StoredOperation>, Partial<typeof agent> | { activityKey: null }, boolean][] = [
    ["same key, later revision", {}, { revision: "r2" }, true],
    ["other key, same revision", target("s1", "g0"), {}, false],
    ["record without a key, same revision", target("s1", null), {}, true],
    ["record without a key, later revision", target("s1", null), { revision: "r2" }, false],
    ["conversation without a key, same revision", {}, { activityKey: null }, true],
    ["record with an empty key, same revision", target("s1", ""), {}, true],
    ["record without a session", target(null, "g1"), {}, true],
    ["other session, same key and revision", {}, { sessionId: "s2" }, false],
  ];
  for (const [name, record, seen, same] of cases) {
    const observed = { ...agent, ...seen };
    const kept = operation("one", record);
    assert.equal(automaticHistory(stateWith([kept]), observed), same ? "one" : undefined, name);
    // The job that outlives the operation is matched by the same rule.
    const outlived = job({ attemptedAt: 50, revision: kept.revision,
      sessionId: kept.target.sessionId ?? undefined, activityKey: kept.target.activityKey ?? undefined });
    const answer = compactNowHistory(stateWith([], [outlived]), observed);
    assert.equal(answer && answer.code, same ? "existing" : null, `${name}, after expiry`);
  }
});

test("a job answers only for an attempt whose operation is gone", () => {
  const attempted = job({ attemptedAt: 0, status: "unknown" });
  assert.deepEqual(compactNowHistory(stateWith([], [attempted]), agent),
    { status: "unknown", detail: attempted.detail, operationId: null, operation: null, code: "existing" });
  assert.equal(compactNowHistory(stateWith([], [{ ...attempted, operationId: "gone" }]), agent)?.operationId, "gone");
  assert.equal(compactNowHistory(stateWith([], [job()]), agent), null, "nothing was attempted");
  assert.equal(compactNowHistory(stateWith([], [{ ...attempted, agentId: "b" }]), agent), null, "another conversation's");
  // The linked operation is still there and proves that nothing was sent.
  const linked = stateWith([operation("one", unsent)], [{ ...attempted, operationId: "one" }]);
  assert.equal(compactNowHistory(linked, agent), null);
});

test("a write gives each linked job its operation's status and whether it may have sent, and leaves the others", () => {
  const jobs = [job({ operationId: "sent" }), job({ operationId: "sent", attemptedAt: 0 }),
    job({ operationId: "unsent", attemptedAt: 7 }), job({ operationId: "gone", attemptedAt: 7 }), job({ attemptedAt: 7 })];
  const state = stateWith([operation("sent", { state: "unknown" }), operation("unsent", unsent)], structuredClone(jobs));
  assert.equal(syncJobs(state), state);
  assert.deepEqual(state.jobs.map(entry => [entry.status, entry.attemptedAt]),
    [["unknown", 50], ["unknown", 0], ["failed", undefined], ["completed", 7], ["completed", 7]]);
  assert.equal(state.jobs[0].detail, state.operations[0].result?.message);
  assert.deepEqual(state.jobs.slice(3), jobs.slice(3));
});

test("retiring operations keeps in each linked job what still identifies the activity, and touches nothing else", () => {
  // The third one's job has since been replaced by a later reservation.
  const retired = [operation("one"), operation("two", { agentId: "b", target: { sessionId: null, activityKey: null } }),
    operation("three", { agentId: "d" })];
  const skip = { id: "skip", dueAt: 90, sessionId: "s1" };
  const jobs = [job({ operationId: "one", sessionId: undefined, activityKey: undefined, attemptedAt: 50, skip }),
    job({ operationId: "one", sessionId: "s0", activityKey: "g0" }),
    job({ agentId: "b", operationId: "two", sessionId: undefined, activityKey: undefined }),
    job({ agentId: "c", operationId: "kept" }), job({ agentId: "d", status: "scheduled", activityKey: "g2" })];
  const state = stateWith([...retired, operation("kept", { agentId: "c" })], structuredClone(jobs));
  retireOperations(state, retired);
  assert.deepEqual(state.operations.map(entry => entry.id), ["kept"]);
  assert.deepEqual(state.jobs.map(entry => [entry.operationId, entry.sessionId, entry.activityKey, entry.attemptedAt]), [
    [undefined, "s1", "g1", 50], [undefined, "s0", "g0", undefined], [undefined, undefined, undefined, undefined],
    ["kept", "s1", "g1", undefined], [undefined, "s1", "g2", undefined]]);
  assert.deepEqual(state.jobs.map(entry => [entry.status, entry.revision, entry.endedAt, entry.skip]),
    jobs.map(entry => [entry.status, entry.revision, entry.endedAt, entry.skip]));
  assert.deepEqual(state.jobs.slice(3), jobs.slice(3));
});

test("Compact now gets the same decision before and after the activity's operation expires", () => {
  const cases: [string, Partial<StoredOperation>, boolean][] = [
    ["sent", {}, true], ["legacy", { ...unsent, kind: "legacy" }, true], ["failed before dispatch", unsent, false]];
  for (const [name, partial, answered] of cases) {
    const one = operation("one", partial);
    const state = syncJobs(stateWith([one], [job({ operationId: "one", sessionId: undefined, activityKey: undefined })]));
    const before = compactNowHistory(state, agent);
    retireOperations(state, [one]);
    const after = compactNowHistory(syncJobs(state), agent);
    assert.deepEqual([before !== null, after !== null], [answered, answered], name);
    if (!before || !after) continue;
    assert.equal(after.status, before.status, name);
    assert.equal(after.detail, state.jobs[0].detail, name);
    assert.notEqual(after.detail, before.detail, `${name}: the outcome's text goes with its record`);
    assert.equal(automaticHistory(state, agent), undefined, `${name}: automatic work reads operations only`);
    assert.deepEqual([before.operationId, after.operationId, after.operation], ["one", null, null], name);
    assert.equal(compactNowHistory(state, { ...agent, activityKey: "g2" }), null, `${name}: new activity is free`);
  }
});
