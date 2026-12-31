// Desktop app E2E. The released Paseo desktop app (Electron) starts its own daemon in an isolated
// home, so the plugin's server code runs on the app's Electron runtime. The plugin is installed from
// GitHub and driven in the app window through the Chrome DevTools protocol. Simulated: model
// responses only (tests/simulation/model.mjs); other Claude traffic goes to a refusing proxy.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { access, readFile, readdir, readlink, rm, writeFile } from 'node:fs/promises';
import { closeSync, openSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { notYetWritten, startFixture, waitFor } from '../simulation/fixture.mjs';
import { startModel } from '../simulation/model.mjs';
import { assertSingleNativeCompaction } from '../simulation/native-compaction-evidence.mjs';
import { withUiSession } from '../simulation/ui.mjs';
import { exitedOnItsOwn, hasExited, pidAlive as alive, runCommand, stopTree } from '../simulation/process-tree.mjs';
import { pluginSources } from '../simulation/plugin-sources.mjs';
import { realClock } from '../simulation/real-clock.mjs';
import { TimedOut, bounded } from '../simulation/scope.mjs';
import { runChecks } from '../simulation/checks.mjs';
import { resolveClaude, resolveCli } from '../simulation/execution.mjs';
import { failureOf } from '../../shared/wait-all.ts';
import { MINUTE_MS, SECOND_MS } from '../../shared/units.ts';
import { CONTROL_IDS, PILL_TITLE } from '../../client/conversation/controls.ts';
import { checkPluginReports, installedPlugin, parseOptions, PLUGIN, refusingProxy, revisionOf,
  SOURCE as DEFAULT_SOURCE, stderrOf } from './common.mjs';
import { profileState, rendererEvidence, sameId, unread, windowState } from './desktop-evidence.mjs';
import { desktopLog } from './desktop-log.mjs';
import { awaitDesktopReady, desktopScreen } from './desktop-start.mjs';
import { checkInstalledRevision } from './revision.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const simulation = resolve(here, '../simulation');
const isWin = process.platform === 'win32';
const arg = parseOptions('desktop.mjs', [['--paseo', '0.16.2'], ['--to', 'main'], ['--app', ''],
  ['--source', DEFAULT_SOURCE], ['--expect-platform', process.platform],
  ['--claude', ''], ['--tools', simulation], ['--report-dir', join(resolve(here, '../..'), 'test-results', 'e2e')]],
  [['--app', 'the extracted Paseo desktop app of the same version']]);
const [TO, SOURCE, PASEO] = [arg('--to'), arg('--source'), arg('--paseo')];
const appDir = resolve(arg('--app'));
// The Linux launcher script is what users run; it chooses sandboxing and execs Paseo.bin.
const appExecutable = join(appDir, isWin ? 'Paseo.exe' : 'Paseo');

const reportDir = join(resolve(arg('--report-dir')), `desktop-${process.platform}-paseo-${PASEO}`);
// The run's clock: every wait, stamp and duration of this run reads it.
const clock = realClock;
// How long a check waits for one step of the daemon, the app or the plugin
// when the step names no limit of its own: seconds on a loaded runner, so this
// only bounds a step that hangs.
const STEP_MS = 45 * SECOND_MS;
// How long the window may take for one action or one element it waits for.
const UI_MS = MINUTE_MS;
// How long a native compaction may take from its request to its recorded
// outcome: Claude's compaction request, its summary turn and the plugin's
// settle, on a loaded runner.
const COMPACTION_MS = 2 * MINUTE_MS;
// How long the app's runtime may take to report its versions.
const RUNTIME_QUERY_MS = MINUTE_MS;
// The runner's own report fields, filled as the run learns them.
const extra = { to: TO, source: SOURCE, app: appDir, revisionChecks: {}, appStartupRetries: [], blocked: [], appBlocked: [],
  // What the window, the profile and the daemon showed at each step, passing or not (`observe`).
  observations: [],
  model: 'synthetic-loopback; no paid model requests', requests: [] };
const checks = [];
const check = (name, fn) => checks.push({ name, run: fn });
// What setup starts, which the checks use: the run, its temporary root, and the app's parts.
let harness, root, fixture, model, appProxy, playwright, desktop, pluginLog;

// ---- desktop app ----------------------------------------------------------------------------------
const pidFile = () => join(fixture?.home ?? join(root, 'paseo'), 'paseo.pid');
const daemonInstance = async () => JSON.parse(await readFile(pidFile(), 'utf8'));
// How long a question to the OS about one process may take.
const INSPECT_MS = 10 * SECOND_MS;
// How long one look at the window, the profile or the daemon may take for the report.
const OBSERVE_MS = 10 * SECOND_MS;
// How long the app may take to quit once its window has closed.
const APP_QUIT_MS = MINUTE_MS;
// How long the window may take to answer a request over DevTools, and the DevTools connection to close.
const CONNECTION_CLOSE_MS = 30 * SECOND_MS;
// How long the app may take to write its DevTools port, attach, and show its window.
const DEVTOOLS_MS = 2 * MINUTE_MS;
// How long the app's daemon gets to end once asked.
const DAEMON_GRACE_MS = 15 * SECOND_MS;
// Asks the app's daemon to end, with what it started: the process tree on Windows, its
// process group elsewhere, or the process alone when it leads no group. A daemon that has
// already gone has nothing to ask.
async function endDaemon(pid) {
  if (isWin) {
    try {
      await runCommand(harness, 'taskkill', join(process.env.SystemRoot ?? 'C:\\Windows', 'System32/taskkill.exe'),
        ['/PID', String(pid), '/T', '/F'], { timeout: INSPECT_MS });
    } catch (error) {
      // taskkill exits with a code when the daemon went before it; a taskkill that was cut, could not run or also failed on I/O is a failure.
      if (!(exitedOnItsOwn(error) && !alive(pid))) throw error;
    }
    return;
  }
  for (const target of [-pid, pid]) {
    try { process.kill(target, 'SIGTERM'); return; } catch (error) { if (error.code !== 'ESRCH') throw error; }
  }
}
async function executableOf(pid, signal) {
  if (!isWin) return readlink(`/proc/${pid}/exe`);
  const { stdout } = await runCommand(harness, 'process path', 'powershell.exe', ['-NoProfile', '-Command',
    `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").ExecutablePath`], { timeout: INSPECT_MS, signal });
  return stdout.trim();
}
// Whether a file belongs to the app under test.
const underApp = path => path.startsWith(appDir + sep);
// Whether `pid` is still the app's own daemon: alive, and running from the app's directory.
// A pid that has gone, or that another program has since taken, is not, and is left alone.
async function ownDaemon(pid, signal) {
  // Windows answers with no path for a pid that has gone; there a query that fails could not run.
  if (isWin) return underApp(await executableOf(pid, signal));
  try { return underApp(await executableOf(pid, signal)); } catch (error) {
    // The pid went before the question reached it.
    if (error.code === 'ENOENT' || error.code === 'ESRCH') return false;
    throw error;
  }
}
// Slow isolated hosts can take several minutes to boot Electron and its daemon.
const APP_STARTUP_TIMEOUT_MS = 4 * MINUTE_MS;
// How many times a start clicks the startup error's Retry.
const APP_STARTUP_RETRIES = 3;

// The desktop app as the fixture's launcher: each start is one app launch,
// whose daemon the daemon module (tests/simulation/daemon.mjs) owns by the
// port it logs and the pid it records. `run(fn)` drives the window of the
// running app in a UI session; `closeApp()` closes its window as a user does.
function createDesktop(scope) {
  let browser, page, launches = 0;
  const userData = join(root, 'electron');
  // The app writes the DevTools port it bound here (Chromium's --remote-debugging-port=0).
  const devToolsFile = join(userData, 'DevToolsActivePort');
  // A step that stops the app takes no signal: an interrupt never cuts it.
  const stopping = { clock: scope.run.clock, owner: scope.run };
  // The run owns every approval a UI session starts, and keeps their evidence.
  const ui = { owner: scope.run, evidence: scope.run.evidence.approvals };
  // What each launch's window reports, from the first moment the run holds it;
  // what came before is in that launch's app log.
  const renderer = rendererEvidence({ clock });
  extra.renderer = renderer;
  let stopListening = () => {};
  // The app that is running, and whether its window closed it by itself.
  let current = null;
  // A slow host reaches the app's startup error while its daemon is still
  // starting; the run retries as a user would, and records it.
  const appReady = (activePage, signal) => awaitDesktopReady(desktopScreen(activePage), {
    launch: launches, retries: APP_STARTUP_RETRIES, errors: extra.appStartupRetries, signal,
    // The start's own limit ends the wait, through `signal`.
    until: read => waitFor(read, 'desktop app ready or a new startup error', Infinity, { clock, signal, owner: scope.run }),
    async diagnose(error, { launch, attempt }) {
      const at = new Date(clock.wallNow()).toISOString();
      const message = (await activePage.locator('body').innerText()).split('\n').find(line => /server id|start/i.test(line));
      signal.throwIfAborted();
      // The screenshot explains the error; without one the start still goes on.
      try { await activePage.screenshot({ path: join(reportDir, `startup-error-${launch}-${attempt}.png`) }); }
      catch (screenshotError) { return { at, message, screenshotError: String(screenshotError) }; }
      return { at, message };
    },
  });
  // Closes the window the way a user does, so the app runs its own quit lifecycle, and says
  // whether the app quit by itself. The daemon module stops whatever it did not end.
  async function closeWindow() {
    const app = current?.app, window = page, connection = browser;
    browser = page = undefined;
    stopListening();
    if (!app) return true;
    const failures = [];
    let graceful = false;
    if (window) {
      const limit = new TimedOut('app quit after its window closed', APP_QUIT_MS);
      try {
        // The close runs after the call has answered, so the call does not end with its own page.
        // A window that does not answer is not waited for: the app is then stopped as a process tree.
        await bounded('window close request', () => window.evaluate(() => { window.setTimeout(() => window.close(), 0); }), { ...stopping, ms: CONNECTION_CLOSE_MS });
        await bounded('app quit after its window closed', () => app.exited, { ...stopping, ms: APP_QUIT_MS, deadline: limit });
        graceful = true;
      } catch (error) { if (error !== limit) failures.push(error); }
    }
    try {
      if (connection?.isConnected()) await bounded('DevTools connection close', () => connection.close(), { ...stopping, ms: CONNECTION_CLOSE_MS });
    } catch (error) { failures.push(error); }
    current.graceful = graceful;
    if (failures.length > 0) throw failureOf(failures);
    return graceful;
  }
  return {
    run: fn => {
      assert(page, 'desktop app window is not open');
      return withUiSession(page, fn, ui);
    },
    // The window's state now.
    look: subject => (page ? windowState(page, subject(page)) : 'no window'),
    launches: () => launches,
    profile: () => profileState(userData),
    // What the window shows, when there is a window.
    async screenshot(path) {
      if (!page) return 'no window';
      await page.screenshot({ path });
      return 'taken';
    },
    // Closes the window and says whether the app quit by itself; the
    // fixture's next start launches the app again.
    closeApp: closeWindow,
    // The launch adapter of one app start (daemon.mjs).
    launcher: ({ environment, logPath }) => {
      const launch = { app: null, graceful: false };
      const daemonLog = join(environment.PASEO_HOME, 'daemon.log');
      pluginLog ??= desktopLog(daemonLog);
      return {
        name: 'desktop app', log: daemonLog,
        // The app keeps one daemon log across its launches, so this launch's
        // lines start where the log ends before it.
        logOrigin: pluginLog.open,
        readLog: pluginLog.read,
        async launch(ctx) {
          current = launch;
          // The app reads PATH from an interactive login shell. Ubuntu's update-motd.sh then runs an
          // unquoted `touch $HOME/.motd_shown`, which splits this spaced home into stray files.
          // .hushlogin is the documented opt-out, and the script tests it with quotes.
          await writeFile(join(environment.HOME, '.hushlogin'), '');
          // The port file of an earlier launch would name a port that launch bound.
          await rm(devToolsFile, { force: true });
          // The app checks for and downloads its own updates. Its Chromium network goes to a refusing
          // proxy so the version under test stays put; the daemon keeps direct access for the GitHub install.
          const env = { ...environment, PASEO_ELECTRON_USER_DATA_DIR: userData,
            // English UI keeps Paseo's own strings stable for the selectors below.
            PASEO_ELECTRON_FLAGS: `--proxy-server=http://127.0.0.1:${appProxy.port} --proxy-bypass-list=localhost;127.0.0.1;[::1] --lang=en-US` };
          for (const name of ['DISPLAY', 'XAUTHORITY', 'WAYLAND_DISPLAY', 'XDG_RUNTIME_DIR', 'USERNAME', 'COMPUTERNAME', 'SystemDrive'])
            if (process.env[name]) env[name] = process.env[name];
          // The profile's path is not ASCII, so whether the app gets a UTF-8 locale is kept beside it.
          await observe(`before launch ${launches + 1}`, { profile: () => profileState(userData),
            app: () => ({ utf8Locale: /utf-?8/i.test(env.LC_ALL || env.LC_CTYPE || env.LANG || '') }) });
          const log = openSync(logPath.replace(/\.log$/, `-app-${++launches}.log`), 'w');
          try {
            // Playwright's _electron.launch adds --inspect, which the app's CLI passthrough rejects;
            // --remote-debugging-port is one of the switches it ignores. Port 0: the app binds one and writes it.
            launch.app = await ctx.spawn('desktop app', appExecutable, ['--no-sandbox', '--remote-debugging-port=0'],
              { env, stdio: ['ignore', log, log], cwd: root },
              // An app that quit by itself has ended its process; its group may still hold children.
              { critical: true, stop: tracked => stopTree(scope.run, 'desktop app', tracked) });
          } finally { closeSync(log); }
        },
        async ready(signal) {
          const waits = { clock, signal, owner: scope.run };
          const running = () => !hasExited(launch.app.child);
          const cdp = await waitFor(async () => {
            assert(running(), 'the desktop app exited while starting; see its app log');
            const port = Number((await readFile(devToolsFile, 'utf8')).split('\n')[0]);
            return port > 0 ? port : null;
          }, 'desktop app DevTools port', DEVTOOLS_MS, { ...waits, retry: notYetWritten });
          scope.run.port(cdp, 'desktop DevTools');
          signal.throwIfAborted();
          // While the app is running, any failure to attach means its DevTools endpoint is not up yet; the
          // wait's limit carries the last one. Once the app has exited, the failure is the answer.
          browser = await waitFor(() => {
            assert(running(), 'the desktop app exited while starting; see its app log');
            return playwright.chromium.connectOverCDP(`http://127.0.0.1:${cdp}`);
          }, 'desktop app DevTools', DEVTOOLS_MS, { ...waits, retry: running });
          page = await waitFor(() => browser.contexts().flatMap(c => c.pages()).find(p => p.url().startsWith('paseo://')),
            'desktop app window', DEVTOOLS_MS, waits);
          stopListening = renderer.attach(page, launches);
          signal.throwIfAborted();
          await page.waitForLoadState('domcontentloaded');
          await withUiSession(page, activePage => appReady(activePage, signal), ui);
        },
        // The daemon that bound `port` is the one paseo.pid names with that listen target, once
        // its executable is confirmed to be the app's own.
        async bound(port, ctx) {
          let instance;
          try { instance = await daemonInstance(); } catch (error) {
            // Not written yet, or caught while it is rewritten.
            if (notYetWritten(error) || error instanceof SyntaxError) return false;
            throw error;
          }
          if (instance.listen !== `127.0.0.1:${port}` || !await ownDaemon(instance.pid, ctx.signal)) return false;
          // Asked and forced only while the pid is still the app's own daemon, not a process that took its number.
          ctx.adoptPid('desktop daemon', instance.pid, { graceMs: DAEMON_GRACE_MS,
            owned: () => ownDaemon(instance.pid), request: () => endDaemon(instance.pid) });
          return true;
        },
        // The app quits as a user quits it, by its window, unless closeApp() already did.
        async quit() {
          if (current === launch && (page || browser)) await closeWindow();
        },
      };
    },
  };
}
// The plugin's composer pill, by its accessible name: the pill title.
const pill = page => page.getByRole('button', { name: PILL_TITLE, exact: true });
const shot = (page, name) => page.screenshot({ path: join(reportDir, `${name}.png`) });
// The conversation the run holds, by its own workspace's sidebar row.
const openConversation = async (page) => {
  // Paseo 0.16 opens a first-run setup dialog over a fresh profile; it intercepts every click.
  const skip = page.getByText('Skip setup', { exact: true });
  if (await skip.isVisible()) await skip.click();
  await page.getByTestId(fixture.workspaceRow(state.id)).click({ timeout: UI_MS });
};
// One entry of the report: what each of `looks` gives, or the kind of error that
// kept it from being read. It never fails its caller. The window is asked
// first: what the daemon then says of itself is no evidence of what the window shows.
async function observe(step, looks) {
  const entry = { step, launch: desktop?.launches() ?? 0, at: new Date(clock.wallNow()).toISOString() };
  extra.observations.push(entry);
  for (const [name, look] of Object.entries(looks)) {
    try {
      entry[name] = await bounded(`desktop observation: ${name}`, async () => look(), { ms: OBSERVE_MS, clock, owner: harness });
    } catch (error) { entry[name] = unread(error); }
  }
  return entry;
}
const NO_CONVERSATION = 'no conversation yet';
// The conversation's part of the window.
const windowLook = () => (!state.id ? NO_CONVERSATION : desktop.look(page => ({
  // The row's test ID ends with the workspace's ID.
  workspaceId: fixture.workspaceRow(state.id).split(':').at(-1),
  serverId: fixture.client.getLastServerInfoMessage().serverId, pluginId: PLUGIN,
  controls: { workspaceRow: page.getByTestId(fixture.workspaceRow(state.id)), pill: pill(page),
    boundary: page.getByText('Context manually compacted', { exact: true }),
    approvalSheet: page.getByTestId('plugin-execution-approval-allow'), pluginBlocked: page.getByTestId('plugin-blocked-state') },
})));
const daemonLooks = {
  async plugin() {
    const info = await installedPlugin(fixture);
    return { status: info.status, sameRevision: sameId(revisionOf(info), extra.revision) };
  },
  async conversation() {
    if (!state.id) return NO_CONVERSATION;
    const { status, latestOperation } = await fixture.row(state.id);
    return { status, operation: latestOperation?.state ?? null, sameOperation: sameId(latestOperation?.id, state.operation?.id) };
  },
  async requests() { return model.count; },
};
// The running daemon's plugin log, as Paseo holds it.
const liveLog = () => fixture.client.getPluginLogs(PLUGIN);

// ---- checks -------------------------------------------------------------------------------------
const state = {};
check('the desktop app starts its own daemon on its Electron runtime in an isolated home', async (context, { scope }) => {
  const instance = await daemonInstance();
  assert.equal(instance.desktopManaged, true, JSON.stringify(instance));
  extra.daemonExecutable = await executableOf(instance.pid, scope.signal);
  assert.match(extra.daemonExecutable, isWin ? /Paseo\.exe$/i : /Paseo\.bin$/, 'daemon must run on the app runtime');
  assert(underApp(extra.daemonExecutable), `daemon runs from ${extra.daemonExecutable}`);
  const status = JSON.parse(await fixture.paseo('daemon', 'status', '--json'));
  extra.daemonVersion = JSON.stringify(status).match(/"daemonVersion":"([^"]+)"/)?.[1] ?? null;
  assert.equal(extra.daemonVersion, PASEO, 'the desktop app must match the requested Paseo version');
});
check(`the plugin installs from ${SOURCE} at ${TO} into the desktop daemon`, async () => {
  const info = await installedPlugin(fixture);
  assert.equal(info.status, 'running', JSON.stringify(info));
  extra.revision = revisionOf(info);
  await checkInstalledRevision({ run: harness, fixture, source: SOURCE, ref: TO, action: 'install', actual: extra.revision,
    phase: 'to', checks: extra.revisionChecks });
  // Paseo 0.16's app loads plugin client bundles when the window loads, so a plugin installed
  // through the CLI while the window is open shows no UI until it reloads. Earlier apps load it live.
  await desktop.run(page => page.reload());
});
check('a conversation started by the desktop daemon loads the observer and earns a 55-minute reservation', async () => {
  state.id = await fixture.agent('claude', { ownWorkspace: true });
  await fixture.turn(state.id, 'DESKTOP_READY: reply without tools.');
  const row = await waitFor(async () => { const r = await fixture.row(state.id);
    return r.status === 'scheduled' && r.cache?.source === 'transcript' ? r : null; }, 'desktop reservation', STEP_MS, fixture.waits);
  assert(row.dueAt > clock.wallNow() + 54 * MINUTE_MS && row.dueAt < clock.wallNow() + 56 * MINUTE_MS);
  state.sessionId = (await fixture.refresh(state.id)).persistence.sessionId;
});
check('Skip and Undo in the desktop window update the daemon', () => desktop.run(async (page) => {
  await openConversation(page);
  await pill(page).click({ timeout: UI_MS });
  assert.match(await page.getByTestId(CONTROL_IDS.header).innerText(), /^Compact in 5[45]m$/);
  await page.getByTestId(CONTROL_IDS.skip).click();
  await page.getByTestId(CONTROL_IDS.undoSkip).waitFor();
  assert.equal((await fixture.row(state.id)).status, 'skipped');
  await shot(page, 'skipped');
  await page.getByTestId(CONTROL_IDS.undoSkip).click();
  await waitFor(async () => (await fixture.row(state.id)).status === 'scheduled', 'desktop undo', STEP_MS, fixture.waits);
}));
check('confirmed Compact now in the desktop window compacts once in the same session', () => desktop.run(async (page) => {
  const requests = model.count;
  await page.getByTestId(CONTROL_IDS.compactNow).click();
  await page.getByTestId(CONTROL_IDS.confirmCompact).click();
  const row = await waitFor(async () => { const r = await fixture.row(state.id);
    return r.status === 'completed' && r.latestOperation?.state === 'succeeded' ? r : null; }, 'desktop compaction', COMPACTION_MS, fixture.waits);
  state.operation = row.latestOperation;
  await assertSingleNativeCompaction(fixture, state.id, state.operation,
    { sessionId: state.sessionId, requestsBefore: requests, requestsNow: model.count });
}));
const lastResultVisible = async (page, name) => {
  await observe(`${name}: before the conversation`, { window: windowLook });
  await openConversation(page);
  await page.getByText('Context manually compacted', { exact: true }).waitFor({ timeout: UI_MS });
  await pill(page).click({ timeout: UI_MS });
  await page.getByText(/^Last compaction:/).waitFor({ timeout: UI_MS });
  const body = await page.locator('body').innerText();
  assert.doesNotMatch(body, /Request status unconfirmed|compaction failed/i);
  await observe(`${name}: last result shown`, { window: windowLook });
  await shot(page, name);
};
check('the desktop window shows the last compaction after reload', () => desktop.run(async (page) => {
  await page.reload({ waitUntil: 'domcontentloaded' });
  await lastResultVisible(page, 'after-reload');
}));
check('closing the window quits the app and its daemon; reopening restores the last result without resending', async () => {
  const before = await daemonInstance(), requests = model.count;
  await pluginLog.ending(liveLog, async (seal) => {
    assert(await desktop.closeApp(), 'the app quits when its window closes');
    // Default desktop setting: a desktop-managed daemon stops with the app (keepRunningAfterQuit off).
    await waitFor(() => !alive(before.pid), 'desktop daemon stopping with the app', APP_QUIT_MS, fixture.waits);
    await observe('app closed', { profile: desktop.profile });
    await fixture.restart({ onStopped: seal });
  });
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
  extra.appUpdateFiles = entries.filter(name => /getpaseodesktop-updater/.test(name) && /\.(exe|AppImage|deb|rpm|zip)$/i.test(name));
  assert.deepEqual(extra.appUpdateFiles, []);
});
check('the plugin log of both launches is whole and has no errors, up to the end of each daemon', async () => {
  await pluginLog.ending(liveLog, async (seal) => {
    await fixture.close();
    await seal();
  });
  checkPluginReports(stderrOf(pluginLog.entries()), [], extra);
});

