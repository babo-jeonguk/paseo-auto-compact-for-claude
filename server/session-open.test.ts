import assert from "node:assert/strict";
import { test } from "node:test";
import * as fs from "node:fs/promises";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { delimiter, dirname, join } from "node:path";
import type { PluginHookEvents, PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import contribute, { RequestFailed } from "../index.server";
import { cleanupScope } from "../tests/support/scope";
import { paseoHome, paseoHost, pluginHost } from "../tests/support/plugin-host";
import { present } from "../tests/support/present";
import type { GatewayAgentRefetch, HookHandlers } from "./host";
import { testReporter } from "../tests/support/report";
import { changes } from "../tests/support/changes";
import { anInstanceOf, sameAs } from "../tests/support/same";
import { DEFAULT_SETTINGS } from "../shared/settings";
import { operationRpc, sessionRpc, toggleRpc } from "../shared/rpc";
import type { DurableFiles } from "./durable";
import { ObserverFileFault } from "./model";


// The request the open hook answered with. A hook may answer nothing, which
// leaves the request unchanged, so a test that expects a change fails here.
const answered = (result: Awaited<ReturnType<HookHandlers["agent.open.before"]>>) =>
  present(typeof result === "object" ? result : undefined, "the request the open hook answered with");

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
  const open = hook("agent.open.before");
  const request: PluginSessionOpenRequest = { agentId: "a", workspaceId: "w", provider: "claude",
    purpose: "interactive", reason: "create", cwd: home, title: "Conversation",
    labels: { retained: "yes" }, metadata: {}, background: false, tools: [], mcpServers: {},
    env: { CLAUDE_CODE_PLUGIN_DIRS: "/existing" } };
  const paseo = paseoHost({ config: { get: async () => ({ config: { providers: {} } }) } });
  const opened = answered(await open({ request }, { paseo }));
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
  // Two reads of one unreadable state make two errors, each wrapping what was
  // wrong with it; the conversation logs it once, then the observer's failure.
  const unreadableState = anInstanceOf(Error, { cause: anInstanceOf(SyntaxError) });
  logged.assertReports([{ subject: "startup", error: unreadableState }, { subject: "conversation a", error: unreadableState },
    { subject: "conversation a", error: anInstanceOf(Error, { code: "ENOTDIR" }) }],
  "each failure is logged once with what it concerns");
});

