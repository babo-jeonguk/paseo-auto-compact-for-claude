import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { openSync, closeSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, dirname, delimiter } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { PLUGIN, pluginLogOfRun } from '../e2e/common.mjs';
import { failureOf } from '../../shared/wait-all.ts';
import { MINUTE_MS, SECOND_MS } from '../../shared/units.ts';
import { useConversations } from './check-conversations.mjs';
import { daemonOwner } from './daemon.mjs';
import { suiteObserverFiles } from './observer-files.mjs';
import { compareStableVersions, isExactStableVersion } from './paseo-versions.mjs';
import { peerGone } from './peer-gone.mjs';
import { runCommand, stopTree } from './process-tree.mjs';
import { bounded, waitFor } from './scope.mjs';

// The polling wait and the pause every runner and scenario uses; they live with the run.
export { WaitTimedOut, pause, waitFor } from './scope.mjs';

// For a wait that reads a file the plugin or Claude has yet to write: the file
// not being there is "not yet", and every other failure of the read is real.
export const notYetWritten = error => error.code === 'ENOENT';
// The observer rewrites its ledger in place, so a read can catch it half
// written (the plugin's own reader calls that torn): JSON that does not parse
// yet. A ledger that stays unparsable times the read out with that as its cause.
export const torn = error => error instanceof SyntaxError;
const TORN_MS = 5 * SECOND_MS;
// How long the one connection to a daemon that accepts connections may take.
const CONNECT_MS = 30 * SECOND_MS;
// How long closing the fixture's client may take before the daemon is stopped anyway.
const CLIENT_CLOSE_MS = 15 * SECOND_MS;
// A daemon told to end (SIGTERM to its group) exits within this, or is forced.
const TERM_GRACE_MS = 15 * SECOND_MS;
// The stop `paseo daemon stop --timeout` is asked to wait for, in seconds.
const STOP_REQUEST_MS = 30 * SECOND_MS;
// `paseo daemon stop --timeout 30` may take its 30 s and the CLI's own start
// and exit; the daemon then gets as long again to be seen gone.
const STOP_COMMAND_MS = STOP_REQUEST_MS + 10 * SECOND_MS;
const GRACEFUL_MS = STOP_COMMAND_MS + STOP_REQUEST_MS;
// The fixture's own release: the client's close, before the daemons' own
// release stops the daemon.
const CLOSE_MS = CLIENT_CLOSE_MS + 15 * SECOND_MS;
// How long one `paseo` CLI call may take.
const CLI_MS = 5 * MINUTE_MS;
// How long a daemon start may take to listen and accept when its runner names
// no limit: a fresh daemon on a warm host starts in seconds, and a loaded CI
// runner is given the rest. Runners on slower paths pass their own.
const DAEMON_READY_MS = 90 * SECOND_MS;

// A client of the fixture's daemon opened without the proxy is still open
// when the daemon would be replaced: its URL and credential belong to the
// daemon that is stopping.
export class DirectClientOpen extends Error {
  name = 'DirectClientOpen';

  constructor(count) {
    super(`${count} client(s) opened by connect() without \`via\` are still open; a client that outlives a restart connects through the proxy`);
    this.count = count;
  }
}

// No daemon of this fixture is ready: between a stop and the next start, or
// after a start that failed. A call that needs the daemon fails at once.
export class NoDaemon extends Error {
  name = 'NoDaemon';

  constructor() {
    super('No daemon of the fixture is running');
  }
}

// The fixture was asked for the plugin's log while a launcher starts its
// daemons: the launcher's app keeps their log itself, not this fixture.
export class PluginLogNotKept extends Error {
  name = 'PluginLogNotKept';

  constructor() {
    super('A launcher\'s daemons log where its app keeps them, not through this fixture');
  }
}

// The fixture's client has heard no server info from its daemon, so the
// sidebar row of a workspace under that daemon's server ID is unknown.
export class NoServerInfo extends Error {
  name = 'NoServerInfo';

  constructor(workspaceId) {
    super(`No server info from the daemon to name the sidebar row of workspace ${workspaceId}`);
    this.workspaceId = workspaceId;
  }
}

// A conversation shares the fixture's workspace, whose sidebar row opens
// whichever of its conversations the app last showed.
export class SharedWorkspace extends Error {
  name = 'SharedWorkspace';

