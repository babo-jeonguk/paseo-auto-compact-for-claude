import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_SETTINGS, type Settings } from "../../shared/settings";
import { RowSchema, type Blocked, type Row } from "../../shared/rpc";
import { storedOperation } from "../../tests/support/builders";
import type { Job, Observation, State, StoredOperation } from "../state/model";
import { dueAt } from "../compaction/policy";
import { createReservationSkips } from "./reservation-skips";
import { closedHistory, statusRow } from "./status-row";

const ENDED_AT = 1_000;
const DUE_AT = dueAt(ENDED_AT, DEFAULT_SETTINGS);
const REVISION = "2026-01-01T00:00:00.000Z";
const agent: Observation = {
  agentId: "a", title: null, workspace: "w", provider: "claude", revision: REVISION, tokens: 1,
  eligible: true, idle: true, sessionId: "session", activityKey: "launch:generation:1",
};
const scheduled: Job = { agentId: "a", revision: REVISION, endedAt: ENDED_AT, activityKey: "launch:generation:1",
  sessionId: "session", status: "scheduled", detail: "waiting" };
const window = { id: "window", dueAt: DUE_AT, sessionId: "session" };
const operation = (partial: Partial<StoredOperation>) => storedOperation({ kind: "automatic", state: "succeeded", ...partial });
const fault = { observer: { kind: "fault" as const, error: new Error("EACCES: /private/ledger.json") } };

// One row, with every question it asked of the gateway and of the skip clock.
function rowOf(parts: { agent?: Partial<Observation>; job?: Job; operations?: StoredOperation[]; disabled?: string[];
  config?: Settings | null; blocked?: Blocked | null; now?: number } = {}) {
  const asked: string[] = [];
  const seen = { ...agent, ...parts.agent };
  const state: State = { version: 1, disabled: parts.disabled ?? [], jobs: parts.job ? [parts.job] : [],
    operations: parts.operations ?? [] };
  // The observer's reading can hold an error, which no copy equals: it is compared by identity.
  const { observer, ...rest } = seen;
  const before = structuredClone({ state, rest }), keys = Object.keys(seen);
  const skips = createReservationSkips(() => { asked.push("clock"); return parts.now ?? 0; },
    () => assert.fail("a row issues no ID"));
  const row = statusRow(seen, state, parts.config === undefined ? DEFAULT_SETTINGS : parts.config,
    { readiness: (_agent, due) => { asked.push(`readiness ${due}`); return parts.blocked ?? null; } }, skips);
  const { observer: left, ...unchanged } = seen;
  assert.deepEqual({ state, rest: unchanged }, before, "what it was given is left as it was");
  assert.deepEqual(Object.keys(seen), keys);
  assert.equal(left, observer);
  return { row, asked };
}
const shown = ({ row }: { row: Row }) => [row.status, row.blockedReason];

test("a row carries what the screen shows and nothing the server keeps for itself", () => {
  const { row } = rowOf({ job: { ...scheduled, operationId: "earlier" }, agent: { observer: { kind: "none" } } });
  assert.equal("observer" in row, false);
  assert.equal("blockedReason" in row, false);
  assert.equal("skipCause" in row, false);
  assert.deepEqual([row.enabled, row.target, row.dueAt, row.undoSkip, row.operationId, row.activeOperation, row.latestOperation],
    [true, { sessionId: "session", activityKey: "launch:generation:1" }, DUE_AT, null, "earlier", null, null]);
  assert.equal(RowSchema.safeParse(row).success, true);
  const running = rowOf({ operations: [operation({ id: "run", state: "observing", owner: "worker", inputFingerprint: "f",
    evidence: { dispatchStartedAt: 1 } })] }).row;
  assert.deepEqual(Object.keys(running.activeOperation ?? {}).sort(),
    ["agentId", "createdAt", "id", "kind", "result", "revision", "state", "target", "updatedAt"]);
});

test("a stored reservation is shown for its own revision, once it ended, or while it runs", () => {
  const elsewhere = { revision: "2026-01-02T00:00:00.000Z" };
  assert.deepEqual(shown(rowOf()), ["blocked", "waiting_for_turn"], "no reservation");
  assert.deepEqual(shown(rowOf({ job: scheduled })), ["scheduled", undefined]);
  const other = rowOf({ job: scheduled, agent: elsewhere });
  assert.deepEqual([...shown(other), other.row.dueAt], ["blocked", "waiting_for_turn", null], "a reservation of earlier activity");
  for (const status of ["expired", "skipped", "completed", "failed", "unknown", "running"] as const) {
    const { row, asked } = rowOf({ job: { ...scheduled, status }, agent: elsewhere });
    assert.deepEqual([row.status, row.dueAt], [status, null], status);
    assert.deepEqual(asked, [], `${status}: readiness decides nothing`);
  }
  assert.deepEqual(shown(rowOf({ job: { ...scheduled, status: "blocked", blockedReason: "claude_working" } })), ["blocked", "claude_working"]);
  assert.deepEqual(shown(rowOf({ job: { ...scheduled, status: "blocked", blockedReason: "a newer release's code" } })), ["blocked", undefined]);
});