test("turn-ended hooks use native activity without reading the deprecated timeline snapshot", async (t) => {
  const scope = cleanupScope(t);
  const home = await paseoHome(scope, "compact-empty-timeline-");
  const { server, hook } = pluginHost();
  scope.defer(contribute(server, { log: testReporter(scope).log }));
  type Ended = PluginHookEvents["agent.turn.after"];
  const ended = hook("agent.turn.after");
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
  const refreshes = changes();
  let refreshed = false;
  const paseo = paseoHost({
    config: { get: async () => ({ config: { providers: {} } }) },
    agents: {
      list: async () => ({ entries: [], pageInfo: { hasMore: false } }),
      ref: () => ({ refresh: async () => { refreshed = true; refreshes.changed(); return null; } }),
    },
  });
  await ended(event, { paseo });
  await refreshes.until(() => refreshed);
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

// A file seam for the plugin's durable writes that records every file a write
// starts, on the real file system.
function recordingFiles() {
  const written: string[] = [];
  const files: DurableFiles = {
    writeFile: (async (path: string, ...rest: unknown[]) => {
      written.push(path);
      return (fs.writeFile as (...args: unknown[]) => Promise<void>)(path, ...rest);
    }) as DurableFiles["writeFile"],
    rename: fs.rename,
    rm: fs.rm,
  };
  return { files, written };
}


test("a hook the host refuses after accepting others fails the start with the refusal and releases every hook accepted before it", async (t) => {
  const scope = cleanupScope(t);
  await paseoHome(scope, "compact-hook-refused-");
  const logged = testReporter(scope);
  const refused = new Error("host rejected registration");
  const refusedAt = HOOKS.indexOf("agent.create.after");
  const host = pluginHost(undefined, { refuse: { name: HOOKS[refusedAt], error: refused } });
  assert.throws(() => contribute(host.server, { log: logged.log }), error => error === refused);
  // Every release is called before the failure leaves the start.
  assert.deepEqual([...host.hooks].map(([name, hook]) => [name, hook.stops]),
    HOOKS.slice(0, refusedAt).map(name => [name, 1]), "each accepted hook is released once, and none after the refused one was added");
  // Read after the failed start: none registered and none released means the
  // listener, registered after the hooks, was never added.
  assert.deepEqual([host.settingsListeners, host.listenerReleases], [0, 0], "the settings listener was never added");
});

test("a handler the host refuses fails the start, releases every hook and the settings listener, and no state write starts after it", async (t) => {
  const scope = cleanupScope(t);
  const home = await paseoHome(scope, "compact-handler-refused-");
  const logged = testReporter(scope);
  const refused = new Error("host rejected the handler");
  // Refused after the toggle handler was accepted, so the test can call it.
  const host = pluginHost(DEFAULT_SETTINGS, { refuse: { name: operationRpc.name, error: refused } });
  const { files, written } = recordingFiles();
  assert.throws(() => contribute(host.server, { files, log: logged.log }), error => error === refused);
  assert.deepEqual([...host.hooks.values()].map(hook => hook.stops), HOOKS.map(() => 1), "every hook is released once");
  assert.equal(host.listenerReleases, 1, "the settings listener is released");
  // A change the plugin was asked for after its start failed saves nothing:
  // its write would have reached the file seam before the call settled.
  const paseo = paseoHost({ config: { get: async () => ({ config: { providers: {} } }) },
    agents: { ref: () => ({ refresh: async () => hostAgent(home) }) } });
  await assert.rejects(host.handler(toggleRpc)({ agentId: "a", enabled: false }, { paseo }),
    sameAs(anInstanceOf(RequestFailed, { request: toggleRpc.name })));
  assert.deepEqual(written, [], "no durable write started after the start failed");
});

test("a release that fails while a failed start releases what it acquired is logged, and the releases after it still run", async (t) => {
  const scope = cleanupScope(t);
  await paseoHome(scope, "compact-release-failed-");
  const signal = changes();
  const logged = testReporter(scope, signal.changed);
  const refused = new Error("host rejected the handler");
  const releaseFailure = new Error("hook cleanup failed");
  const host = pluginHost(undefined, { refuse: { name: sessionRpc.name, error: refused },
    failRelease: { name: "agent.turn.before", error: releaseFailure } });
  assert.throws(() => contribute(host.server, { log: logged.log }), error => error === refused);
  assert.deepEqual([...host.hooks.values()].map(hook => hook.stops), HOOKS.map(() => 1),
    "the hooks after the failed release are released too");
  assert.equal(host.listenerReleases, 1);
  await signal.until(() => logged.reports.length > 0);
  logged.assertReports([{ subject: "shutdown", error: releaseFailure }]);
});

// A conversation as the host's agent refresh returns it.
const hostAgent = (home: string): GatewayAgentRefetch => ({ agent: { id: "a", provider: "claude", cwd: home, title: null, labels: {}, status: "idle",
  activeTurn: null, pendingPermissions: [], lastUserMessageAt: new Date(1000).toISOString(),
  persistence: { sessionId: "native-a" }, lastUsage: { contextWindowUsedTokens: 210_000 } } });

test("a request whose work fails is logged with its cause under the request, and its caller gets one fixed message", async (t) => {
  const scope = cleanupScope(t);
  await paseoHome(scope, "compact-rpc-failure-");
  const logged = testReporter(scope);
  const { server, handler } = pluginHost(DEFAULT_SETTINGS);
  scope.defer(contribute(server, { log: logged.log }));
  const failure = new Error("EIO: host refresh");
  const paseo = paseoHost({ config: { get: async () => ({ config: { providers: {} } }) },
    agents: { ref: () => ({ refresh: async () => { throw failure; } }) } });
  await assert.rejects(handler(sessionRpc)({ agentId: "a" }, { paseo }),
    sameAs(anInstanceOf(RequestFailed, { name: "RequestFailed", request: sessionRpc.name })), "no internal reason reaches the screen");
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
  const request: PluginSessionOpenRequest = { agentId: "a", workspaceId: "w", provider: "claude", purpose: "interactive",
    reason: "create", cwd: home, title: "Conversation", labels: {}, metadata: {}, background: false, tools: [], mcpServers: {},
    env: {} };
  const paseo = paseoHost({ config: { get: async () => ({ config: { providers: {} } }) },
    agents: { ref: () => ({ refresh: async () => hostAgent(home) }) } });
  assert.deepEqual(await hook("agent.open.before")({ request }, { paseo }), request);
  // The history cleanup, recovery and launch pruning meet the same broken
  // folder at startup and log it under their own subjects; the failed setup
  // is logged once, when it happens.
  await signal.until(() => logged.reports.length >= 4);
  const notADirectory = anInstanceOf(Error, { code: "ENOTDIR" });
  logged.assertReported(all => all.slice().sort((left, right) => left.subject.localeCompare(right.subject)),
    ["cleanup", "conversation a", "launch pruning", "recovery"].map(subject => ({ subject, error: notADirectory })));
  const { row } = await handler(sessionRpc)({ agentId: "a" }, { paseo });
  assert.equal(row?.blockedReason, "observer_fault", "not the advice to start a new session");
});

test("a fault met while opening a session that still got its observer is reported once under the conversation", async (t) => {
  const scope = cleanupScope(t);
  const home = await paseoHome(scope, "compact-session-open-fault-");
  const signal = changes();
  const logged = testReporter(scope, signal.changed);
  const { server, hook } = pluginHost();
  scope.defer(contribute(server, { log: logged.log }));
  const open = hook("agent.open.before");
  const request: PluginSessionOpenRequest = { agentId: "a", workspaceId: "w", provider: "claude",
    purpose: "interactive", reason: "create", cwd: home, title: "Conversation",
    labels: {}, metadata: {}, background: false, tools: [], mcpServers: {}, env: {} };
  const paseo = paseoHost({ config: { get: async () => ({ config: { providers: {} } }) } });
  const first = answered(await open({ request }, { paseo }));
  // The plugin directory is the launch's `mod`; the manifest sits beside the launch.
  const manifest = join(dirname(dirname(first.env.CLAUDE_CODE_PLUGIN_DIRS)), "current.json");
  await writeFile(manifest, "{ unreadable");
  const second = answered(await open({ request }, { paseo }));
  assert.match(second.env.CLAUDE_CODE_PLUGIN_DIRS ?? "", /observers.+mod$/, "the session still gets an observer");
  assert.notEqual(second.env.CLAUDE_CODE_PLUGIN_DIRS, first.env.CLAUDE_CODE_PLUGIN_DIRS, "in a new launch");
  await signal.until(() => logged.reports.length >= 1);
  logged.assertReports([{ subject: "conversation a", error: anInstanceOf(ObserverFileFault, { path: manifest }) }]);
});