  constructor(agentId) {
    super(`Conversation ${agentId} shares the fixture's workspace; create it with { ownWorkspace: true } to open it from the sidebar`);
    this.agentId = agentId;
  }
}

// Paseo's test ID of a workspace's sidebar row: the workspace key, the server
// ID the daemon announced and the workspace ID. Every fixture conversation has
// the same title, and Paseo's agent deep link decides on a fresh page load
// before the app has loaded its conversations, so a runner opens the
// conversation it holds by the row of the workspace it alone is in.
export function workspaceRow(serverInfo, workspaceId) {
  if (!serverInfo) throw new NoServerInfo(workspaceId);
  return `sidebar-workspace-row-${serverInfo.serverId}:${workspaceId}`;
}

// Whether the daemon at `url` takes WebSocket connections yet: null while its
// port is not taking connections or it answers the upgrade with 503, as every
// pinned Paseo does until it accepts connections. A port not taking them
// refuses, or (on Windows) accepts and then resets a connection that reaches a
// force-stopped daemon's listener while it is torn down, or a daemon still
// starting. Any other answer is for the one real connect to judge, and any
// other failure is the probe's own.
export function accepting(url, WebSocket, signal) {
  // A probe asked after its signal aborted answers at once and opens no socket.
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    let settled = false;
    const settle = (finish, value) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', abort);
      finish(value);
      socket.terminate();
    };
    const abort = () => settle(reject, signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    socket.once('open', () => settle(resolve, true));
    socket.once('unexpected-response', (request, response) => {
      response.resume();
      settle(resolve, response.statusCode === 503 ? null : true);
    });
    // Ending the probe closes its socket before the connection is made, which
    // the socket reports as an error of its own once the probe has its answer.
    socket.on('error', error => {
      if (settled) return;
      if (peerGone(error)) settle(resolve, null);
      else settle(reject, error);
    });
  });
}

// Add both accounts to the same running daemon, home and workspace.
async function installClaudeAccounts(root, client, baseUrl) {
  const accounts = {}, providers = {};
  for (const name of ['a', 'b']) {
    const provider = 'sim-claude-' + name;
    const dir = join(root, provider);
    await mkdir(dir);
    // Custom directories clear ambient auth. Only the profile itself
    // supplies this synthetic marker to the loopback model.
    await writeFile(join(dir, 'settings.json'), JSON.stringify({
      env: { ANTHROPIC_API_KEY: 'synthetic-loopback-' + name },
    }));
    providers[provider] = { extends: 'claude', label: provider,
      instanceSettings: { configDir: { mode: 'custom', path: dir }, baseUrl } };
    accounts[name] = { provider, dir };
  }
  await client.patchDaemonConfig({ providers });
  return accounts;
}

