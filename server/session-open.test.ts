import assert from "node:assert/strict";
import { test } from "node:test";
import * as fs from "node:fs/promises";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { basename, delimiter, dirname, join } from "node:path";
import type { PluginHookEvents, PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import contribute, { RequestFailed } from "../index.server";
import { cleanupScope } from "../tests/support/scope";
import { paseoHome, paseoHost, pluginHost } from "../tests/support/plugin-host";
import { present } from "../tests/support/present";
import { gate } from "../tests/support/gate";
import { heldFiles } from "../tests/support/files";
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

test("an open a newer one followed still reports its own setup failure, whatever value it was rejected with", async (t) => {
  for (const failure of [new Error("publication failed"), undefined, null, 0, "", false]) {
    await t.test(String(failure), async (t) => {
      const scope = cleanupScope(t);
      const home = await paseoHome(scope, "compact-open-superseded-failure-");
      const signal = changes();
      const logged = testReporter(scope, signal.changed);
      const { files, holdWrite } = heldFiles(scope);
      const { server, hook } = pluginHost();
      scope.defer(contribute(server, { files, log: logged.log }));
      const paseo = paseoHost({ config: { get: async () => ({ config: { providers: {} } }) } });
      const open = hook("agent.open.before");
      const first = answered(await open({ request: interactive(home) }, { paseo }));
      // The next open republishes the launch it reuses; that publication fails
      // after a newer open has begun.
      const manifest = join(dirname(launchFolder(first)), "current.json");
      const publication = holdWrite(manifest);
      const earlier = open({ request: interactive(home) }, { paseo });
      await publication.reached;
      const later = open({ request: interactive(home) }, { paseo });
      publication.fail(failure);
      assert.deepEqual(await earlier, interactive(home), "superseded: the request as it was");
      assert.match(answered(await later).env.CLAUDE_CODE_PLUGIN_DIRS ?? "", /observers.+mod$/, "the newer open sets it up");
      await signal.until(() => logged.reports.length >= 1);
      logged.assertReports([{ subject: "conversation a", error: failure }]);
    });
  }
});

// Interactive opens through the plugin entry (design 2.6, table S). The open
// begins before the hook's first await, so a send can never go to a launch an
// open in progress may replace.

const interactive = (home: string): PluginSessionOpenRequest => ({ agentId: "a", workspaceId: "w", provider: "claude",
  purpose: "interactive", reason: "create", cwd: home, title: "Conversation", labels: {}, metadata: {},
  background: false, tools: [], mcpServers: {}, env: {} });
// The launch folder an answered request loads the observer from.
const launchFolder = (request: Pick<PluginSessionOpenRequest, "env">) => dirname(present(request.env.CLAUDE_CODE_PLUGIN_DIRS,
  "the observer folder"));
// The wall clock the plugin reads in these tests.
const NOW = 1_000_000;
// A ledger the launch's observer is writing now, for the session row to read.
const liveLedger = (launch: string) => writeFile(join(launch, "ledger.json"), JSON.stringify({ version: 1,
  launchId: basename(launch), generation: "generation-1", sessionId: "native-a", updatedAt: NOW, revision: 1,
  activeTurns: [], pendingInputs: 0, ordinaryEndedAt: null, ordinaryRevision: null, clockEpoch: 0,
  transcriptPath: null, cacheRequest: null, compact: null, closed: false, checkedPreparation: null }));

test("an interactive open revokes the session's authorization before it reads the host config", async (t) => {
  const scope = cleanupScope(t);
  const home = await paseoHome(scope, "compact-open-revokes-");
  const { server, hook, handler } = pluginHost(DEFAULT_SETTINGS);
  scope.defer(contribute(server, { now: () => NOW, log: testReporter(scope).log }));
  const agents = { ref: () => ({ refresh: async () => hostAgent(home) }) };
  const paseo = paseoHost({ config: { get: async () => ({ config: { providers: {} } }) }, agents });
  const open = hook("agent.open.before");
  const first = answered(await open({ request: interactive(home) }, { paseo }));
  await liveLedger(launchFolder(first));
  const row = async () => present((await handler(sessionRpc)({ agentId: "a" }, { paseo })).row, "a's row");
  assert.equal((await row()).resumeRequired, undefined, "the open authorized its launch");
  const config = gate(scope);
  const held = paseoHost({ config: { get: async () => { await config.pass(); return { config: { providers: {} } }; } },
    agents });
  const reopening = open({ request: interactive(home) }, { paseo: held });
  await config.reached;
  assert.equal((await row()).resumeRequired, true, "revoked while the open waits on the host");
  config.release();
  assert.equal(launchFolder(answered(await reopening)), launchFolder(first), "the launch is reused");
  assert.equal((await row()).resumeRequired, undefined, "and authorized again");
});

test("an open whose host config cannot be read leaves the session unauthorized and shows Check compact", async (t) => {
  const scope = cleanupScope(t);
  const home = await paseoHome(scope, "compact-open-config-");
  const logged = testReporter(scope);
  const { server, hook, handler } = pluginHost(DEFAULT_SETTINGS);
  scope.defer(contribute(server, { now: () => NOW, log: logged.log }));
  const agents = { ref: () => ({ refresh: async () => hostAgent(home) }) };
  const paseo = paseoHost({ config: { get: async () => ({ config: { providers: {} } }) }, agents });
  const open = hook("agent.open.before");
  await liveLedger(launchFolder(answered(await open({ request: interactive(home) }, { paseo }))));
  const failure = new Error("EIO: host config");
  const failing = paseoHost({ config: { get: async () => { throw failure; } }, agents });
  assert.deepEqual(await open({ request: interactive(home) }, { paseo: failing }), interactive(home));
  logged.assertReports([{ subject: "conversation a", error: failure }]);
  const { row } = await handler(sessionRpc)({ agentId: "a" }, { paseo });
  assert.equal(row?.blockedReason, "observer_fault");
});

test("a history-only open leaves the session's authorization and its request as they were", async (t) => {
  const scope = cleanupScope(t);
  const home = await paseoHome(scope, "compact-open-history-");
  const { server, hook, handler } = pluginHost(DEFAULT_SETTINGS);
  scope.defer(contribute(server, { now: () => NOW, log: testReporter(scope).log }));
  const paseo = paseoHost({ config: { get: async () => ({ config: { providers: {} } }) },
    agents: { ref: () => ({ refresh: async () => hostAgent(home) }) } });
  const open = hook("agent.open.before");
  await liveLedger(launchFolder(answered(await open({ request: interactive(home) }, { paseo }))));
  const history = { ...interactive(home), purpose: "history" as const };
  assert.deepEqual(await open({ request: history }, { paseo }), history);
  const { row } = await handler(sessionRpc)({ agentId: "a" }, { paseo });
  assert.equal(row?.resumeRequired, undefined);
});

test("an open a newer one followed returns the request as it was and still reports the faults it met", async (t) => {
  const scope = cleanupScope(t);
  const home = await paseoHome(scope, "compact-open-superseded-");
  const signal = changes();
  const logged = testReporter(scope, signal.changed);
  const { files, holdWrite } = heldFiles(scope);
  const { server, hook } = pluginHost();
  scope.defer(contribute(server, { files, log: logged.log }));
  const paseo = paseoHost({ config: { get: async () => ({ config: { providers: {} } }) } });
  const open = hook("agent.open.before");
  const first = answered(await open({ request: interactive(home) }, { paseo }));
  // An unreadable manifest: the next open meets it, then publishes a new launch.
  const manifest = join(dirname(launchFolder(first)), "current.json");
  await writeFile(manifest, "{ unreadable");
  const publication = holdWrite(manifest);
  const earlier = open({ request: interactive(home) }, { paseo });
  await publication.reached;
  const later = open({ request: interactive(home) }, { paseo });
  publication.release();
  assert.deepEqual(await earlier, interactive(home), "superseded: the request as it was");
  assert.match(answered(await later).env.CLAUDE_CODE_PLUGIN_DIRS ?? "", /observers.+mod$/, "the newer open sets it up");
  await signal.until(() => logged.reports.length >= 1);
  logged.assertReports([{ subject: "conversation a", error: anInstanceOf(ObserverFileFault, { path: manifest }) }]);
});

test("an open a newer one followed still reports its own setup failure, whatever value it was rejected with", async (t) => {
  for (const failure of [new Error("publication failed"), undefined, null, 0, "", false]) {
    await t.test(String(failure), async (t) => {
      const scope = cleanupScope(t);
      const home = await paseoHome(scope, "compact-open-superseded-failure-");
      const signal = changes();
      const logged = testReporter(scope, signal.changed);
      const { files, holdWrite } = heldFiles(scope);
      const { server, hook } = pluginHost();
      scope.defer(contribute(server, { files, log: logged.log }));
      const paseo = paseoHost({ config: { get: async () => ({ config: { providers: {} } }) } });
      const open = hook("agent.open.before");
      const first = answered(await open({ request: interactive(home) }, { paseo }));
      // The next open republishes the launch it reuses; that publication fails
      // after a newer open has begun.
      const manifest = join(dirname(launchFolder(first)), "current.json");
      const publication = holdWrite(manifest);
      const earlier = open({ request: interactive(home) }, { paseo });
      await publication.reached;
      const later = open({ request: interactive(home) }, { paseo });
      publication.fail(failure);
      assert.deepEqual(await earlier, interactive(home), "superseded: the request as it was");
      assert.match(answered(await later).env.CLAUDE_CODE_PLUGIN_DIRS ?? "", /observers.+mod$/, "the newer open sets it up");
      await signal.until(() => logged.reports.length >= 1);
      logged.assertReports([{ subject: "conversation a", error: failure }]);
    });
  }
});
