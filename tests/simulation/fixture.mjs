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
import { PLUGIN, pluginLogOfRun } from '../e2e/common.mjs';
import { ScopeClosed, TimedOut, isExpectedStop } from './scope.mjs';

// The polling wait failed to see its condition before its deadline.
export class WaitTimedOut extends Error {
  name = 'WaitTimedOut';

  // `label` names the condition, `timeout` the limit, and `cause` the last
  // failure the caller asked to retry, when there was one.
  constructor(label, timeout, cause) {
    super(`Timed out: ${label} after ${timeout} ms`);
    this.label = label;
    this.timeout = timeout;
    this.cause = cause;
  }
}

// A delay on the injected timers that can be cancelled when an abort cuts it
// short, so no timer is left armed after the wait ends.
function delay(ms, timers) {
  let handle;
  const promise = new Promise(resolve => { handle = timers.setTimeout(resolve, ms); });
  return { promise, cancel: () => timers.clearTimeout(handle) };
}

// Bounds an attempt without a run to own it: at `ms` it aborts the attempt and
// prints the attempt's later failure, which would otherwise be unobserved; an
// attempt that stops on that abort is not a failure.
function boundedAttempt(attempt, label, ms, timers, controller) {
  return new Promise((resolve, reject) => {
    let done = false;
    const timer = timers.setTimeout(() => {
      if (done) return;
      done = true;
      const deadline = new TimedOut(label, ms);
      controller.abort(deadline);
      attempt.catch(error => {
        if (isExpectedStop(error)) return;
        globalThis.process.exitCode = 1;
        globalThis.process.stderr.write(`${error?.stack ?? String(error)}\n`);
      });
      reject(deadline);
    }, ms);
    attempt.then(
      value => {
        if (done) return;
        done = true;
        timers.clearTimeout(timer);
        resolve(value);
      },
      error => {
        if (done) return;
        done = true;
        timers.clearTimeout(timer);
        reject(error);
      },
    );
  });
}

// Polls `fn` until it returns a truthy value, its deadline passes, or the
// scope's foreground signal aborts; `fn` gets a signal aborted at the deadline
// or the abort, and a failure is retried only when `retry` names it.
export function waitFor(fn, label, timeout = 45_000, { retry, scope, timers = globalThis } = {}) {
  const controller = new AbortController();
  const signal = controller.signal;
  // The wall-free clock the deadline is measured on, so a fake advances it.
  const clock = typeof timers.now === 'function' ? () => timers.now() : () => Date.now();
  return (async () => {
    const deadlineAt = clock() + timeout;
    let lastRetried;
    let abortedResolve;
    const aborted = new Promise(resolve => { abortedResolve = resolve; });
    let onScopeAbort;
    if (scope?.signal) {
      // The abort carries why, so an attempt honouring it stops with that reason.
      onScopeAbort = () => { controller.abort(new ScopeClosed(scope, label)); abortedResolve(); };
      if (scope.signal.aborted) onScopeAbort();
      else scope.signal.addEventListener('abort', onScopeAbort, { once: true });
    }
    try {
      while (true) {
        if (scope?.signal?.aborted) throw new ScopeClosed(scope, label);
        const remaining = deadlineAt - clock();
        if (remaining <= 0) throw new WaitTimedOut(label, timeout, lastRetried);
        const attempt = Promise.resolve().then(() => fn({ signal }));
        let value;
        let retried = false;
        try {
          // Under a scope the attempt runs through own, so an in-time failure
          // reaches this wait while one after the deadline stays owned by the
          // run; own's TimedOut is this wait's deadline. The abort race ends a
          // wait the scope left behind even though its taken attempt keeps its
          // own deadline.
          value = scope
            ? await Promise.race([
              scope.own(label, attempt, {
                ms: remaining,
                foreground: true,
                onTimeout: () => controller.abort(new TimedOut(label, remaining)),
              }),
              aborted.then(() => { throw new ScopeClosed(scope, label); }),
            ])
            : await boundedAttempt(attempt, label, remaining, timers, controller);
        } catch (error) {
          if (error instanceof TimedOut) throw new WaitTimedOut(label, timeout, lastRetried);
          if (error instanceof ScopeClosed) throw error;
          if (retry && retry(error)) {
            lastRetried = error;
            retried = true;
          } else {
            throw error;
          }
        }
        if (!retried && value) return value;
        // The pause is capped by the deadline and cut short by the abort, so
        // the wait ends on time even between attempts.
        const pause = Math.min(150, Math.max(0, deadlineAt - clock()));
        if (pause > 0) {
          const wait = delay(pause, timers);
          try {
            await Promise.race([wait.promise, aborted]);
          } finally {
            wait.cancel();
          }
        }
      }
    } finally {
      if (scope?.signal && onScopeAbort) scope.signal.removeEventListener('abort', onScopeAbort);
    }
  })();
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
  // The plugin's log across the daemons this fixture starts, read through the running one.
  const pluginLog = launcher ? undefined : pluginLogOfRun(() => client.getPluginLogs(PLUGIN));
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
    // A daemon this fixture started keeps its plugin log in memory, so its log is read
    // before it stops; a launcher's daemon is stopped by its app before this is called.
    async restart(options) {
      await pluginLog?.daemonEnding();
      await stop(options); await options?.onStopped?.(); await start();
    },
    // Every entry of the plugin's log since the run started, each daemon's whole
    // (pluginLogOfRun). A launcher's app starts and stops its own daemons and keeps
    // their log itself, so a fixture with a launcher has none.
    async pluginLog() {
      if (!pluginLog) throw new Error('a launcher\'s daemons log where its app keeps them, not through this fixture');
      return pluginLog.entries();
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
