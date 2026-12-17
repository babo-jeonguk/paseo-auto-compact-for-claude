// Desktop app E2E. The released Paseo desktop app (Electron) starts its own daemon in an isolated
// home, so the plugin's server code runs on the app's Electron runtime. The plugin is installed from
// GitHub and driven in the app window through the Chrome DevTools protocol. Simulated: model
// responses only (tests/simulation/model.mjs); other Claude traffic goes to a refusing proxy.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer as createNetServer } from 'node:net';
import { createRequire } from 'node:module';
import { access, mkdir, mkdtemp, readFile, readdir, readlink, writeFile } from 'node:fs/promises';
import { closeSync, openSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { tmpdir, release } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { startFixture, waitFor } from '../simulation/fixture.mjs';
import { startModel } from '../simulation/model.mjs';
import { withUiSession } from '../simulation/ui.mjs';
import { hasExited, pidAlive as alive, spawnTracked, stopPid, stopTree } from '../simulation/process-tree.mjs';
import { realClock } from '../simulation/real-clock.mjs';
import { TimedOut, bounded, runProcess } from '../simulation/scope.mjs';
import { failureOf } from '../../shared/wait-all.ts';
import { checkPluginReports, cliPackagePath, installedPlugin, parseOptions, pluginStderr as stderrOf, publishReport, refusingProxy,
  remoteRevision, revisionOf, runChecks, SOURCE as DEFAULT_SOURCE } from './common.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const simulation = resolve(here, '../simulation');
const isWin = process.platform === 'win32';
const run = promisify(execFile);
const arg = parseOptions('desktop.mjs', [['--paseo', '0.16.2'], ['--to', 'main'], ['--app', ''],
  ['--source', DEFAULT_SOURCE], ['--expect-platform', process.platform],
  ['--claude', ''], ['--tools', simulation], ['--report-dir', join(resolve(here, '../..'), 'test-results', 'e2e')]],
  [['--app', 'the extracted Paseo desktop app of the same version']]);
const [TO, SOURCE, PASEO] = [arg('--to'), arg('--source'), arg('--paseo')];
const appDir = resolve(arg('--app'));
// The Linux launcher script is what users run; it chooses sandboxing and execs Paseo.bin.
const appExecutable = join(appDir, isWin ? 'Paseo.exe' : 'Paseo');

const reportDir = join(resolve(arg('--report-dir')), `desktop-${process.platform}-paseo-${PASEO}`);
await mkdir(reportDir, { recursive: true });
const root = await mkdtemp(join(tmpdir(), 'Auto Compact desktop 한글 '));
// The run's clock: every wait, stamp and duration of this run reads it.
const clock = realClock;
// How long a check waits for one step of the daemon, the app or the plugin
// when the step names no limit of its own: seconds on a loaded runner, so this
// only bounds a step that hangs.
const STEP_MS = 45_000;
const report = { startedAt: new Date(clock.wallNow()).toISOString(), result: 'running', platform: process.platform, arch: process.arch,
  osRelease: release(), node: process.version, to: TO, source: SOURCE, app: appDir, checks: [], appStartupRetries: [],
  model: 'synthetic-loopback; no paid model requests', root };
const checks = [];
const check = (name, fn) => checks.push({ name, run: fn });
let fixture, model, appProxy, playwright, desktop;

// ---- desktop app ----------------------------------------------------------------------------------
const freePort = () => new Promise(done => { const s = createNetServer().listen(0, '127.0.0.1', () => {
  const port = s.address().port; s.close(() => done(port)); }); });
const pidFile = () => join(fixture?.home ?? join(root, 'paseo'), 'paseo.pid');
const daemonInstance = async () => JSON.parse(await readFile(pidFile(), 'utf8'));
// How long a question to the OS about one process may take.
const INSPECT_MS = 10_000;
// How long the app may take to quit once its window has closed.
const APP_QUIT_MS = 60_000;
// How long the window may take to answer a request over DevTools, and the DevTools connection to close.
const CONNECTION_CLOSE_MS = 30_000;
// Asks the app's daemon to end, with what it started: the process tree on Windows, its
// process group elsewhere, or the process alone when it leads no group. A daemon that has
// already gone has nothing to ask.
async function endDaemon(pid) {
  if (isWin) {
    try {
      await run(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32/taskkill.exe'), ['/PID', String(pid), '/T', '/F'],
        { windowsHide: true, timeout: INSPECT_MS });
    } catch (error) {
      // taskkill exits with a code when the daemon went before it; a taskkill that was cut or could not run is a failure.
      if (typeof error.code !== 'number' || error.killed || alive(pid)) throw error;
    }
    return;
  }
  for (const target of [-pid, pid]) {
    try { process.kill(target, 'SIGTERM'); return; } catch (error) { if (error.code !== 'ESRCH') throw error; }
  }
}
async function executableOf(pid) {
  if (!isWin) return readlink(`/proc/${pid}/exe`);
  const { stdout } = await run('powershell.exe', ['-NoProfile', '-Command',
    `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").ExecutablePath`], { windowsHide: true, timeout: INSPECT_MS });
  return stdout.trim();
}
// Whether a file belongs to the app under test.
const underApp = path => path.startsWith(appDir + sep);
// Whether `pid` is still the app's own daemon: alive, and running from the app's directory.
// A pid that has gone, or that another program has since taken, is not, and is left alone.
async function ownDaemon(pid) {
  // Windows answers with no path for a pid that has gone; there a query that fails could not run.
  if (isWin) return underApp(await executableOf(pid));
  try { return underApp(await executableOf(pid)); } catch (error) {
    // The pid went before the question reached it.
    if (error.code === 'ENOENT' || error.code === 'ESRCH') return false;
    throw error;
  }
}
// Slow isolated hosts can take several minutes to boot Electron and its daemon.
const APP_STARTUP_TIMEOUT_MS = 240_000;

function createDesktop(scope) {
  let app, browser, page, environment, logPath, launches = 0;
  // A wait while the app starts, before the fixture exists: the run's clock and signal.
  const waits = { clock: scope.run.clock, signal: scope.run.signal, note: scope.run.note };
  // A step that stops the app takes no signal: an interrupt never cuts it.
  const stopping = { clock: scope.run.clock, note: scope.run.note };
  // Every app this run started, for the run's end to sweep.
  const launched = [];
  async function openApp() {
    // The app reads PATH from an interactive login shell. Ubuntu's update-motd.sh then runs an
    // unquoted `touch $HOME/.motd_shown`, which splits this spaced home into stray files.
    // .hushlogin is the documented opt-out, and the script tests it with quotes.
    await writeFile(join(environment.HOME, '.hushlogin'), '');
    const cdp = await freePort();
    // The app checks for and downloads its own updates. Its Chromium network goes to a refusing
    // proxy so the version under test stays put; the daemon keeps direct access for the GitHub install.
    const env = { ...environment, PASEO_ELECTRON_USER_DATA_DIR: join(root, 'electron'),
      // English UI keeps Paseo's own strings stable for the selectors below.
      PASEO_ELECTRON_FLAGS: `--proxy-server=http://127.0.0.1:${appProxy.port} --proxy-bypass-list=localhost;127.0.0.1;[::1] --lang=en-US` };
    for (const name of ['DISPLAY', 'XAUTHORITY', 'WAYLAND_DISPLAY', 'XDG_RUNTIME_DIR', 'USERNAME', 'COMPUTERNAME', 'SystemDrive'])
      if (process.env[name]) env[name] = process.env[name];
    const log = openSync(logPath.replace(/\.log$/, `-app-${++launches}.log`), 'w');
    try {
      // Playwright's _electron.launch adds --inspect, which the app's CLI passthrough rejects;
      // --remote-debugging-port is one of the switches it ignores.
      app = await spawnTracked(scope.run, 'desktop app', appExecutable, ['--no-sandbox', `--remote-debugging-port=${cdp}`],
        { env, stdio: ['ignore', log, log], cwd: root });
      launched.push(app);
    } finally { closeSync(log); }
    // While the app is running, any failure to attach means its DevTools port is not up yet; the
    // wait's limit carries the last one. Once the app has exited, the failure is the answer.
    const starting = app;
    const running = () => !hasExited(starting.child);
    browser = await waitFor(() => {
      assert(running(), 'the desktop app exited while starting; see its app log');
      return playwright.chromium.connectOverCDP(`http://127.0.0.1:${cdp}`);
    }, 'desktop app DevTools', 120_000, { ...waits, retry: running });
    page = await waitFor(() => browser.contexts().flatMap(c => c.pages()).find(p => p.url().startsWith('paseo://')),
      'desktop app window', 120_000, waits);
    await page.waitForLoadState('domcontentloaded');
    await withUiSession(page, appReady);
  }
  // The app waits 30 seconds for the daemon it starts, then shows a startup error with Retry while
  // that daemon is still starting. A slow host reaches it; retry as a user would, and record it.
  async function appReady(activePage) {
    for (let attempt = 1; attempt <= 3; attempt++) {
      const ready = activePage.getByText('New workspace', { exact: true }).first();
      const error = activePage.getByText(/did not return a server id|Failed to start|failed to start/i).first();
      // One combined wait: two separate waits would leave the losing one polling in the
      // background, where it races with Playwright's addLocatorHandler checkpoint on later actions.
      await ready.or(error).first().waitFor({ timeout: APP_STARTUP_TIMEOUT_MS });
      if (await ready.isVisible()) return;
      const message = (await activePage.locator('body').innerText()).split('\n').find(line => /server id|start/i.test(line));
      const retry = { launch: launches, attempt, message, at: new Date(clock.wallNow()).toISOString() };
      report.appStartupRetries.push(retry);
      // The screenshot explains the retry; without one the retry still goes ahead.
      try { await activePage.screenshot({ path: join(reportDir, `startup-error-${launches}-${attempt}.png`) }); }
      catch (screenshotError) { retry.screenshotError = String(screenshotError); }
      await activePage.getByText('Retry', { exact: true }).click();
      // The old error stays rendered for a moment; without this the next round
      // counts it again and the three retries are spent within a second. An error
      // still shown after the wait is counted by the next round.
      try { await error.waitFor({ state: 'hidden', timeout: 60_000 }); }
      catch (waitError) { if (!(waitError instanceof playwright.errors.TimeoutError)) throw waitError; }
    }
    throw new Error('The desktop app did not become ready after three retries');
  }
  // Closes the window the way a user does, so the app runs its own quit lifecycle, and says
  // whether it quit by itself. An app that did not is stopped as a process tree. An app that
  // quit keeps its process group until the run's end (`shutdown`), so its own daemon stops by itself.
  async function closeApp() {
    const closing = app, window = page, connection = browser;
    app = browser = page = undefined;
    if (!closing) return true;
    const failures = [];
    let graceful = false;
    if (window) {
      const limit = new TimedOut('app quit after its window closed', APP_QUIT_MS);
      try {
        // The close runs after the call has answered, so the call does not end with its own page.
        // A window that does not answer is not waited for: the app is then stopped as a process tree.
        await bounded('window close request', () => window.evaluate(() => { setTimeout(() => window.close(), 0); }), { ...stopping, ms: CONNECTION_CLOSE_MS });
        await bounded('app quit after its window closed', () => closing.exited, { ...stopping, ms: APP_QUIT_MS, deadline: limit });
        graceful = true;
      } catch (error) { if (error !== limit) failures.push(error); }
    }
    try {
      if (connection?.isConnected()) await bounded('DevTools connection close', () => connection.close(), { ...stopping, ms: CONNECTION_CLOSE_MS });
    } catch (error) { failures.push(error); }
    if (!graceful) {
      try { await stopTree(scope.run, 'desktop app', closing); } catch (error) { failures.push(error); }
    }
    if (failures.length > 0) throw failureOf(failures);
    return graceful;
  }
  // The app and the daemon it started. Also the run's own release, for a startup that
  // failed before the fixture had the app; with nothing left to stop it does nothing.
  async function stopAll() {
    const failures = [];
    let daemon = null;
    try { daemon = await daemonInstance(); } catch (error) { if (error.code !== 'ENOENT') failures.push(error); }
    try { await closeApp(); } catch (error) { failures.push(error); }
    // Whatever any app of this run left in its process group ends here, also one whose stop failed earlier.
    for (const started of [...launched]) {
      try {
        await stopTree(scope.run, 'desktop app', started);
        launched.splice(launched.indexOf(started), 1);
      } catch (error) { failures.push(error); }
    }
    if (daemon?.pid) {
      // Asked and forced only while the pid is still the app's own daemon, not a process that took its number.
      try {
        report.daemonStop = await stopPid(scope.run, 'desktop daemon', daemon.pid, { graceMs: 15_000,
          owned: () => ownDaemon(daemon.pid), request: () => endDaemon(daemon.pid) });
      } catch (error) { failures.push(error); }
    }
    if (failures.length > 0) throw failureOf(failures);
  }
  // One shutdown at a time: the fixture's release and the run's own both ask for it, and the
  // second joins a first that is still running and gets its outcome.
  let ending = null;
  function shutdown() {
    ending ??= (async () => { try { await stopAll(); } finally { ending = null; } })();
    return ending;
  }
  return {
    run: fn => {
      assert(page, 'desktop app window is not open');
      return withUiSession(page, fn);
    },
    // What the window shows, when there is a window.
    async screenshot(path) { if (page) await page.screenshot({ path }); },
    openApp, closeApp, shutdown,
    async start(context) {
      ({ environment, logPath } = context);
      await openApp();
      return {
        get exitCode() { return null; },
        stop: shutdown,
      };
    },
  };
}
const shot = (page, name) => page.screenshot({ path: join(reportDir, `${name}.png`) });
const openConversation = async (page) => {
  // Paseo 0.16 opens a first-run setup dialog over a fresh profile; it intercepts every click.
  const skip = page.getByText('Skip setup', { exact: true });
  if (await skip.isVisible()) await skip.click();
  await page.getByText('Auto Compact simulation', { exact: true }).first().click({ timeout: 60_000 });
};
const pluginStderr = () => stderrOf(join(fixture.home, 'daemon.log'));

// ---- checks -------------------------------------------------------------------------------------
const state = {};
check('the desktop app starts its own daemon on its Electron runtime in an isolated home', async () => {
  const instance = await daemonInstance();
  assert.equal(instance.desktopManaged, true, JSON.stringify(instance));
  report.daemonExecutable = await executableOf(instance.pid);
  assert.match(report.daemonExecutable, isWin ? /Paseo\.exe$/i : /Paseo\.bin$/, 'daemon must run on the app runtime');
  assert(underApp(report.daemonExecutable), `daemon runs from ${report.daemonExecutable}`);
  const status = JSON.parse(await fixture.paseo('daemon', 'status', '--json'));
  report.daemonVersion = JSON.stringify(status).match(/"daemonVersion":"([^"]+)"/)?.[1] ?? null;
  assert.equal(report.daemonVersion, PASEO, 'the desktop app must match the requested Paseo version');
});
check(`the plugin installs from GitHub at ${TO} into the desktop daemon`, async () => {
  const info = await installedPlugin(fixture);
  assert.equal(info.status, 'running', JSON.stringify(info));
  report.revision = revisionOf(info);
  const expected = await remoteRevision(SOURCE, TO);
  if (expected) assert.equal(report.revision, expected);
  // Paseo 0.16's app loads plugin client bundles when the window loads, so a plugin installed
  // through the CLI while the window is open shows no UI until it reloads. Earlier apps load it live.
  await desktop.run(page => page.reload());
});
check('a conversation started by the desktop daemon loads the observer and earns a 55-minute reservation', async () => {
  state.id = await fixture.agent();
  await fixture.turn(state.id, 'DESKTOP_READY: reply without tools.');
  const row = await waitFor(async () => { const r = await fixture.row(state.id);
    return r.status === 'scheduled' && r.cache?.source === 'transcript' ? r : null; }, 'desktop reservation', STEP_MS, fixture.waits);
  assert(row.dueAt > clock.wallNow() + 54 * 60_000 && row.dueAt < clock.wallNow() + 56 * 60_000);
  state.sessionId = (await fixture.refresh(state.id)).persistence.sessionId;
});
check('Skip and Undo in the desktop window update the daemon', () => desktop.run(async (page) => {
  await openConversation(page);
  await page.getByText('Compact 55m', { exact: true }).first().click({ timeout: 60_000 });
  await page.getByText('Skip this time', { exact: true }).click();
  await page.getByText('Undo skip', { exact: true }).waitFor();
  assert.equal((await fixture.row(state.id)).status, 'skipped');
  await shot(page, 'skipped');
  await page.getByText('Undo skip', { exact: true }).click();
  await waitFor(async () => (await fixture.row(state.id)).status === 'scheduled', 'desktop undo', STEP_MS, fixture.waits);
}));
check('confirmed Compact now in the desktop window compacts once in the same session', () => desktop.run(async (page) => {
  const requests = model.count;
  await page.getByText('Compact now', { exact: true }).click();
  await page.getByText('Confirm compact', { exact: true }).click();
  const row = await waitFor(async () => { const r = await fixture.row(state.id);
    return r.status === 'completed' && r.latestOperation?.state === 'succeeded' ? r : null; }, 'desktop compaction', 90_000, fixture.waits);
  state.operation = row.latestOperation;
  assert.equal(model.count, requests + 1);
  assert.equal((await fixture.refresh(state.id)).persistence.sessionId, state.sessionId);
  const boundaries = (await fixture.timeline(state.id)).filter(e => e.item.type === 'compaction' && e.item.status === 'completed');
  assert.equal(boundaries.length, 1);
}));
const lastResultVisible = async (page, name) => {
  await openConversation(page);
  await page.getByText('Context manually compacted', { exact: true }).waitFor({ timeout: 60_000 });
  await page.getByText('Compact on', { exact: true }).first().click({ timeout: 60_000 });
  await page.getByText(/^Last compaction:/).waitFor({ timeout: 60_000 });
  const body = await page.locator('body').innerText();
  assert.doesNotMatch(body, /Request status unconfirmed|compaction failed/i);
  await shot(page, name);
};
check('the desktop window shows the last compaction after reload', () => desktop.run(async (page) => {
  await page.reload({ waitUntil: 'domcontentloaded' });
  await lastResultVisible(page, 'after-reload');
}));
check('closing the window quits the app and its daemon; reopening restores the last result without resending', async () => {
  const before = await daemonInstance(), requests = model.count;
  assert(await desktop.closeApp(), 'the app quits when its window closes');
  // Default desktop setting: a desktop-managed daemon stops with the app (keepRunningAfterQuit off).
  await waitFor(() => !alive(before.pid), 'desktop daemon stopping with the app', 60_000, fixture.waits);
  await fixture.restart();
  const after = await daemonInstance();
  assert.notEqual(after.pid, before.pid); assert.equal(after.desktopManaged, true);
  await desktop.run(page => lastResultVisible(page, 'after-app-restart'));
  assert.deepEqual((await fixture.rpc('operation', { operationId: state.operation.id })).operation, state.operation);
  assert.equal(model.count, requests, 'restarting the app and daemon sends nothing');
});
check('the app downloaded no update of itself', async () => {
  // electron-updater caches downloads under the user's cache directory.
  const cache = isWin ? join(root, 'user', 'AppData', 'Local') : join(root, 'user', '.cache');
  // An app that cached nothing has no cache directory; a failure below an existing one is a failure.
  let cached = true;
  try { await access(cache); } catch (error) { if (error.code !== 'ENOENT') throw error; cached = false; }
  const entries = cached ? await readdir(cache, { recursive: true }) : [];
  report.appUpdateFiles = entries.filter(name => /getpaseodesktop-updater/.test(name) && /\.(exe|AppImage|deb|rpm|zip)$/i.test(name));
  assert.deepEqual(report.appUpdateFiles, []);
});
check('daemon log has no plugin errors', async () => {
  checkPluginReports(await pluginStderr(), [], report);
});

