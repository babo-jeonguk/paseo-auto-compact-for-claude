import assert from "node:assert/strict";
import { test } from "node:test";
import { access } from "node:fs/promises";
import { delimiter, isAbsolute, join, relative } from "node:path";
import contribute from "../index.server";
import { cleanupScope, type CleanupScope } from "../tests/support/scope";
import { hostAgent, paseoHome, paseoHost, pluginHost, userHome } from "../tests/support/plugin-host";
import { testReporter } from "../tests/support/report";
import { claudeOpenRequest } from "../tests/support/open-request";
import { present } from "../tests/support/present";
import { DEFAULT_SETTINGS } from "../shared/settings";
import { toggleRpc } from "../shared/rpc";

// Starts the plugin, saves its state once (a toggle) and sets an observer up
// (an interactive open), and answers where each landed: the state file and
// the observer folder the open added to the session.
async function stateAndObserver(scope: CleanupScope, cwd: string) {
  const host = pluginHost(DEFAULT_SETTINGS);
  scope.defer(contribute(host.server, { log: testReporter(scope).log }));
  const paseo = paseoHost({
    config: { get: async () => ({ config: { providers: {} } }) },
    agents: { ref: () => ({ refresh: async () => hostAgent(cwd) }) },
  });
  await host.handler(toggleRpc)({ agentId: "a", enabled: false }, { paseo });
  const opened = await host.hook("agent.open.before")({ request: claudeOpenRequest(cwd) }, { paseo });
  const dirs = present(typeof opened === "object" ? opened : undefined, "the opened request").env.CLAUDE_CODE_PLUGIN_DIRS;
  return { observer: present(dirs.split(delimiter).at(-1), "the observer folder") };
}

for (const [setting, homeOf] of [
  ["set", async (scope: CleanupScope) => paseoHome(scope, "compact-entry-home-set-")],
  // An empty PASEO_HOME is unset: both land in .paseo under the user's home.
  ["empty", async (scope: CleanupScope) => join(await userHome(scope, "compact-entry-home-empty-"), ".paseo")],
] as const)
  test(`the state file and the observer folders share Paseo's home when PASEO_HOME is ${setting}`, async (t) => {
    const scope = cleanupScope(t);
    const home = await homeOf(scope);
    const data = join(home, "plugin-data", "auto-compact-for-claude");
    const { observer } = await stateAndObserver(scope, await scope.folder("compact-entry-cwd-"));
    await access(join(data, "state.json"));
    await access(observer);
    const within = relative(join(data, "observers"), observer);
    assert.ok(within !== "" && !within.startsWith("..") && !isAbsolute(within), `${observer} is inside ${data}/observers`);
  });
