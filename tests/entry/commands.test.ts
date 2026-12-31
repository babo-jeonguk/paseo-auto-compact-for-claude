import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { cleanupScope } from "../support/scope";
import { EARLIER_BLOCKED_REASONS, EarlierCommandResultSchema, EarlierCompactResultSchema,
  EarlierSessionResultSchema } from "../support/earlier-rpc";
import { emptyQueue, hostAgent, paseoHome, paseoHost, pluginHost, startEntry } from "../support/plugin-host";
import { testClock } from "../support/test-clock";
import { testReporter } from "../support/report";
import { DEFAULT_SETTINGS } from "../../shared/settings";
import { BLOCKED_REASONS, compactRpc, skipRpc, toggleRpc, undoSkipRpc, type CompactTarget } from "../../shared/rpc";
import type { Job, StoredOperation } from "../../server/state/model";
import { manualIntent } from "../../server/state/operation-identity";

// The plugin's wall clock in these tests, and the revision, session and
// target the host fake's conversation "a" reads at (it has no observer, so no
// activity key).
const NOW = 10_000_000;
const REVISION = new Date(1000).toISOString();
const TARGET: CompactTarget = { sessionId: "native-a", activityKey: null };

// The plugin on its own Paseo home, with conversation "a" on the host, the
// default settings and the given stored reservations and operations. Each
// command runs as the host runs it. Its result is parsed with the contract
// this release's controls parse it with, and also with the one a control
// mounted before this release (1.3.1) still parses it with: a command's result
// as its command result, and the row it carries as that control reads a row.
async function plugin(t: TestContext, prefix: string,
  { jobs = [], operations = [] }: { jobs?: Job[]; operations?: StoredOperation[] } = {}) {
  const scope = cleanupScope(t);
  const home = await paseoHome(scope, prefix);
  const data = join(home, "plugin-data", "auto-compact-for-claude");
  await mkdir(data, { recursive: true });
  await writeFile(join(data, "state.json"), JSON.stringify({ version: 1, disabled: [], jobs, operations }));
  const logged = testReporter(scope);
  const host = pluginHost(DEFAULT_SETTINGS);
  startEntry(scope, host.server, { clock: testClock(NOW), log: logged.log });
  const paseo = paseoHost({ config: { get: async () => ({ config: { providers: {} } }) },
    agents: { ref: () => ({ refresh: async () => hostAgent(home), queue: emptyQueue }) } });
  const command = <T extends { changed: boolean; row: unknown }>(result: T) => {
    assert.deepEqual(EarlierCommandResultSchema.parse(result), { changed: result.changed }, "an earlier control reads it");
    EarlierSessionResultSchema.parse({ row: result.row });
    return result;
  };
  return {
    toggle: async (enabled: boolean) => command(await host.handler(toggleRpc)({ agentId: "a", enabled }, { paseo })),
    skip: async (revision: string) => command(await host.handler(skipRpc)({ agentId: "a", revision }, { paseo })),
    undo: async (revision: string, skipId: string) =>
      command(await host.handler(undoSkipRpc)({ agentId: "a", revision, skipId }, { paseo })),
    compact: async (revision: string, operationId: string) => {
      const reply = await host.handler(compactRpc)({ agentId: "a", revision, operationId, target: TARGET }, { paseo });
      EarlierCompactResultSchema.parse(reply);
      return reply;
    },
  };
}

// A reservation of conversation "a" at the host's revision, due after NOW.
const reservation = (changes: Partial<Job> = {}): Job => ({ agentId: "a", revision: REVISION, endedAt: NOW - 60_000,
  status: "scheduled", detail: "Scheduled", activityKey: "activity-a", sessionId: "native-a", ...changes });
const OPERATION_ID = "00000000-0000-4000-8000-000000000001";

test("the conversation switch never refuses and returns the conversation's row as it now reads", async (t) => {
  const f = await plugin(t, "compact-command-switch-");
  const off = await f.toggle(false);
  assert.deepEqual([off.changed, off.row?.agentId, off.row?.enabled], [true, "a", false]);
  const on = await f.toggle(true);
  assert.deepEqual([on.changed, on.row?.enabled], [true, true]);
});

test("a skip or an undo with no reservation to act on is refused by code, with the current row", async (t) => {
  const f = await plugin(t, "compact-command-refused-");
  for (const [name, result] of [["skip", await f.skip(REVISION)], ["undo", await f.undo(REVISION, "skip-1")]] as const)
    assert.deepEqual([result.changed, result.changed ? null : result.refusal, result.row?.agentId],
      [false, "reservation_changed", "a"], name);
});

test("every blocked reason this server writes is one a control mounted before this release parses", () => {
  for (const reason of BLOCKED_REASONS) assert.ok(EARLIER_BLOCKED_REASONS.includes(reason), reason);
});

test("a skip returns the skipped row with its cause", async (t) => {
  const f = await plugin(t, "compact-command-skip-", { jobs: [reservation()] });
  const result = await f.skip(REVISION);
  assert.deepEqual([result.changed, result.row?.status, result.row?.skipCause], [true, "skipped", "user"]);
});

// The refusal's shape at the plugin's entry. Which skips can still be undone,
// and that one whose undo window has passed cannot, is the scheduler's test.
test("an undo the scheduler cannot reverse is refused as undo_expired, with the current row", async (t) => {
  const f = await plugin(t, "compact-command-undo-expired-", { jobs: [reservation({ status: "skipped", skipCause: "user",
    skip: { id: "skip-1", dueAt: NOW - 1, sessionId: "native-a" } })] });
  const result = await f.undo(REVISION, "skip-1");
  assert.deepEqual([result.changed, result.changed ? null : result.refusal, result.row?.status],
    [false, "undo_expired", "skipped"]);
});

test("a refused Compact now names its reason", async (t) => {
  const f = await plugin(t, "compact-command-now-refused-");
  const reply = await f.compact("another-revision", OPERATION_ID);
  assert.deepEqual([reply.code, reply.reason, reply.operation], ["blocked", "conversation_changed", null]);
});

test("an accepted Compact now that could not be sent returns its finished operation", async (t) => {
  const f = await plugin(t, "compact-command-now-accepted-");
  const reply = await f.compact(REVISION, OPERATION_ID);
  assert.deepEqual([reply.code, reply.status, reply.operation?.id, reply.operation?.result?.code],
    ["accepted", "failed", OPERATION_ID, "failed_before_dispatch"]);
});

test("a retried Compact now returns its finished operation with the result's reason", async (t) => {
  const accepted = manualIntent({ agentId: "a", revision: REVISION, target: TARGET, key: OPERATION_ID });
  const finished: StoredOperation = { ...accepted.identity, agentId: "a", revision: REVISION, target: TARGET, kind: "manual",
    state: "failed", createdAt: NOW - 30_000, updatedAt: NOW - 20_000,
    result: { code: "failed_before_dispatch", message: "The conversation is busy", reason: "conversation_busy" } };
  const f = await plugin(t, "compact-command-now-retried-", { operations: [finished] });
  const reply = await f.compact(REVISION, OPERATION_ID);
  assert.deepEqual([reply.code, reply.operation?.state, reply.operation?.result?.code, reply.operation?.result?.reason],
    ["existing", "failed", "failed_before_dispatch", "conversation_busy"]);
});