test("what stops a reservation is named in one order, and readiness is asked last", () => {
  // Each step removes the first obstacle left; the next one is then shown.
  const obstacles = { tokens: null, idle: false, resumeRequired: true };
  const off = { ...DEFAULT_SETTINGS, disabledProviders: ["claude"] };
  const blocked: Blocked = { reason: "observer_missing", detail: "missing" };
  const steps: [string, Parameters<typeof rowOf>[0], (string | undefined)[]][] = [
    // A working conversation is busy whatever else stops it.
    ["settings, while working", { config: null, agent: { ...obstacles, ...fault } }, ["busy", undefined]],
    ["settings", { config: null, agent: { ...obstacles, ...fault, idle: true } }, ["blocked", "settings_unreadable"]],
    ["observer fault", { config: off, agent: { ...obstacles, ...fault, idle: true } }, ["blocked", "observer_fault"]],
    ["setup failure", { config: off, agent: { ...obstacles, idle: true, observer: { kind: "setup" } } }, ["blocked", "observer_fault"]],
    ["unknown usage", { config: off, agent: { ...obstacles, idle: true } }, ["blocked", "context_usage_unknown"]],
    ["provider off", { config: off, agent: { resumeRequired: true } }, ["disabled", undefined]],
    ["automation off", { config: { ...DEFAULT_SETTINGS, enabled: false }, agent: { resumeRequired: true } }, ["disabled", undefined]],
    ["conversation off", { disabled: ["a"], agent: { resumeRequired: true } }, ["disabled", undefined]],
    ["off, while working", { config: off, agent: { idle: false } }, ["busy", undefined]],
    ["working", { agent: { idle: false, resumeRequired: true } }, ["busy", undefined]],
    ["resume", { agent: { resumeRequired: true } }, ["blocked", "resume_required"]],
  ];
  for (const [name, parts, expected] of steps) {
    const result = rowOf({ job: scheduled, blocked, ...parts });
    assert.deepEqual(shown(result), expected, name);
    assert.deepEqual(result.asked, [], `${name}: readiness is not asked`);
  }
  const refused = rowOf({ job: scheduled, blocked });
  assert.deepEqual(shown(refused), ["blocked", "observer_missing"]);
  assert.deepEqual(refused.asked, [`readiness ${DUE_AT}`]);
  assert.deepEqual(rowOf({ blocked }).asked, ["readiness undefined"], "without a reservation there is no due time");
  const without = statusRow(agent, { version: 1, disabled: [], jobs: [scheduled], operations: [] }, DEFAULT_SETTINGS, {},
    createReservationSkips(() => 0, () => "issued"));
  assert.equal(without.status, "scheduled", "a gateway without readiness stops nothing");
});

test("an observer fault replaces an ended reservation unless what it sent is still in question", () => {
  for (const status of ["expired", "skipped", "completed"] as const)
    assert.deepEqual(shown(rowOf({ job: { ...scheduled, status }, agent: fault })), ["blocked", "observer_fault"], status);
  for (const status of ["failed", "unknown"] as const)
    assert.deepEqual(shown(rowOf({ job: { ...scheduled, status }, agent: fault })), [status, undefined], status);
});

test("a compaction under way is shown over everything, and the newest operation beside it", () => {
  const operations = [operation({ id: "other", agentId: "b", state: "observing" }), operation({ id: "run", state: "dispatching" }),
    operation({ id: "latest", state: "failed" })];
  const { row, asked } = rowOf({ job: { ...scheduled, status: "completed", operationId: "earlier" }, operations,
    agent: { ...fault, idle: false } });
  assert.deepEqual([row.status, row.activeOperation?.id, row.latestOperation?.id, row.operationId, row.dueAt],
    ["running", "run", "latest", "run", null]);
  assert.deepEqual(asked, []);
});

test("an undo is offered until the reservation's own due time, and its clock is asked only for one that may be offered", () => {
  const skipped: Job = { ...scheduled, status: "skipped", skipCause: "user", skip: window };
  const offered = rowOf({ job: skipped, now: DUE_AT - 1 });
  assert.deepEqual([offered.row.undoSkip, offered.row.skipCause, offered.row.dueAt], [{ id: "window", dueAt: DUE_AT }, "user", null]);
  assert.deepEqual(offered.asked, ["clock"]);
  assert.equal(rowOf({ job: skipped, now: DUE_AT }).row.undoSkip, null);
  assert.deepEqual(rowOf({ job: scheduled }).asked, [`readiness ${DUE_AT}`], "a reservation that was not skipped");
  const running = rowOf({ job: skipped, operations: [operation({ state: "observing" })] });
  assert.deepEqual([running.row.undoSkip, running.asked], [null, []], "while a compaction runs");
});

test("closed history skips a newer pending attempt and never reports another conversation's result", () => {
  const state: State = { version: 1, disabled: [], jobs: [], operations: [
    operation({ id: "finished", state: "failed", result: { code: "failed_after_dispatch", message: "internal" } }),
    operation({ id: "pending", state: "observing" }),
    operation({ id: "other", agentId: "b" }),
  ] };
  assert.deepEqual(closedHistory("a", state), { last: { state: "failed", code: "failed_after_dispatch" } });
});