// ---- run ----------------------------------------------------------------------------------------
await runChecks({
  name: 'desktop', reportDir, clock, extra, inventory: pluginSources({ source: SOURCE, ref: TO }), rootPrefix: 'Auto Compact desktop 한글 ',
  async setup(scope, { temp, install }) {
    harness = scope.run; root = temp;
    assert(Number(process.versions.node.split('.')[0]) >= 24, 'Use Node 24 or later');
    assert.equal(process.platform, arg('--expect-platform'), 'Native OS mismatch: run this using that OS\'s Node executable');
    assert(isWin || process.env.DISPLAY || process.env.WAYLAND_DISPLAY, 'No display: run under xvfb-run on Linux (see README.md)');
    await access(appExecutable);
    const tools = createRequire(join(resolve(arg('--tools')), 'package.json'));
    const loaded = await import(pathToFileURL(tools.resolve('playwright-core')));
    playwright = loaded.chromium ? loaded : loaded.default;
    const cli = await resolveCli(tools, PASEO, 'alias-only');
    extra.paseo = cli.version;
    const runtime = JSON.parse((await runCommand(scope.run, 'app runtime versions', join(appDir, isWin ? 'Paseo.exe' : 'Paseo.bin'), ['-e',
      'console.log(JSON.stringify({ electron: process.versions.electron, node: process.versions.node }))'],
      { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, timeout: RUNTIME_QUERY_MS, signal: scope.signal })).stdout);
    extra.electron = runtime.electron; extra.electronNode = runtime.node;
    const claude = await resolveClaude(scope, tools, arg('--claude'));
    extra.claude = claude.version;
    extra.playwright = JSON.parse(await readFile(tools.resolve('playwright-core/package.json'), 'utf8')).version;
    console.log(`Desktop E2E ${process.platform}/${process.arch}; Paseo ${PASEO} app (Electron ${extra.electron}, Node ${extra.electronNode}); Claude ${extra.claude}; ${TO}`);
    const proxy = await refusingProxy(scope, extra.blocked);
    appProxy = await refusingProxy(scope, extra.appBlocked, 'refusing app proxy');
    model = await startModel({ owner: scope.run, clock, ports: scope.run });
    extra.requests = model.requests;
    desktop = createDesktop(scope);
    fixture = await startFixture({ scope, root, install, cliPackage: cli.cliPackage, appVersion: cli.version, binary: claude.binary, model, reportDir,
      readyTimeoutMs: APP_STARTUP_TIMEOUT_MS, launcher: desktop.launcher, providerEnv: proxy.env });
    return {};
  },
  checks,
  // What the window showed when a check failed, then what the profile and the daemon say.
  async diagnose() {
    await observe('failure', { window: windowLook, screenshot: () => desktop.screenshot(join(reportDir, 'failure.png')),
      profile: desktop.profile, ...daemonLooks });
  },
});
