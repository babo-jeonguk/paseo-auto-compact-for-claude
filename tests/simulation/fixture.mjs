import assert from 'node:assert/strict';
import { exec, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, readFile, writeFile, rm, copyFile } from 'node:fs/promises';
import { openSync, closeSync } from 'node:fs';
import { createServer } from 'node:net';
import { createRequire } from 'node:module';
import { join, dirname, delimiter } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { PLUGIN, pluginLogOfRun } from '../e2e/common.mjs';
import { failureOf } from '../../shared/wait-all.ts';
import { hasExited, runCommand, spawnTracked, stopTree } from './process-tree.mjs';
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
const TORN_MS = 5000;
// How long npm may take to list the package's files; it downloads nothing.
const PACK_LIST_MS = 120_000;

// Stage only the shipped package files (without node_modules or test files) so
// Paseo compiles the plugin as a real user installation without devDependencies.
export async function stagePlugin(source, target) {
  // The shell resolves npm.cmd on Windows. Keep all paths out of the command.
  const { stdout } = await promisify(exec)('npm pack --dry-run --ignore-scripts --json', {
    cwd: source,
    env: { ...process.env, npm_config_cache: join(dirname(target), 'npm-cache') },
    windowsHide: true,
    timeout: PACK_LIST_MS,
  });
  const [pack] = JSON.parse(stdout);
  for (const { path } of pack.files) {
    const destination = join(target, path);
    await mkdir(dirname(destination), { recursive: true });
    await copyFile(join(source, path), destination);
  }
  return target;
}

// How long the one connection to a daemon that accepts connections may take.
const CONNECT_MS = 30_000;
// How long closing the fixture's client may take before the daemon is stopped anyway.
const CLIENT_CLOSE_MS = 15_000;
// A daemon told to end (SIGTERM to its group) exits within this, or is forced.
const TERM_GRACE_MS = 15_000;
// `paseo daemon stop --timeout 30` may take its 30 s and the CLI's own start
// and exit; the daemon then gets as long again to be seen gone.
const STOP_COMMAND_MS = 40_000;
const GRACEFUL_MS = STOP_COMMAND_MS + 30_000;
// The fixture's whole release: the client's close and the slowest stop.
const CLOSE_MS = CLIENT_CLOSE_MS + GRACEFUL_MS + 15_000;

// The socket errors of a port that is not taking connections yet: it refuses,
// or (on Windows) it accepts and then resets a connection that reaches a
// force-stopped daemon's listener while it is torn down, or a daemon still
// starting.
const NOT_LISTENING_YET = new Set(['ECONNREFUSED', 'ECONNRESET']);

// Whether the daemon at `url` takes WebSocket connections yet: null while its
// port is not taking connections or it answers the upgrade with 503, as every
// pinned Paseo does until it accepts connections. Any other answer is for the
// one real connect to judge, and any other failure is the probe's own.
export function accepting(url, WebSocket, signal) {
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
      if (NOT_LISTENING_YET.has(error.code)) settle(resolve, null);
      else settle(reject, error);
    });
  });
}

