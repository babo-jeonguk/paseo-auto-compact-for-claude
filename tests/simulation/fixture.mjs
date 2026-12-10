import assert from 'node:assert/strict';
import { spawn, exec, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, readFile, writeFile, rm, copyFile } from 'node:fs/promises';
import { openSync, closeSync } from 'node:fs';
import { createServer } from 'node:net';
import { createRequire } from 'node:module';
import { join, dirname, delimiter } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { PLUGIN, pluginLogEntries } from '../e2e/common.mjs';

export async function waitFor(fn, label, timeout = 45_000) {
  const until = Date.now() + timeout;
  let lastError;
  while (Date.now() < until) {
    try { const result = await fn(); if (result) return result; }
    catch (error) { lastError = error; }
    await new Promise(resolve => setTimeout(resolve, 150));
  }
  throw new Error(`Timed out: ${label}${lastError ? ` (${lastError.message})` : ''}`);
}

// Stage only the shipped package files (without node_modules or test files) so
// Paseo compiles the plugin as a real user installation without devDependencies.
export async function stagePlugin(source, target) {
  // The shell resolves npm.cmd on Windows. Keep all paths out of the command.
  const { stdout } = await promisify(exec)('npm pack --dry-run --ignore-scripts --json', {
    cwd: source,
    env: { ...process.env, npm_config_cache: join(dirname(target), 'npm-cache') },
    windowsHide: true,
  });
  const [pack] = JSON.parse(stdout);
  for (const { path } of pack.files) {
    const destination = join(target, path);
    await mkdir(dirname(destination), { recursive: true });
    await copyFile(join(source, path), destination);
  }
  return target;
}