// `scope` is the run's scope the fixture registers its releases with. Each
// daemon start goes through the daemon module (daemon.mjs), which owns its
// processes and the port its daemon bound; the fixture keeps which instance is
// running, across restarts, and every call reads that instance's endpoint when
// it is made. The daemon listens on port 0, so no port is shared or guessed.
// `install(fixture)` installs the plugin once the first daemon is up; the run's
// inventory gives it (plugin-sources.mjs).
// `launcher({ environment, home, logPath })` gives the launch adapter that
// replaces `paseo daemon run`, e.g. the desktop app that starts its own daemon.
export async function startFixture({ scope, root, install, cliPackage, appVersion, binary, model, reportDir, webUi = false,
  launcher, providerEnv: extraProviderEnv = {}, readyTimeoutMs = DAEMON_READY_MS,
  daemonEnv = {}, recoverySettings = {} }) {
  const run = scope.run;
  const requireTools = createRequire(cliPackage);
  const cliRoot = dirname(cliPackage);
  const { DaemonClient } = await import(pathToFileURL(requireTools.resolve('@getpaseo/client/internal/daemon-client')));
  const { createPaseoApi } = await import(pathToFileURL(requireTools.resolve('@getpaseo/client')));
  const { readLocalCredentialForTarget } = await import(pathToFileURL(requireTools.resolve('@getpaseo/server/daemon-control')));
  const { WebSocket } = requireTools('ws');
  const home = join(root, 'paseo'), user = join(root, 'user'), claude = join(root, 'claude');
  for (const path of [home, user, claude, join(user, 'AppData/Roaming'), join(user, 'AppData/Local')])
    await mkdir(path, { recursive: true });
  // Do not inherit real API credentials, provider settings or daemon locations.
  // Windows needs its OS environment and PATH to launch native child processes.
  const environment = { HOME: user, USERPROFILE: user, APPDATA: join(user, 'AppData/Roaming'),
    LOCALAPPDATA: join(user, 'AppData/Local'), TMPDIR: root, TMP: root, TEMP: root,
    PATH: dirname(process.execPath) + delimiter + (process.env.PATH ?? ''),
    PASEO_HOME: home, PASEO_RELAY_ENABLED: 'false' };
  // Paseo 0.15 inspects terminal workers through Windows PowerShell. Without its
  // module search path, CIM module discovery in a fresh profile can exceed the
  // worker's 15-second readiness limit on Windows CI.
  for (const name of ['SystemRoot', 'SYSTEMROOT', 'WINDIR', 'ComSpec', 'COMSPEC', 'PATHEXT', 'OS',
    'PROCESSOR_ARCHITECTURE', 'NUMBER_OF_PROCESSORS', 'CLAUDE_CODE_GIT_BASH_PATH', 'PSModulePath'])
    if (process.env[name]) environment[name] = process.env[name];
  const providerEnv = { ...environment, CLAUDE_CONFIG_DIR: claude,
    ANTHROPIC_API_KEY: 'synthetic-loopback-only', ANTHROPIC_AUTH_TOKEN: '', CLAUDE_CODE_OAUTH_TOKEN: '',
    ANTHROPIC_BASE_URL: model.url, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    DISABLE_AUTOUPDATER: '1', DISABLE_AUTO_COMPACT: '1', ...extraProviderEnv };
  await writeFile(join(home, 'config.json'), JSON.stringify({ version: 1, pluginsEnabled: true,
    daemon: { listen: '127.0.0.1:0', relay: { enabled: false }, mcp: { enabled: false } },
    features: { dictation: { enabled: false }, voiceMode: { enabled: false }, webUi: { enabled: webUi } },
    agents: { ...recoverySettings, providers: {
      claude: { command: [binary], env: providerEnv },
      'claude-env': { extends: 'claude', label: 'Simulation explicit TTL', env: { CLAUDE_CODE_PROMPT_CACHE_TTL: '1h' } },
    } },
  }));
  // The daemon instance that is ready, if any (daemon.mjs); its client; and
  // whether a start or stop is under way.
  let daemon, client, workspace, generation = 0, busy = false;
  // The workspaces `agent()` created for a conversation of its own, by
  // conversation, and how many it created.
  const own = new Map();
  let workspaces = 0;
  // The clients connect() opened straight to the daemon, while they are open.
  const direct = new Set();
  const paseoBin = join(cliRoot, 'bin/paseo');
  // The endpoint of the instance that is ready, read when a call is made.
  const currentTarget = () => {
    if (!daemon) throw new NoDaemon();
    return daemon.target;
  };
  const daemons = daemonOwner(scope, { probe: (port, signal) => accepting(`ws://127.0.0.1:${port}/ws`, WebSocket, signal) });
  // A client of the daemon `target()` names at each lookup: a client through
  // the proxy reaches whichever daemon is ready then, while a direct client's
  // target stays the one it was made for.
  const newClient = (target, options) => new DaemonClient({ clientType: 'cli', appVersion,
    localCredential: async () => readLocalCredentialForTarget(home, target()) ?? undefined,
    webSocketFactory: (url, socketOptions) => new WebSocket(url, socketOptions?.protocols, { headers: socketOptions?.headers }),
    ...options });
  // A runner is sequential, so a start or stop that overlaps another is the caller's mistake.
  const exclusive = async step => {
    assert(!busy, 'the fixture is already starting or stopping its daemon');
    busy = true;
    try { return await step(); } finally { busy = false; }
  };
  // The plugin's log across the daemons this fixture starts, read through the running one.
  const pluginLog = launcher ? undefined : pluginLogOfRun(() => client.getPluginLogs(PLUGIN));
  // Stops a daemon this fixture spawned. A graceful stop asks through the CLI,
  // so the daemon captures running work before its children exit; signalling
  // the whole group at once would race that capture. Windows has no such
  // request and ends the tree.
  const stopSpawned = (tracked, { mode: { abrupt = false, graceful = false }, target }) => {
    if (process.platform === 'win32' || abrupt) return stopTree(run, 'fixture daemon', tracked);
    if (graceful) {
      return stopTree(run, 'fixture daemon', tracked, { graceMs: GRACEFUL_MS,
        request: () => runCommand(run, 'paseo daemon stop', process.execPath, [paseoBin, 'daemon', 'stop', '--home', home, '--timeout', String(STOP_REQUEST_MS / SECOND_MS)],
          { env: { ...environment, PASEO_LISTEN: target }, timeout: STOP_COMMAND_MS }) });
    }
    return stopTree(run, 'fixture daemon', tracked, { graceMs: TERM_GRACE_MS, request: () => {
      try { process.kill(-tracked.pid, 'SIGTERM'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
    } });
  };
  // The launch adapter of `paseo daemon run`: its stdout and stderr go to a
  // log of its own for each start, which is where it logs the port it bound.
  const spawned = logPath => ({
    name: 'paseo daemon run', log: logPath,
    // A start's log begins empty: the origin empties it before the start reads
    // anything, so a log reused from an earlier run is read from its start,
    // and a log that cannot be emptied fails the start before any old line is
    // read. The launch appends to what the origin emptied.
    logOrigin: () => {
      closeSync(openSync(logPath, 'w'));
      return 0;
    },
    async launch(ctx) {
      const log = openSync(logPath, 'a');
      try {
        await ctx.spawn('fixture daemon', process.execPath, ['--no-maglev', paseoBin, 'daemon', 'run', '--home', home],
          { env: { ...environment, ...daemonEnv }, stdio: ['ignore', log, log], windowsHide: true },
          { critical: true, stop: stopSpawned });
      } finally { closeSync(log); }
    },
  });
  async function start() {
    // Nothing starts once the run is interrupted.
    run.signal.throwIfAborted();
    const logPath = join(reportDir, `daemon-${++generation}.log`);
    const adapter = launcher ? launcher({ environment, home, logPath }) : spawned(logPath);
    daemon = await daemons.start(adapter, { readyMs: readyTimeoutMs });
    const target = daemon.target;
    client = await connected(newClient(() => target, { url: `ws://${target}/ws`, clientId: 'auto-compact-simulation',
      connectTimeoutMs: CONNECT_MS, reconnect: { enabled: false } }));
  }
  // Connects a new client, and closes it again when it could not connect.
  async function connected(candidate) {
    try { await candidate.connect(); } catch (error) {
      try { await candidate.close(); } catch (closeError) { throw failureOf([error, closeError]); }
      throw error;
    }
    return candidate;
  }
  // Closes the fixture's own client, if one is open.
  async function closeClient() {
    if (!client) return;
    const closing = client;
    client = undefined;
    await bounded('fixture client close', () => closing.close(), { ms: CLIENT_CLOSE_MS, clock: run.clock, owner: run });
  }
  // Closes the client and stops the daemon, each whatever the other did. A
  // daemon whose stop failed stays the one running, so the next stop tries
  // again what is still owned; one that has exited is stopped cleanly.
  async function stop(mode = {}) {
    const failures = [];
    try { await closeClient(); } catch (error) { failures.push(error); }
    if (daemon) {
      try {
        await daemon.stop(mode);
        daemon = undefined;
      } catch (error) { failures.push(error); }
    }
    if (failures.length > 0) throw failureOf(failures);
  }
  // A client made by connect() gives up a connection attempt after a second and retries at once at
  // first, then at most every second: the daemon is local, so a slower client only slows a scenario
  // that drops its connection, and none waits on a real network.
  const CONNECT_TIMEOUT_MS = SECOND_MS;
  // How long a turn waits for Claude's own reply through the synthetic model:
  // seconds on a loaded CI runner, so this only bounds a turn that hangs.
  const REPLY_MS = 45 * SECOND_MS;
  const RECONNECT_BASE_MS = 200;
  const RECONNECT_MAX_MS = SECOND_MS;
  const disk = suiteObserverFiles(home);
  const fixture = {
    ...disk,
    root, home, claude, binary, get client() { return client; },
    // The isolated environment the daemon and the CLI run in.
    env: environment,
    // The endpoint of the daemon that is ready, read at each call; null
    // between a stop and the next start.
    get target() { return daemon?.target ?? null; },
    // The run's clock, and what a wait during the run's work takes: the clock,
    // the run's signal, and the run as the owner its work is registered with.
    clock: run.clock,
    waits: { clock: run.clock, signal: run.signal, owner: run },
    rpc: (name, input = {}) => client.invokePluginRpc('auto-compact-for-claude', `auto-compact.${name}`, input),
    // Another client of this daemon that reconnects on its own after its
    // connection drops, as an app does. `via` routes it through a forwarding
    // proxy (proxy.mjs) at that URL, which reaches whichever daemon is ready;
    // one without `via` belongs to this daemon, and a restart refuses while it
    // is open. `capabilities` are what it tells the daemon it supports. The caller
    // closes it.
    async connect({ via, capabilities } = {}) {
      const target = currentTarget();
      const lookup = via ? () => currentTarget() : () => target;
      const candidate = newClient(lookup, { url: via ? `${via.replace(/^http/, 'ws')}/ws` : `ws://${target}/ws`,
        clientId: `auto-compact-simulation-${randomUUID()}`, connectTimeoutMs: CONNECT_TIMEOUT_MS,
        reconnect: { enabled: true, baseDelayMs: RECONNECT_BASE_MS, maxDelayMs: RECONNECT_MAX_MS },
        ...(capabilities && { capabilities }) });
      // A client through `via` is not one of this daemon's direct clients.
      if (via) return connected(candidate);
      // A direct client is counted before it connects, so a restart cannot pass
      // while one is still opening. A failed connect removes it only once its
      // close succeeds; one whose close fails stays counted.
      direct.add(candidate);
      const close = candidate.close.bind(candidate);
      candidate.close = async () => {
        await close();
        direct.delete(candidate);
      };
      return connected(candidate);
    },
    // A client that sees No project conversations, which Paseo shows only to one
    // that says it supports them, as the app does. Null on a host that does not
    // show them to plugins.
    async connectNoProject() {
      if (!isExactStableVersion(appVersion) || compareStableVersions(appVersion, '0.23.3') < 0) return null;
      return fixture.connect({ capabilities: { projectless_workspaces: true } });
    },
    // The plugin's state-changed subscription on `on` (this fixture's client by
    // default), as a screen subscribes: every event it receives, in order.
    async subscribe(input = {}, on = client) {
      const events = [];
      const subscription = on.observePluginRpc('auto-compact-for-claude', 'auto-compact.state-changed', input);
      const unsubscribe = subscription.subscribe({ snapshot() {}, update(message) {
        if (message.type === 'plugin.rpc.event') events.push(message.payload.event);
      } });
      const close = async () => { unsubscribe(); await subscription.release(); };
      try { await subscription.ready; } catch (error) {
        try { await close(); } catch (closeError) { throw failureOf([error, closeError]); }
        throw error;
      }
      return { events, close };
    },
    // The real `paseo` CLI against this isolated daemon home and the daemon
    // that is ready now.
    async paseo(...args) {
      const { stdout } = await runCommand(run, `paseo ${args[0]}`, process.execPath, [paseoBin, ...args, '--home', home],
        { env: { ...environment, PASEO_LISTEN: currentTarget() }, timeout: CLI_MS, signal: run.signal });
      return stdout;
    },
    async settings(values) {
      const current = await client.invokePluginRpc('auto-compact-for-claude', 'settings.automation.read', {});
      if (!values) return current.values;
      await client.invokePluginRpc('auto-compact-for-claude', 'settings.automation.write', {
        revision: current.revision, values: { ...current.values, ...values } });
      return { ...current.values, ...values };
    },
    // A conversation in the fixture's workspace, or, with `ownWorkspace`, in a
    // workspace of its own on a folder of its own, which a screen opens by
    // that workspace's sidebar row (`workspaceRow`).
    async agent(provider = 'claude', { ownWorkspace = false } = {}) {
      let cwd = root, workspaceId = workspace.id;
      if (ownWorkspace) {
        cwd = join(root, 'workspaces', String(++workspaces));
        await mkdir(cwd, { recursive: true });
        workspaceId = (await client.createWorkspace({ source: { kind: 'directory', path: cwd }, title: 'Auto Compact simulation' })).workspace.id;
      }
      const result = await client.createAgent({ provider, cwd, workspaceId,
        model: 'claude-sonnet-4-6[1m]', modeId: 'default', title: 'Auto Compact simulation' });
      useConversations(result.id);
      if (ownWorkspace) own.set(result.id, workspaceId);
      return result.id;
    },
    async row(id) { return (await fixture.rpc('session', { agentId: id })).row; },
    // The test ID of the sidebar row that opens conversation `id`, which
    // `agent()` created in a workspace of its own, on the daemon that is ready now.
    workspaceRow(id) {
      if (!client) throw new NoDaemon();
      const workspaceId = own.get(id);
      if (workspaceId === undefined) throw new SharedWorkspace(id);
      return workspaceRow(client.getLastServerInfoMessage(), workspaceId);
    },
    async send(id, text, options) { return client.sendMessage(id, text, options); },
    async turn(id, label) {
      const replies = await fixture.timeline(id);
      const seen = new Set(replies.filter(e => e.item.type === 'assistant_message').map(e => e.item.text));
      await fixture.send(id, label);
      // Public waitForFinish alone can report early when compaction overlaps input.
      return waitFor(async () => {
        const rows = await fixture.timeline(id);
        const own = rows.findLast(e => e.item.type === 'assistant_message' && !seen.has(e.item.text));
        const row = await fixture.row(id);
        return own && row.status !== 'busy' ? { text: own.item.text, row } : null;
      }, `native reply: ${label}`, REPLY_MS, fixture.waits);
    },
    async timeline(id) { return (await client.fetchAgentTimeline(id, { limit: 200 })).entries; },
    async refresh(id) { return (await client.fetchAgent(id)).agent; },
    // The conversation's message queue on the SDK handle Paseo gives the plugin;
    // undefined on a host without one.
    agentQueue: id => createPaseoApi(client).agents.ref(id).queue,
    // The conversation's current ledger, whole: a torn read is read again.
    ledger(id) {
      return waitFor(disk.observerFiles(id).currentLedgerOnce, `the whole ledger of ${id}`, TORN_MS,
        { retry: torn, signal: run.signal, clock: run.clock, owner: run });
    },
    async installClaudeAccounts() {
      if (!isExactStableVersion(appVersion) || compareStableVersions(appVersion, '0.23.0') < 0) return null;
      return installClaudeAccounts(root, client, model.url);
    },
    async claudeSettings(values) { await writeFile(join(claude, 'settings.json'), JSON.stringify(values)); },
    // A daemon this fixture started keeps its plugin log in memory, so its log is read
    // before it stops; a launcher's daemon is stopped by its app before this is called.
    // Nothing new starts once the run is interrupted.
    restart: (options = {}) => exclusive(async () => {
      if (direct.size > 0) throw new DirectClientOpen(direct.size);
      await pluginLog?.daemonEnding();
      await stop(options);
      await options.onStopped?.();
      await start();
    }),
    // Every entry of the plugin's log since the run started, each daemon's whole
    // (pluginLogOfRun). A launcher's app starts and stops its own daemons and keeps
    // their log itself, so a fixture with a launcher has none.
    async pluginLog() {
      if (!pluginLog) throw new PluginLogNotKept();
      return pluginLog.entries();
    },
    close: () => exclusive(stop),
  };
  // The client closes first; the daemons' own release, registered before
  // this, then stops every process a start launched, a start that failed
  // half-way included.
  scope.add('fixture client', closeClient, { ms: CLOSE_MS });
  try {
    await exclusive(start);
    await install(fixture);
    workspace = (await client.createWorkspace({ source: { kind: 'directory', path: root }, title: 'Auto Compact simulation' })).workspace;
    return fixture;
  } catch (error) {
    // The terminal worker's log explains a daemon that did not become ready; one that was never written is no log.
    const source = join(home, 'terminal-worker.log');
    let workerLog = null;
    try { workerLog = await readFile(source); } catch (readError) {
      if (readError.code !== 'ENOENT') throw failureOf([error, readError]);
    }
    if (workerLog !== null) {
      try { await writeFile(join(reportDir, 'terminal-worker.log'), workerLog); } catch (writeError) { throw failureOf([error, writeError]); }
    }
    throw error;
  }
}
