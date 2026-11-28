import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import type { PluginHookEvents, PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import contribute from "../index.server";
import { cleanupScope } from "../tests/support/scope";
import { paseoHome, pluginHost } from "../tests/support/plugin-host";
import { testReporter } from "../tests/support/report";
import { changes } from "../tests/support/changes";

// The file system code a failure carries, itself or through its causes.
const causeCode = (error: unknown): unknown => {
  for (let current = error; current instanceof Error; current = current.cause)
    if ("code" in current) return current.code;
  return undefined;
};
import { DEFAULT_SETTINGS } from "../shared/settings";
import { sessionRpc } from "../shared/rpc";

type Before = (input: { request: PluginSessionOpenRequest }, context: unknown) => Promise<PluginSessionOpenRequest>;

// Every hook the plugin registers. Each one has its current name; the
// deprecated `on` and `before` names are announced for removal upstream.
const HOOKS = ["agent.turn.before", "agent.turn.after", "agent.permission.before", "agent.permission.after",
  "agent.archive.after", "agent.close.after", "agent.create.after", "agent.open.before"];

test("plugin state or observer failures cannot prevent a Claude session from opening", async (t) => {
  const scope = cleanupScope(t);
  const home = await paseoHome(scope, "compact-session-open-");
  const signal = changes();
  const logged = testReporter(scope, signal.changed);
  const { server, hook } = pluginHost();
  const data = join(home, "plugin-data", "auto-compact-for-claude");
  await mkdir(data, { recursive: true });
  await writeFile(join(data, "state.json"), "{ corrupt");
  scope.defer(contribute(server, { log: logged.log }));
  const open = hook<Before>("agent.open.before");
  const request = { agentId: "a", workspaceId: "w", provider: "claude",
    purpose: "interactive", reason: "create", cwd: home, title: "Conversation",
    labels: { retained: "yes" }, metadata: {}, background: false, tools: [], mcpServers: {},
    env: { CLAUDE_CODE_PLUGIN_DIRS: "/existing" } } as PluginSessionOpenRequest;
  const paseo = { config: { get: async () => ({ config: { providers: {} } }) } };
  const opened = await open({ request }, { paseo });
  const dirs = opened.env.CLAUDE_CODE_PLUGIN_DIRS.split(delimiter);
  assert.equal(dirs[0], "/existing");
  assert.match(dirs[1], /observers/);
  // An observer that cannot be written leaves the session unchanged rather than closed.
  await rm(join(data, "observers"), { recursive: true });
  await writeFile(join(data, "observers"), "not a directory");
  assert.deepEqual(await open({ request }, { paseo }), request);
  // Each failure is logged once with what it concerns: the unreadable state at
  // startup and for the conversation, then the observer that could not be set up.
  await signal.until(() => logged.reports.length >= 3);
  const entries = logged.reports;
  logged.assertReported(all => all.map(entry => entry.subject), ["startup", "conversation a", "conversation a"]);
  assert.match(String((entries[0].error as Error).message), /state is unreadable/);
  assert.equal(entries[1].error instanceof Error && entries[1].error.message, (entries[0].error as Error).message);
  assert.notEqual((entries[2].error as Error).message, (entries[0].error as Error).message,
    "the same unreadable state is not logged twice for the conversation; the observer's failure is");
});

test("a session open that succeeds clears what a failed one logged, so the same failure is logged again", async (t) => {
  const scope = cleanupScope(t);
  const home = await paseoHome(scope, "compact-open-recovers-");
  const logged = testReporter(scope);
  const { server, hook } = pluginHost();
  scope.defer(contribute(server, { log: logged.log }));
  const open = hook<Before>("agent.open.before");
  const request = { agentId: "a", workspaceId: "w", provider: "claude", purpose: "interactive", reason: "create", cwd: home,
    title: "Conversation", labels: {}, metadata: {}, background: false, tools: [], mcpServers: {}, env: {} } as PluginSessionOpenRequest;
  let failing = true;
  const paseo = { config: { get: async () => {
    if (failing) throw new Error("EIO: config");
    return { config: { providers: {} } };
  } } };
  await open({ request }, { paseo });
  await open({ request }, { paseo });
  failing = false;
  await open({ request }, { paseo });
  failing = true;
  await open({ request }, { paseo });
  logged.assertReported(all => all.map(({ subject, error }) => [subject, String(error)]),
    [["conversation a", "Error: EIO: config"], ["conversation a", "Error: EIO: config"]],
    "the same failure is logged once, and again only after an open succeeded in between");
});

test("turn-ended hooks use native activity without reading the deprecated timeline snapshot", async (t) => {
  const scope = cleanupScope(t);
  const home = await paseoHome(scope, "compact-empty-timeline-");
  const { server, hook } = pluginHost();
  scope.defer(contribute(server, { log: testReporter(scope).log }));
  type Ended = PluginHookEvents["agent.turn.after"];
  const ended = hook<(event: Ended, context: unknown) => Promise<void>>("agent.turn.after");
  // The payload the host sends, including the fields the SDK requires.
  const event: Ended = {
    agent: { id: "a", provider: "claude", cwd: home, title: null,
      parentAgentId: null, workspaceId: "w", background: false, metadata: {} },
    turnId: "ordinary-1",
    outcome: { kind: "completed" },
  };
  let timelineRead = false;
  Object.defineProperty(event, "timeline", {
    get() { timelineRead = true; throw new Error("turn_ended.timeline must not be read"); },
  });
  // The hook passes only the conversation's ID on to an observation, which
  // reads the host; by then the event is no longer in reach.
  let observed!: () => void;
  const observing = new Promise<void>(resolve => { observed = resolve; });
  const paseo = {
    config: { get: async () => ({ config: { providers: {} } }) },
    agents: {
      list: async () => ({ entries: [], pageInfo: { hasMore: false } }),
      ref: () => ({ refresh: async () => { observed(); return null; } }),
    },
  };
  await ended(event, { paseo });
  await observing;
  assert.equal(timelineRead, false, "turn_ended.timeline must not be read");
});

test("the plugin registers every hook through addHook under its current name and removes each one on stop", async (t) => {
  const scope = cleanupScope(t);
  await paseoHome(scope, "compact-hooks-");
  const { server, hooks } = pluginHost();
  // Stop is deferred first, so a failed check below still stops the plugin.
  let stopped = false;
  const stop = contribute(server, { log: testReporter(scope).log });
  scope.defer(() => stopped ? undefined : stop());
  assert.deepEqual([...hooks.keys()].sort(), [...HOOKS].sort());
  stopped = true;
  await stop();
  assert.deepEqual([...hooks.values()].map(hook => hook.stops), HOOKS.map(() => 1));
});

test("a hook the host refuses to register fails the plugin's start", async (t) => {
  const scope = cleanupScope(t);
  await paseoHome(scope, "compact-hook-refused-");
  const logged = testReporter(scope);
  const { server } = pluginHost();
  const refused = new Error("host rejected registration");
  server.addHook = () => { throw refused; };
  assert.throws(() => contribute(server, { log: logged.log }), error => error === refused);
});

type Session = (input: { agentId: string }, context: { paseo: unknown }) => Promise<{ row: { blockedReason?: string } | null }>;
// A conversation as the host's agent refresh returns it.
const hostAgent = (home: string) => ({ agent: { id: "a", provider: "claude", cwd: home, title: null, labels: {}, status: "idle",
  activeTurn: null, pendingPermissions: [], lastUserMessageAt: new Date(1000).toISOString(),
  persistence: { sessionId: "native-a" }, lastUsage: { contextWindowUsedTokens: 210_000 } } });

test("a request whose work fails is logged with its cause under the request, and its caller gets one fixed message", async (t) => {
  const scope = cleanupScope(t);
  await paseoHome(scope, "compact-rpc-failure-");
  const logged = testReporter(scope);
  const { server, handler } = pluginHost(DEFAULT_SETTINGS);
  scope.defer(contribute(server, { log: logged.log }));
  const failure = new Error("EIO: host refresh");
  const paseo = { config: { get: async () => ({ config: { providers: {} } }) },
    agents: { ref: () => ({ refresh: async () => { throw failure; } }) } };
  await assert.rejects(handler<Session>(sessionRpc.name)({ agentId: "a" }, { paseo }),
    { message: "Couldn't complete the request. Try again." }, "no internal reason reaches the screen");
  logged.assertReports([{ subject: "conversation a auto-compact.session", error: failure }]);
});

test("a session whose observer could not be set up when it opened shows Check compact", async (t) => {
  const scope = cleanupScope(t);
  const home = await paseoHome(scope, "compact-setup-failure-");
  const signal = changes();
  const logged = testReporter(scope, signal.changed);
  const { server, hook, handler } = pluginHost(DEFAULT_SETTINGS);
  // An observer folder that cannot be created: the session opens without it.
  // Broken before the plugin starts, so its startup work meets it too.
  const data = join(home, "plugin-data", "auto-compact-for-claude");
  await mkdir(data, { recursive: true });
  await writeFile(join(data, "observers"), "not a directory");
  scope.defer(contribute(server, { log: logged.log }));
  const request = { agentId: "a", workspaceId: "w", provider: "claude", purpose: "interactive", reason: "create", cwd: home,
    title: "Conversation", labels: {}, metadata: {}, background: false, tools: [], mcpServers: {}, env: {} } as PluginSessionOpenRequest;
  const paseo = { config: { get: async () => ({ config: { providers: {} } }) },
    agents: { ref: () => ({ refresh: async () => hostAgent(home) }) } };
  assert.deepEqual(await hook<Before>("agent.open.before")({ request }, { paseo }), request);
  // The history cleanup, recovery and launch pruning meet the same broken
  // folder at startup and log it under their own subjects; the failed setup
  // is logged once, when it happens.
  await signal.until(() => logged.reports.length >= 4);
  logged.assertReported(all => all.map(({ subject, error }) => [subject, causeCode(error)]).sort(),
    [["cleanup", "ENOTDIR"], ["conversation a", "ENOTDIR"], ["launch pruning", "ENOTDIR"], ["recovery", "ENOTDIR"]]);
  const { row } = await handler<Session>(sessionRpc.name)({ agentId: "a" }, { paseo });
  assert.equal(row?.blockedReason, "observer_fault", "not the advice to start a new session");
});
