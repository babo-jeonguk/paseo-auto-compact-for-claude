import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { z } from "zod";
import contribute from "../index.server";
import { cleanupScope } from "../tests/support/scope";
import { hostAgent, paseoHome, paseoHost, pluginHost } from "../tests/support/plugin-host";
import { testReporter } from "../tests/support/report";
import { DEFAULT_SETTINGS } from "../shared/settings";
import { BLOCKED_REASONS, CommandResultSchema, skipRpc, toggleRpc, undoSkipRpc } from "../shared/rpc";

// What a control mounted before this release parses a command's result with:
// it reads only whether something changed.
const EARLIER_COMMAND_RESULT = z.object({ changed: z.boolean() });
// The blocked reasons a control mounted before this release parses as an enum
// (shared/rpc.ts as of 1.3.1). A row carrying any other code would fail there.
const EARLIER_BLOCKED_REASONS: readonly string[] = ["settings_unreadable", "context_usage_unknown", "observer_not_supported",
  "observer_starting", "observer_unreadable", "observer_missing", "observer_fault", "resume_required", "claude_working",
  "waiting_for_reply", "cache_window_passed", "idle_delay_exceeds_cache", "policy_changed", "waiting_for_turn"];

// The plugin on its own Paseo home, with conversation "a" on the host and the
// default settings. `call` runs a command as the host runs it, and its result
// is parsed with the contract the client parses it with.
async function plugin(t: TestContext, prefix: string) {
  const scope = cleanupScope(t);
  const home = await paseoHome(scope, prefix);
  const logged = testReporter(scope);
  const host = pluginHost(DEFAULT_SETTINGS);
  scope.defer(contribute(host.server, { log: logged.log }));
  const paseo = paseoHost({ config: { get: async () => ({ config: { providers: {} } }) },
    agents: { ref: () => ({ refresh: async () => hostAgent(home) }) } });
  return {
    toggle: async (enabled: boolean) =>
      CommandResultSchema.parse(await host.handler(toggleRpc)({ agentId: "a", enabled }, { paseo })),
    skip: async (revision: string) =>
      CommandResultSchema.parse(await host.handler(skipRpc)({ agentId: "a", revision }, { paseo })),
    undo: async (revision: string, skipId: string) =>
      CommandResultSchema.parse(await host.handler(undoSkipRpc)({ agentId: "a", revision, skipId }, { paseo })),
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