// ---- run ----------------------------------------------------------------------------------------
await runProcess(async scope => {
  assert(Number(process.versions.node.split('.')[0]) >= 24, 'Use Node 24 or later');
  assert.equal(process.platform, arg('--expect-platform'), 'Native OS mismatch: run this using that OS\'s Node executable');
  assert(isWin || process.env.DISPLAY || process.env.WAYLAND_DISPLAY, 'No display: run under xvfb-run on Linux (see README.md)');
  await access(appExecutable);
  const tools = createRequire(join(resolve(arg('--tools')), 'package.json'));
  const loaded = await import(pathToFileURL(tools.resolve('playwright-core')));
  playwright = loaded.chromium ? loaded : loaded.default;
  const cliPackage = cliPackagePath(tools, PASEO);
  report.paseo = JSON.parse(await readFile(cliPackage, 'utf8')).version;
  assert.equal(report.paseo, PASEO);
  const runtime = JSON.parse((await run(join(appDir, isWin ? 'Paseo.exe' : 'Paseo.bin'), ['-e',
    'console.log(JSON.stringify({ electron: process.versions.electron, node: process.versions.node }))'],
    { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, timeout: 60_000 })).stdout);
  report.electron = runtime.electron; report.electronNode = runtime.node;
  let binary = arg('--claude');
  if (!binary) binary = join(dirname(tools.resolve(`@anthropic-ai/claude-code-${process.platform}-${process.arch}/package.json`)),
    isWin ? 'claude.exe' : 'claude');
  await access(binary);
  report.claude = (await run(binary, ['--version'], { timeout: 30_000, windowsHide: true })).stdout.trim();
  report.playwright = JSON.parse(await readFile(tools.resolve('playwright-core/package.json'), 'utf8')).version;
  console.log(`Desktop E2E ${process.platform}/${process.arch}; Paseo ${PASEO} app (Electron ${report.electron}, Node ${report.electronNode}); Claude ${report.claude}; ${TO}`);

  report.blocked = []; report.appBlocked = [];
  const proxy = await scope.use('refusing proxy', () => refusingProxy(report.blocked), started => started.close());
  appProxy = await scope.use('refusing app proxy', () => refusingProxy(report.appBlocked), started => started.close());
  model = await scope.use('model', () => startModel({ clock }), started => started.close());
  desktop = createDesktop(scope);
  // Released after the fixture, which stops the app it started; this covers a startup that failed before that.
  scope.add('desktop app', () => desktop.shutdown(), { ms: 150_000 });
  fixture = await startFixture({ scope, root, plugin: null, cliPackage, appVersion: report.paseo, binary, model, reportDir,
    readyTimeoutMs: APP_STARTUP_TIMEOUT_MS, launcher: desktop, providerEnv: proxy.env,
    install: async f => { await f.paseo('plugin', 'install', SOURCE, '--ref', TO, '--json'); } });
  // What the window showed when a check failed.
  await runChecks(checks, report, scope, { diagnose: () => desktop.screenshot(join(reportDir, 'failure.png')) });
}, {
  clock,
  // The temporary root goes only after a run with no failure; a failed run keeps it for inspection.
  retention: async () => { await fixture.remove(); delete report.root; },
  publish(outcome) {
    publishReport(report, checks, outcome, { clock, reportDir, model,
      refused: `${report.blocked?.length ?? 0} refused Claude and ${report.appBlocked?.length ?? 0} refused app connections` });
  },
});