// `scope` is the run's scope the fixture registers its one release with: the
// fixture keeps which daemon is running itself, across restarts.
// `install` replaces the default checkout install, e.g. with a GitHub install through the CLI.
// `launcher` replaces `paseo daemon run`, e.g. with the desktop app that starts its own daemon.
export async function startFixture({ scope, root, plugin, cliPackage, appVersion, binary, model, reportDir, webUi = false,
  install, launcher, providerEnv: extraProviderEnv = {}, readyTimeoutMs = 90_000,
  daemonEnv = {}, recoverySettings = {} }) {
  const run = scope.run;
  const requireTools = createRequire(cliPackage);
  const cliRoot = dirname(cliPackage);
  const { DaemonClient } = await import(pathToFileURL(requireTools.resolve('@getpaseo/client/internal/daemon-client')));
  const { readLocalCredentialForTarget } = await import(pathToFileURL(requireTools.resolve('@getpaseo/server/daemon-control')));
  const { WebSocket } = requireTools('ws');
  const home = join(root, 'paseo'), user = join(root, 'user'), claude = join(root, 'claude');
  for (const path of [home, user, claude, join(user, 'AppData/Roaming'), join(user, 'AppData/Local')])
    await mkdir(path, { recursive: true });
  const port = await new Promise((resolve, reject) => {
    const probe = createServer(); probe.on('error', reject);
    probe.listen(0, '127.0.0.1', () => { const port = probe.address().port; probe.close(() => resolve(port)); });
  });
  // Whatever becomes of the daemon, its port must refuse connections once the run has ended.
  run.leaks.push({ port });
  const target = `127.0.0.1:${port}`;
  // Do not inherit real API credentials, provider settings or daemon locations.
  // Windows needs its OS environment and PATH to launch native child processes.
  const environment = { HOME: user, USERPROFILE: user, APPDATA: join(user, 'AppData/Roaming'),
    LOCALAPPDATA: join(user, 'AppData/Local'), TMPDIR: root, TMP: root, TEMP: root,
    PATH: dirname(process.execPath) + delimiter + (process.env.PATH ?? ''),
    PASEO_HOME: home, PASEO_LISTEN: target, PASEO_RELAY_ENABLED: 'false' };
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
    daemon: { listen: target, relay: { enabled: false }, mcp: { enabled: false } },
    features: { dictation: { enabled: false }, voiceMode: { enabled: false }, webUi: { enabled: webUi } },
    agents: { ...recoverySettings, providers: {
      claude: { command: [binary], env: providerEnv },
      'claude-env': { extends: 'claude', label: 'Simulation explicit TTL', env: { CLAUDE_CODE_PROMPT_CACHE_TTL: '1h' } },
    } },
  }));
  // The daemon that is running, if any, as what stops it and whether it has
  // exited; its client; and whether a start or stop is under way.
  let daemon, client, workspace, generation = 0, busy = false;
  // How each daemon this fixture spawned was stopped: what was asked, and whether it needed force.
  const stops = [];
  const paseoBin = join(cliRoot, 'bin/paseo');
  const newClient = options => new DaemonClient({ clientType: 'cli', appVersion,
    localCredential: async () => readLocalCredentialForTarget(home, target) ?? undefined,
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
  const stopSpawned = (tracked, { abrupt = false, graceful = false }) => {
    if (process.platform === 'win32' || abrupt) return stopTree(run, 'fixture daemon', tracked);
    if (graceful) {
      return stopTree(run, 'fixture daemon', tracked, { graceMs: GRACEFUL_MS,
        request: () => runCommand(run, 'paseo daemon stop', process.execPath, [paseoBin, 'daemon', 'stop', '--home', home, '--timeout', '30'],
          { env: environment, timeout: STOP_COMMAND_MS }) });
    }
    return stopTree(run, 'fixture daemon', tracked, { graceMs: TERM_GRACE_MS, request: () => {
      try { process.kill(-tracked.pid, 'SIGTERM'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
    } });
  };
  async function start() {
    // Nothing starts once the run is interrupted.
    run.signal.throwIfAborted();
    const logPath = join(reportDir, `daemon-${++generation}.log`);
    if (launcher) {
      const launched = await launcher.start({ environment, home, target, logPath });
      daemon = { exited: () => launched.exitCode !== null, stop: () => launched.stop() };
    } else {
      const log = openSync(logPath, 'w');
      try {
        const tracked = await spawnTracked(run, 'fixture daemon', process.execPath, ['--no-maglev', paseoBin, 'daemon', 'run', '--home', home],
          { env: { ...environment, ...daemonEnv }, stdio: ['ignore', log, log], windowsHide: true });
        daemon = { exited: () => hasExited(tracked.child),
          stop: mode => stopSpawned(tracked, mode) };
      } finally { closeSync(log); }
    }
    const started = daemon;
    await waitFor(({ signal }) => {
      assert(!started.exited(), 'Isolated Paseo daemon exited; inspect daemon log');
      return accepting(`ws://${target}/ws`, WebSocket, signal);
    }, 'the isolated Paseo daemon accepts connections', readyTimeoutMs, { signal: run.signal, clock: run.clock, note: run.note });
    const candidate = newClient({ url: `ws://${target}/ws`, clientId: 'auto-compact-simulation',
      connectTimeoutMs: CONNECT_MS, reconnect: { enabled: false } });
    await connected(candidate);
    client = candidate;
  }
  // Connects a new client, and closes it again when it could not connect.
  async function connected(candidate) {
    try { await candidate.connect(); } catch (error) {
      try { await candidate.close(); } catch (closeError) { throw failureOf([error, closeError]); }
      throw error;
    }
    return candidate;
  }
  // Closes the client and stops the daemon, each whatever the other did. A
  // daemon whose stop failed stays the one running, so the next stop tries it
  // again; a stop of one that has exited is clean.
  async function stop(mode = {}) {
    const failures = [];
    if (client) {
      const closing = client;
      client = undefined;
      try { await bounded('fixture client close', () => closing.close(), { ms: CLIENT_CLOSE_MS, clock: run.clock, note: run.note }); }
      catch (error) { failures.push(error); }
    }
    if (daemon) {
      try {
        const outcome = await daemon.stop(mode);
        // A launcher's app stops its own daemon and keeps that outcome itself.
        if (outcome) stops.push({ generation, ...mode, ...outcome });
        daemon = undefined;
      } catch (error) { failures.push(error); }
    }
    if (failures.length > 0) throw failureOf(failures);
  }
  // A client made by connect() gives up a connection attempt after a second and retries at once at
  // first, then at most every second: the daemon is local, so a slower client only slows a scenario
  // that drops its connection, and none waits on a real network.
  const CONNECT_TIMEOUT_MS = 1000;
  // How long a turn waits for Claude's own reply through the synthetic model:
  // seconds on a loaded CI runner, so this only bounds a turn that hangs.
  const REPLY_MS = 45_000;
  const RECONNECT_BASE_MS = 200;
  const RECONNECT_MAX_MS = 1000;
  const fixture = {
    root, home, claude, binary, target, stops, get client() { return client; },
    // The run's clock, and what a wait during the run's work takes: the clock,
    // the run's signal and where a failure it leaves behind is noted.
    clock: run.clock,
    waits: { clock: run.clock, signal: run.signal, note: run.note },
    rpc: (name, input = {}) => client.invokePluginRpc('auto-compact-for-claude', `auto-compact.${name}`, input),
    // Another client of this daemon that reconnects on its own after its
    // connection drops, as an app does. `via` routes it through a forwarding
    // proxy (proxy.mjs) at that URL. The caller closes it.
    async connect({ via } = {}) {
      return connected(newClient({ url: via ? `${via.replace(/^http/, 'ws')}/ws` : `ws://${target}/ws`,
        clientId: `auto-compact-simulation-${randomUUID()}`, connectTimeoutMs: CONNECT_TIMEOUT_MS,
        reconnect: { enabled: true, baseDelayMs: RECONNECT_BASE_MS, maxDelayMs: RECONNECT_MAX_MS } }));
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
    // The real `paseo` CLI against this isolated daemon home.
    async paseo(...args) {
      const { stdout } = await promisify(execFile)(process.execPath, [join(cliRoot, 'bin/paseo'), ...args, '--home', home],
        { env: environment, timeout: 300_000, windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
      return stdout;
    },
    async settings(values) {
      const current = await client.invokePluginRpc('auto-compact-for-claude', 'settings.automation.read', {});
      if (!values) return current.values;
      await client.invokePluginRpc('auto-compact-for-claude', 'settings.automation.write', {
        revision: current.revision, values: { ...current.values, ...values } });
      return { ...current.values, ...values };
    },
    async agent(provider = 'claude') {
      const result = await client.createAgent({ provider, cwd: root, workspaceId: workspace.id,
        model: 'claude-sonnet-4-6[1m]', modeId: 'default', title: 'Auto Compact simulation' });
      return result.id;
    },
    async row(id) { return (await fixture.rpc('session', { agentId: id })).row; },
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
    // The conversation's current ledger, whole: a torn read is read again.
    ledger(id) {
      const parent = join(home, 'plugin-data/auto-compact-for-claude/observers',
        createHash('sha256').update(id).digest('hex'));
      return waitFor(async () => {
        const manifest = JSON.parse(await readFile(join(parent, 'current.json'), 'utf8'));
        return JSON.parse(await readFile(join(parent, manifest.launchId, 'ledger.json'), 'utf8'));
      }, `the whole ledger of ${id}`, TORN_MS, { retry: torn, signal: run.signal, clock: run.clock, note: run.note });
    },
    async receipt(id, operationId) {
      const parent = join(home, 'plugin-data/auto-compact-for-claude/observers',
        createHash('sha256').update(id).digest('hex'));
      return JSON.parse(await readFile(join(parent, 'receipts', `${encodeURIComponent(operationId)}.json`), 'utf8'));
    },
    async claudeSettings(values) { await writeFile(join(claude, 'settings.json'), JSON.stringify(values)); },
    // A daemon this fixture started keeps its plugin log in memory, so its log is read
    // before it stops; a launcher's daemon is stopped by its app before this is called.
    // Nothing new starts once the run is interrupted.
    restart: (options = {}) => exclusive(async () => {
      await pluginLog?.daemonEnding();
      await stop(options);
      await options.onStopped?.();
      await start();
    }),
    // Every entry of the plugin's log since the run started, each daemon's whole
    // (pluginLogOfRun). A launcher's app starts and stops its own daemons and keeps
    // their log itself, so a fixture with a launcher has none.
    async pluginLog() {
      if (!pluginLog) throw new Error('a launcher\'s daemons log where its app keeps them, not through this fixture');
      return pluginLog.entries();
    },
    close: () => exclusive(stop),
    async remove() { await rm(root, { recursive: true, force: true, maxRetries: 12, retryDelay: 400 }); },
  };
  // Registered before the first start, so a daemon whose start fails half-way is stopped too.
  scope.add('fixture', () => fixture.close(), { ms: CLOSE_MS });
  try {
    await exclusive(start);
    if (install) await install(fixture);
    else {
      const staged = await stagePlugin(plugin, join(root, 'plugin'));
      assert.equal((await client.installDirectoryPlugin(staged)).status, 'running');
    }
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