// `install` replaces the default checkout install, e.g. with a GitHub install through the CLI.
// `launcher` replaces `paseo daemon run`, e.g. with the desktop app that starts its own daemon.
export async function startFixture({ root, plugin, cliPackage, appVersion, binary, model, reportDir, webUi = false,
  install, launcher, providerEnv: extraProviderEnv = {}, readyTimeoutMs = 90_000,
  daemonEnv = {}, recoverySettings = {} }) {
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
  let daemon, client, workspace, launchError, generation = 0;
  async function start() {
    launchError = undefined;
    const logPath = join(reportDir, `daemon-${++generation}.log`);
    if (launcher) daemon = await launcher.start({ environment, home, target, logPath });
    else {
    const log = openSync(logPath, 'w');
    try {
      daemon = spawn(process.execPath, ['--no-maglev', join(cliRoot, 'bin/paseo'),
        'daemon', 'run', '--home', home], { env: { ...environment, ...daemonEnv }, stdio: ['ignore', log, log],
        detached: process.platform !== 'win32', windowsHide: true });
      daemon.on('error', error => { launchError = error; });
    } finally { closeSync(log); }
    }
    const until = Date.now() + readyTimeoutMs;
    while (Date.now() < until) {
      if (launchError) throw launchError;
      assert.equal(daemon.exitCode, null, 'Isolated Paseo daemon exited; inspect daemon log');
      const candidate = new DaemonClient({ url: `ws://${target}/ws`, clientId: 'auto-compact-simulation',
        clientType: 'cli', appVersion, connectTimeoutMs: 1000, reconnect: { enabled: false },
        localCredential: async () => readLocalCredentialForTarget(home, target) ?? undefined,
        webSocketFactory: (url, options) => new WebSocket(url, options?.protocols, { headers: options?.headers }) });
      try { await candidate.connect(); client = candidate; return; }
      catch { await candidate.close().catch(() => {}); await new Promise(resolve => setTimeout(resolve, 200)); }
    }
    throw new Error('Isolated Paseo daemon did not become ready');
  }
  async function stop({ abrupt = false, graceful = false } = {}) {
    await client?.close().catch(() => {}); client = undefined;
    if (daemon?.stop) { await daemon.stop(); daemon = undefined; return; }
    if (!daemon?.pid) return;
    const pid = daemon.pid;
    if (process.platform !== 'win32' && (abrupt || graceful)) {
      // A graceful daemon shutdown must capture running work before its children
      // exit. Signalling the whole group at once would race that capture.
      if (graceful) {
        await promisify(execFile)(process.execPath, [join(cliRoot, 'bin/paseo'),
          'daemon', 'stop', '--home', home, '--timeout', '30'],
        { env: environment, timeout: 40_000, windowsHide: true });
      } else {
        try { process.kill(-pid, 'SIGKILL'); } catch { /* already exited */ }
      }
      await waitFor(() => daemon.exitCode !== null || daemon.signalCode !== null,
        'test daemon restart shutdown', graceful ? 30_000 : 5000);
      try { process.kill(-pid, 'SIGKILL'); } catch { /* already exited */ }
      daemon = undefined;
      return;
    }
    if (process.platform === 'win32') {
      await promisify(execFile)(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32/taskkill.exe'),
        ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 15_000 }).catch(() => {});
    } else {
      try { process.kill(-pid, 'SIGTERM'); } catch { /* already exited */ }
      await waitFor(() => daemon.exitCode !== null || daemon.signalCode !== null, 'test daemon shutdown', 4000).catch(() => {});
      try { process.kill(-pid, 'SIGKILL'); } catch { /* already exited */ }
    }
    daemon = undefined;
  }
  // A client made by connect() gives up a connection attempt after a second and retries at once at
  // first, then at most every second: the daemon is local, so a slower client only slows a scenario
  // that drops its connection, and none waits on a real network.
  const CONNECT_TIMEOUT_MS = 1000;
  const RECONNECT_BASE_MS = 200;
  const RECONNECT_MAX_MS = 1000;
  const fixture = {
    root, home, claude, binary, target, get client() { return client; },
    rpc: (name, input = {}) => client.invokePluginRpc('auto-compact-for-claude', `auto-compact.${name}`, input),
    // Another client of this daemon that reconnects on its own after its
    // connection drops, as an app does. `via` routes it through a forwarding
    // proxy (proxy.mjs) at that URL. The caller closes it.
    async connect({ via } = {}) {
      const other = new DaemonClient({ url: via ? `${via.replace(/^http/, 'ws')}/ws` : `ws://${target}/ws`,
        clientId: `auto-compact-simulation-${randomUUID()}`, clientType: 'cli', appVersion, connectTimeoutMs: CONNECT_TIMEOUT_MS,
        reconnect: { enabled: true, baseDelayMs: RECONNECT_BASE_MS, maxDelayMs: RECONNECT_MAX_MS },
        localCredential: async () => readLocalCredentialForTarget(home, target) ?? undefined,
        webSocketFactory: (url, options) => new WebSocket(url, options?.protocols, { headers: options?.headers }) });
      await other.connect();
      return other;
    },
    // The plugin's state-changed subscription on `on` (this fixture's client by
    // default), as a screen subscribes: every event it receives, in order.
    async subscribe(input = {}, on = client) {
      const events = [];
      const subscription = on.observePluginRpc('auto-compact-for-claude', 'auto-compact.state-changed', input);
      const unsubscribe = subscription.subscribe({ snapshot() {}, update(message) {
        if (message.type === 'plugin.rpc.event') events.push(message.payload.event);
      } });
      await subscription.ready;
      return { events, async close() { unsubscribe(); await subscription.release(); } };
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
      }, `native reply: ${label}`);
    },
    async timeline(id) { return (await client.fetchAgentTimeline(id, { limit: 200 })).entries; },
    async refresh(id) { return (await client.fetchAgent(id)).agent; },
    async ledger(id) {
      const parent = join(home, 'plugin-data/auto-compact-for-claude/observers',
        createHash('sha256').update(id).digest('hex'));
      const manifest = JSON.parse(await readFile(join(parent, 'current.json'), 'utf8'));
      return JSON.parse(await readFile(join(parent, manifest.launchId, 'ledger.json'), 'utf8'));
    },
    async receipt(id, operationId) {
      const parent = join(home, 'plugin-data/auto-compact-for-claude/observers',
        createHash('sha256').update(id).digest('hex'));
      return JSON.parse(await readFile(join(parent, 'receipts', `${encodeURIComponent(operationId)}.json`), 'utf8'));
    },
    async claudeSettings(values) { await writeFile(join(claude, 'settings.json'), JSON.stringify(values)); },
    async restart(options) { await stop(options); await options?.onStopped?.(); await start(); },
    // Every entry of the plugin's log since the run started, in order. Paseo keeps a
    // plugin's log in its daemon's memory, as a bounded tail a new daemon starts empty, so
    // the daemons this run stopped are read from their log files and the running one from
    // its tail. Each daemon numbers its entries from one, so an entry missing from either
    // fails the read.
    async pluginLog() {
      const daemons = [];
      for (let earlier = 1; earlier < generation; earlier++)
        daemons.push(pluginLogEntries(await readFile(join(reportDir, `daemon-${earlier}.log`), 'utf8')));
      daemons.push(await client.getPluginLogs(PLUGIN));
      for (const [index, entries] of daemons.entries())
        assert.deepEqual(entries.map(entry => entry.sequence), entries.map((_, position) => position + 1),
          `daemon ${index + 1} kept every plugin log entry`);
      return daemons.flat();
    },
    async close() { await stop(); },
    async remove() { await rm(root, { recursive: true, force: true, maxRetries: 12, retryDelay: 400 }); },
  };
  try {
    await start();
    if (install) await install(fixture);
    else {
      const staged = await stagePlugin(plugin, join(root, 'plugin'));
      assert.equal((await client.installDirectoryPlugin(staged)).status, 'running');
    }
    workspace = (await client.createWorkspace({ source: { kind: 'directory', path: root }, title: 'Auto Compact simulation' })).workspace;
    return fixture;
  } catch (error) {
    await stop();
    await copyFile(join(home, 'terminal-worker.log'), join(reportDir, 'terminal-worker.log'))
      .catch(copyError => { if (copyError.code !== 'ENOENT') console.error('Cannot collect terminal worker log:', copyError.message); });
    throw error;
  }
}
