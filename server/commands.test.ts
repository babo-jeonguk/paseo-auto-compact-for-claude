import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { z } from "zod";
import contribute from "../index.server";
import { cleanupScope } from "../tests/support/scope";
import { hostAgent, paseoHome, paseoHost, pluginHost } from "../tests/support/plugin-host";
import { testReporter } from "../tests/support/report";
import { DEFAULT_SETTINGS } from "../shared/settings";
import { BLOCKED_REASONS, CommandResultSchema, compactRpc, RowSchema, skipRpc, StatusSchema, toggleRpc,
  undoSkipRpc } from "../shared/rpc";
import type { Job } from "./model";

// What a control mounted before this release parses a command's result with:
// it reads only whether something changed.
const EARLIER_COMMAND_RESULT = z.object({ changed: z.boolean() });
// The blocked reasons a control mounted before this release parses as an enum
// (shared/rpc.ts as of 1.3.1). A row carrying any other code would fail there.
const EARLIER_BLOCKED_REASONS = ["settings_unreadable", "context_usage_unknown", "observer_not_supported",
  "observer_starting", "observer_unreadable", "observer_missing", "observer_fault", "resume_required", "claude_working",
  "waiting_for_reply", "cache_window_passed", "idle_delay_exceeds_cache", "policy_changed", "waiting_for_turn"] as const;
// The row and Compact now reply as that control parses them: no skip cause,
// the blocked reason as an enum, an operation result without a reason and a
// reply without one.
const EARLIER_ROW = RowSchema.omit({ skipCause: true })
  .extend({ blockedReason: z.enum(EARLIER_BLOCKED_REASONS).optional() });
const EARLIER_COMPACT_RESULT = z.object({
  status: StatusSchema, detail: z.string(), operationId: z.string().nullable().default(null),
  operation: z.object({ id: z.string(), state: z.string(), result: z.object({ code: z.string(), message: z.string() }).nullable() })
    .nullable(),
  code: z.enum(["accepted", "existing", "blocked", "idempotency_conflict"]),
});
// The plugin's wall clock in these tests, and the revision the host fake's
// conversation "a" reads at.
const NOW = 10_000_000;
const REVISION = new Date(1000).toISOString();

// The plugin on its own Paseo home, with conversation "a" on the host and the
// default settings. `call` runs a command as the host runs it, and its result
// is parsed with the contract the client parses it with.
async function plugin(t: TestContext, prefix: string, jobs: Job[] = []) {
  const scope = cleanupScope(t);
  const home = await paseoHome(scope, prefix);
  const data = join(home, "plugin-data", "auto-compact-for-claude");
  await mkdir(data, { recursive: true });
  await writeFile(join(data, "state.json"), JSON.stringify({ version: 1, disabled: [], jobs, operations: [] }));
  const logged = testReporter(scope);
  const host = pluginHost(DEFAULT_SETTINGS);
  scope.defer(contribute(host.server, { log: logged.log, now: () => NOW }));
  const paseo = paseoHost({ config: { get: async () => ({ config: { providers: {} } }) },
    agents: { ref: () => ({ refresh: async () => hostAgent(home) }) } });
  return {
    toggle: async (enabled: boolean) =>
      CommandResultSchema.parse(await host.handler(toggleRpc)({ agentId: "a", enabled }, { paseo })),
    skip: async (revision: string) =>
      CommandResultSchema.parse(await host.handler(skipRpc)({ agentId: "a", revision }, { paseo })),
    undo: async (revision: string, skipId: string) =>
      CommandResultSchema.parse(await host.handler(undoSkipRpc)({ agentId: "a", revision, skipId }, { paseo })),
    compact: async (revision: string) =>
      host.handler(compactRpc)({ agentId: "a", revision, operationId: "00000000-0000-4000-8000-000000000001",
        target: { sessionId: "native-a", activityKey: null } }, { paseo }),
  };
}

test("the conversation switch never refuses and returns the conversation's row as it now reads", async (t) => {
  const f = await plugin(t, "compact-command-switch-");
  const off = await f.toggle(false);
  assert.deepEqual([off.changed, off.row?.agentId, off.row?.enabled], [true, "a", false]);
  assert.deepEqual(EARLIER_COMMAND_RESULT.parse(off), { changed: true }, "an earlier control still reads it");
  const on = await f.toggle(true);
  assert.deepEqual([on.changed, on.row?.enabled], [true, true]);
});

test("a skip or an undo with no reservation to act on is refused by code, with the current row", async (t) => {
  const f = await plugin(t, "compact-command-refused-");
  const revision = new Date(1000).toISOString();
  for (const [name, result] of [["skip", await f.skip(revision)], ["undo", await f.undo(revision, "skip-1")]] as const) {
    assert.deepEqual([result.changed, result.changed ? null : result.refusal, result.row?.agentId],
      [false, "reservation_changed", "a"], name);
    assert.deepEqual(EARLIER_COMMAND_RESULT.parse(result), { changed: false }, `${name}: an earlier control still reads it`);
  }
});

test("every blocked reason this server writes is one a control mounted before this release parses", () => {
  for (const reason of BLOCKED_REASONS) assert.ok(EARLIER_BLOCKED_REASONS.includes(reason), reason);
});

// A reservation of conversation "a" at the host's revision, due after NOW.
const reservation = (changes: Partial<Job> = {}): Job => ({ agentId: "a", revision: REVISION, endedAt: NOW - 60_000,
  status: "scheduled", detail: "Scheduled", activityKey: "activity-a", sessionId: "native-a", ...changes });

test("a skip returns the skipped row with its cause, which an earlier control still reads", async (t) => {
  const f = await plugin(t, "compact-command-skip-", [reservation()]);
  const result = await f.skip(REVISION);
  assert.deepEqual([result.changed, result.row?.status, result.row?.skipCause], [true, "skipped", "user"]);
  assert.deepEqual(EARLIER_COMMAND_RESULT.parse(result), { changed: true }, "an earlier control still reads it");
  assert.equal(EARLIER_ROW.parse(result.row).status, "skipped", "an earlier control still reads the row");
});

test("an undo of a skip that can no longer be reversed is refused as undo_expired, with the current row", async (t) => {
  const f = await plugin(t, "compact-command-undo-expired-", [reservation({ status: "skipped", skipCause: "user",
    skip: { id: "skip-1", dueAt: NOW - 1, sessionId: "native-a" } })]);
  const result = await f.undo(REVISION, "skip-1");
  assert.deepEqual([result.changed, result.changed ? null : result.refusal, result.row?.status],
    [false, "undo_expired", "skipped"]);
  assert.deepEqual(EARLIER_COMMAND_RESULT.parse(result), { changed: false }, "an earlier control still reads it");
});

test("a refused Compact now names its reason, and an earlier control still reads the reply", async (t) => {
  const f = await plugin(t, "compact-command-now-refused-");
  const reply = await f.compact("another-revision");
  assert.deepEqual([reply.code, reply.reason, reply.operation], ["blocked", "conversation_changed", null]);
  assert.deepEqual(EARLIER_COMPACT_RESULT.parse(reply).code, "blocked");
});
