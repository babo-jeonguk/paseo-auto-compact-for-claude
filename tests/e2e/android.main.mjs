// Android app E2E. The released Paseo Android app runs in a fresh emulator and connects by direct
// connection to an isolated daemon on this host, where the plugin is installed from GitHub. The
// plugin's client code then runs natively in the app (Hermes, React Native views) and is driven
// through uiautomator. Simulated: model responses only (tests/simulation/model.mjs); other Claude
// traffic goes to a refusing proxy.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { closeSync, openSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { runChecks } from '../simulation/checks.mjs';
import { claudeIn } from '../simulation/execution.mjs';
import { WaitTimedOut, startFixture, waitFor } from '../simulation/fixture.mjs';
import { startModel } from '../simulation/model.mjs';
import { hasExited, runCommand, spawnTracked, stopTree } from '../simulation/process-tree.mjs';
import { realClock } from '../simulation/real-clock.mjs';
import { pause } from '../simulation/scope.mjs';
import { PluginApprovalError } from '../simulation/ui.mjs';
import { MINUTE_MS, SECOND_MS } from '../../shared/units.ts';
import { CONTROL_IDS, PILL_TITLE } from '../../client/controls.ts';
import { PACKAGE, adbRefused, allNodes, approvalStep, avdFor, conversationMove, nodeById, pillOf, systemDialog, uiTree } from './android-ui.mjs';
import { checkPluginReports, cliPackagePath, installedPlugin, parseOptions, PLUGIN, refusingProxy, remoteRevision, revisionOf,
  SOURCE as DEFAULT_SOURCE, stderrOf } from './common.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const simulation = resolve(here, '../simulation');
// The app's name, as the device's own dialogs give it.
const APP_NAME = 'Paseo';
const arg = parseOptions('android.mjs', [['--paseo', '0.16.2'], ['--to', 'main'], ['--apk', ''],
  ['--source', DEFAULT_SOURCE],
  ['--sdk', process.env.ANDROID_HOME ?? join(homedir(), 'Android', 'Sdk')],
  // Google's image for automated tests. The full image starts dozens of apps after a wiped boot, and on
  // two cores they stall, are killed and start again for the whole run.
  ['--system-image', 'system-images;android-34;google_atd;x86_64'], ['--avd-home', join(tmpdir(), 'auto-compact-e2e-avd')],
  // Whether the first connection must show Paseo's plugin approval sheet (0.19 and later) or may show none.
  ['--expect-plugin-approval', 'optional'], ['--port', '5584'], ['--claude', ''], ['--tools', simulation],
  ['--report-dir', join(resolve(here, '../..'), 'test-results', 'e2e')]],
  [['--apk', 'the Paseo Android APK of the same version, paseo-v<version>-android.apk']]);
const [TO, SOURCE, PASEO] = [arg('--to'), arg('--source'), arg('--paseo')];
const apk = resolve(arg('--apk')), sdk = resolve(arg('--sdk')), avdHome = resolve(arg('--avd-home'));
const EXPECT_APPROVAL = arg('--expect-plugin-approval');
assert(['optional', 'required'].includes(EXPECT_APPROVAL), '--expect-plugin-approval takes optional or required (see README.md)');
const serial = `emulator-${arg('--port')}`;
const AVD = avdFor(arg('--system-image'));

const reportDir = join(resolve(arg('--report-dir')), `android-paseo-${PASEO}`);
// The run's clock: every wait, stamp and duration of this run reads it.
const clock = realClock;
// How long a check waits for one step of the daemon, the app or the plugin
// when the step names no limit of its own: seconds on a loaded runner, so this
// only bounds a step that hangs.
const STEP_MS = 45 * SECOND_MS;
// How long the app's drawer takes to settle after a tap, before the screen is read again.
const DRAWER_SETTLE_MS = 3 * SECOND_MS;
// How long one adb command (a UI dump, a screenshot, a tap) may take on a
// loaded emulator.
const ADB_QUERY_MS = MINUTE_MS;
// How long installing the APK may take: it is hundreds of megabytes.
const APK_INSTALL_MS = 20 * MINUTE_MS;
// How long the emulator may take to boot: a cold boot with a wiped data
// partition and software rendering takes minutes on a CI runner.
const EMULATOR_BOOT_MS = 10 * MINUTE_MS;
// How long the emulator gets to stop on adb's kill request, and then on its
// signals; its release is bounded by both.
const EMULATOR_GRACE_MS = 30 * SECOND_MS;
const EMULATOR_STOP_MS = 2 * EMULATOR_GRACE_MS;
// How long reaching the conversation may take from whatever the app shows: its
// start, its connection to the daemon, and the taps in between.
const NAVIGATE_MS = 3 * MINUTE_MS;
// How long a freshly launched app is watched without a tap when it may show no
// approval sheet at all: on the emulator the sheet came 8 seconds after the app
// connected, and a tap that meets it opening declines the plugin for good.
const APPROVAL_OBSERVE_MS = 30 * SECOND_MS;
// How long an element of the app or the plugin may take to appear.
const SCREEN_MS = 2 * MINUTE_MS;
// How long a tapped pill may take to show its popover before the run taps it once
// more. The popover shows by the first screen read after a tap that lands; a
// later one would be closed by the second tap, which the screen wait then reports.
const POPOVER_MS = 20 * SECOND_MS;
// How long the app may take to connect to the daemon after it starts.
const CONNECT_MS = 3 * MINUTE_MS;
// How long a compaction started on the device may take to its recorded
// outcome: a native compaction, reached through the device's slower client.
const DEVICE_COMPACTION_MS = 3 * MINUTE_MS;
// How long the SDK may take to list the virtual devices, and to create one.
const AVD_LIST_MS = MINUTE_MS;
const AVD_CREATE_MS = 5 * MINUTE_MS;
// How long a tool may take to print its version.
const VERSION_MS = 30 * SECOND_MS;
// A busy host can take minutes to start a daemon worker; the sibling plugins' E2E allows the same.
const DAEMON_READY_MS = 4 * MINUTE_MS;
// The runner's own report fields, filled as the run learns them.
const extra = { to: TO, source: SOURCE, apk, systemDialogs: [], pluginApprovals: [], pillRetaps: [], blocked: [],
  model: 'synthetic-loopback; no paid model requests', requests: [] };
const NOTIFICATIONS = 'android.permission.POST_NOTIFICATIONS';
// What setup starts, which the checks use.
let harness, fixture, model, emulator;

// ---- emulator and adb -------------------------------------------------------------------------
const tool = (...path) => join(sdk, ...path);
const androidEnv = { ...process.env, ANDROID_HOME: sdk, ANDROID_SDK_ROOT: sdk, ANDROID_AVD_HOME: avdHome };
// One adb command against this run's device. Work passes its signal; a stop step passes none.
const adb = async (args, { signal, timeout = ADB_QUERY_MS, encoding } = {}) =>
  (await runCommand(harness, `adb ${args[0]}`, tool('platform-tools', 'adb'), ['-s', serial, ...args],
    { env: androidEnv, signal, timeout, encoding })).stdout;
const shell = (signal, ...args) => adb(['shell', ...args], { signal });
// The emulator belongs to the run's root scope from its spawn, so it lives through
// the last check and the failure screenshot: the root's end asks it to quit and
// then ends its process group.
async function bootEmulator(root, signal) {
  await mkdir(avdHome, { recursive: true });
  // The serial must be this run's alone: a device already answering to it would take the run's
  // commands, and its end would stop that device.
  const devices = (await runCommand(harness, 'adb devices', tool('platform-tools', 'adb'), ['devices'],
    { env: androidEnv, signal, timeout: AVD_LIST_MS })).stdout;
  assert(!devices.split(/\r?\n/).some(line => line.split(/\s+/)[0] === serial),
    `${serial} is already running; stop it or choose another --port`);
  const avds = (await runCommand(harness, 'emulator -list-avds', tool('emulator', 'emulator'), ['-list-avds'],
    { env: androidEnv, signal, timeout: AVD_LIST_MS })).stdout.split(/\r?\n/);
  if (!avds.includes(AVD)) {
    // avdmanager asks whether to build a custom hardware profile.
    await runCommand(harness, 'avdmanager create avd', tool('cmdline-tools', 'latest', 'bin', 'avdmanager'),
      ['create', 'avd', '-n', AVD, '-k', arg('--system-image'), '-d', 'pixel_6', '--force'],
      { env: androidEnv, input: 'no\n', signal, timeout: AVD_CREATE_MS });
    const config = join(avdHome, `${AVD}.avd`, 'config.ini');
    await writeFile(config, (await readFile(config, 'utf8')).replace(/^hw\.ramSize=.*$/m, 'hw.ramSize=2048'));
  }
  const log = openSync(join(reportDir, 'emulator.log'), 'w');
  try {
    // A fresh data partition per run; two cores keep the emulator's own hang watchdog quieter on a busy host.
    // The device's kernel messages go to emulator.log, to help investigate a boot that hangs.
    emulator = await root.use('emulator', () => spawnTracked(harness, 'emulator', tool('emulator', 'emulator'),
      ['-avd', AVD, '-port', arg('--port'), '-wipe-data', '-no-window',
        '-no-audio', '-no-snapshot', '-no-boot-anim', '-gpu', 'swiftshader_indirect', '-cores', '2', '-show-kernel'],
      { env: androidEnv, stdio: ['ignore', log, log] }),
    async started => {
      extra.emulatorStop = await stopTree(harness, 'emulator', started,
        { request: () => adb(['emu', 'kill'], { timeout: EMULATOR_GRACE_MS }), graceMs: EMULATOR_GRACE_MS });
    },
    { ms: EMULATOR_STOP_MS });
  } finally { closeSync(log); }
  await waitFor(async attempt => {
    assert(!hasExited(emulator.child), 'emulator exited; see emulator.log');
    return (await shell(attempt.signal, 'getprop', 'sys.boot_completed')).trim() === '1';
  }, 'emulator boot', EMULATOR_BOOT_MS, { ...fixture.waits, signal, retry: adbRefused });
  // The boot wait proved this run's own emulator answers on its serial (the
  // spawned emulator has not exited and sys.boot_completed is 1); a requested
  // --port alone names no process of this run, so its console port P and adb
  // port P+1 are registered for the leak check only now.
  const port = Number(arg('--port'));
  harness.port(port, 'emulator console');
  harness.port(port + 1, 'emulator adb');
  // The test image boots with drawing off, which leaves every screenshot blank; an app reads this as it starts.
  await shell(signal, 'setprop', 'debug.hwui.drawing_enabled', '1');
  extra.android = (await shell(signal, 'getprop', 'ro.build.version.release')).trim();
  extra.androidSdk = Number((await shell(signal, 'getprop', 'ro.build.version.sdk')).trim());
}

// ---- UI through uiautomator -------------------------------------------------------------------
// The app since it was last started: which start that was, what is known of an approval sheet that is up
// (`approvalStep`), and whether one was answered and is gone.
let app = { launch: 'connect', approval: null, approved: false };
// What the device shows, as uiautomator's tree, or null when that was no ordinary screen: the system's
// own error dialog, since a busy device reports its own apps as stalled or crashed over whatever the
// app shows, or Paseo's plugin approval sheet. Either is answered here, before anything behind it is
// tapped. A dialog's title is kept in `systemDialogs` once it is answered; one whose answer the device
// refused is read again. A crash of the Paseo app itself, or an approval that fails, fails the check.
async function screen(signal) {
  const tree = uiTree(await adb(['exec-out', 'uiautomator', 'dump', '/dev/tty'], { signal }));
  const dialog = systemDialog(tree, APP_NAME);
  if (dialog) {
    await press(dialog.answer, signal);
    extra.systemDialogs.push(dialog.title);
    return null;
  }
  const step = approvalStep(app.approval, tree, { subject: state.subject, now: clock.now() });
  app.approval = step.state;
  if (step.kind === 'allow') {
    try {
      await press(step.node, signal);
    } catch (error) {
      if (signal?.aborted) throw error;
      throw new PluginApprovalError(error);
    }
    app.approval = { ...step.state, allowed: true };
    extra.pluginApprovals.push({ launch: app.launch, pluginId: state.subject.plugin, serverId: state.subject.host, outcome: 'tap-accepted' });
  }
  if (step.kind === 'cleared') {
    app.approved = true;
    extra.pluginApprovals.at(-1).outcome = 'sheet-cleared';
  }
  return step.kind === 'absent' || step.kind === 'cleared' ? tree : null;
}
// Runs `look(read, signal)` until it gives something; `read()` is one read of the screen. A wait that ends while an approval sheet is up is that approval's failure.
async function watch(look, what, signal, timeout) {
  try {
    return await waitFor(attempt => look(() => screen(attempt.signal), attempt.signal), what, timeout,
      { ...fixture.waits, signal, retry: adbRefused });
  } catch (error) {
    if (error instanceof WaitTimedOut && app.approval) throw new PluginApprovalError(error);
    throw error;
  }
}
// The first node `pick` chooses from the screen, once one is there.
const find = (pick, what, signal, timeout = SCREEN_MS) => watch(async read => {
  const tree = await read();
  return tree && pick(tree);
}, what, signal, timeout);
const press = (node, signal) => shell(signal, 'input', 'tap', String(node.x), String(node.y));
const tap = async (pick, what, signal) => press(await find(pick, what, signal), signal);
// A node by its visible text or its accessibility description: Paseo's own screens.
const labelled = label => tree => [...allNodes(tree)].find(n => [n.text, n.desc].includes(label)) ?? null;
// The app's header button for its drawer, which is there once the app is connected.
const menuButton = tree => nodeById(tree, 'menu-button');
// A plugin control by its test ID (client/controls.ts).
const control = name => tree => nodeById(tree, CONTROL_IDS[name]);
// The plugin's composer pill, by its accessibility description, the pill title.
const pill = tree => pillOf(tree, PILL_TITLE)?.node ?? null;
// Opens the pill's popover. A busy emulator can lose a tap (a System UI dialog
// takes it), which looks like a popover that never opens; a user taps again, and
// so does the run, once, recording it in `pillRetaps`.
async function openPopover(what, signal) {
  await tap(pill, what, signal);
  try {
    return await find(control('header'), `the popover after tapping ${what}`, signal, POPOVER_MS);
  } catch (error) {
    if (!(error instanceof WaitTimedOut)) throw error;
  }
  extra.pillRetaps.push(what);
  await tap(pill, `${what}, again`, signal);
  return find(control('header'), `the popover after tapping ${what} again`, signal);
}
const lastCompaction = tree => [...allNodes(tree)].find(n => /^Last compaction: /.test(n.text)) ?? null;
// The field itself, not its visible label of the same name.
async function type(label, value, signal) {
  await tap(tree => [...allNodes(tree)].find(n => n.cls === 'android.widget.EditText' && n.desc === label) ?? null,
    `${label} field`, signal);
  await shell(signal, 'input', 'keyevent', 'KEYCODE_MOVE_END', ...Array(24).fill('KEYCODE_DEL'));
  await shell(signal, 'input', 'text', value);
}
const shot = async (name, signal) =>
  writeFile(join(reportDir, `${name}.png`), await adb(['exec-out', 'screencap', '-p'], { signal, encoding: 'buffer' }));
const startApp = signal => shell(signal, 'monkey', '-p', PACKAGE, '-c', 'android.intent.category.LAUNCHER', '1');
// Waits until the app that was just started is connected, and then watches it, without a tap, until its
// approval sheet was answered and is gone. An app that may show none is watched until the plugin's pill
// is there or for a while.
async function settleApp(expected, signal) {
  await find(menuButton, `the connected app (${app.launch})`, signal, CONNECT_MS);
  const since = clock.now();
  try {
    await watch(async read => {
      const tree = await read();
      return app.approved || (expected === 'optional' && tree && (pill(tree) || clock.now() - since >= APPROVAL_OBSERVE_MS));
    }, 'the plugin approval', signal, CONNECT_MS);
  } catch (error) {
    // The sheet that had to come did not.
    if (expected === 'required' && error instanceof WaitTimedOut) throw new PluginApprovalError(error);
    throw error;
  }
}
// Starts the app again. It keeps the answer it was given, so it normally asks no more.
async function reopen(signal) {
  app = { launch: 'reopen', approval: null, approved: false };
  await startApp(signal);
  await settleApp('optional', signal);
}
// Reach the conversation from whatever the app shows: it may reopen it, show a new chat, or leave the
// drawer over an already selected conversation (`conversationMove`).
async function openConversation(signal) {
  let route = null;
  const move = (from, tree) => conversationMove(from, tree, { row: state.row, pill: PILL_TITLE, now: clock.now() });
  await watch(async (read, attempt) => {
    // Until this read and its move succeed, it counts as one that showed no ordinary screen.
    const before = route;
    route = move(before, null).state;
    const step = move(before, await read());
    if (step.kind === 'launch') await reopen(attempt);
    if (step.kind === 'back') await shell(attempt, 'input', 'keyevent', 'KEYCODE_BACK');
    if (step.kind === 'tap') await press(step.node, attempt);
    route = step.state;
    if (step.kind === 'back' || step.kind === 'tap') await pause(DRAWER_SETTLE_MS, { clock, signal: attempt });
    return step.kind === 'done';
  }, 'the conversation with the plugin pill', signal, NAVIGATE_MS);
}

// ---- checks -------------------------------------------------------------------------------------
const state = {};
const checks = [
  { name: `the plugin installs from GitHub at ${TO} and a conversation earns a 55-minute reservation`, async run() {
    const info = await installedPlugin(fixture);
    assert.equal(info.status, 'running', JSON.stringify(info));
    extra.revision = revisionOf(info);
    const expected = await remoteRevision(harness, SOURCE, TO);
    if (expected) assert.equal(extra.revision, expected);
    state.id = await fixture.agent(undefined, { ownWorkspace: true });
    state.row = fixture.workspaceRow(state.id);
    state.subject = { plugin: PLUGIN, host: fixture.client.getLastServerInfoMessage().serverId };
    await fixture.turn(state.id, 'ANDROID_READY: reply without tools.');
    await waitFor(async () => (await fixture.row(state.id)).status === 'scheduled', 'reservation', STEP_MS, fixture.waits);
    state.sessionId = (await fixture.refresh(state.id)).persistence.sessionId;
  } },
  { name: 'the Android app installs and connects to the isolated daemon by direct connection', async run(context, { scope }) {
    const { signal } = scope;
    await adb(['install', '-r', apk], { signal, timeout: APK_INSTALL_MS });
    const installed = await shell(signal, 'dumpsys', 'package', PACKAGE);
    extra.appVersion = installed.match(/versionName=(\S+)/)?.[1] ?? null;
    assert.equal(extra.appVersion, PASEO, 'the app must match the requested Paseo version');
    // Granted where there is something to grant: the permission exists from Android 13 (SDK 33),
    // and only for an app that requests it.
    const grantable = Number.isInteger(extra.androidSdk) && extra.androidSdk >= 33 && installed.includes(NOTIFICATIONS);
    if (grantable) await shell(signal, 'pm', 'grant', PACKAGE, NOTIFICATIONS);
    extra.notificationPermission = grantable ? 'granted' : 'not applicable';
    // The device's 127.0.0.1:<port> reaches this host's daemon; the daemon sees a loopback client.
    const port = fixture.target.split(':').at(-1);
    await adb(['reverse', `tcp:${port}`, `tcp:${port}`], { signal });
    await startApp(signal);
    await tap(labelled('Direct connection'), 'Direct connection', signal);
    await type('Host', '127.0.0.1', signal);
    await type('Port', port, signal);
    await tap(labelled('Connect'), 'Connect', signal);
    await settleApp(EXPECT_APPROVAL, signal);
    await openConversation(signal);
    await shot('connected', signal);
  } },
  { name: 'the plugin pill renders natively with the reservation', async run(context, { scope }) {
    // The pill is found by its title, and its countdown is the text inside it.
    const shown = await find(tree => {
      const found = pillOf(tree, PILL_TITLE);
      return found && /^Compact \d+[mh]$/.test(found.label) ? found : null;
    }, 'the plugin pill with its countdown', scope.signal);
    state.pill = shown.label;
    await shot('pill', scope.signal);
  } },
  { name: 'Skip and Undo in the native sheet update the daemon', async run(context, { scope }) {
    const { signal } = scope;
    await openPopover('the plugin pill', signal);
    await tap(control('skip'), 'Skip', signal);
    await waitFor(async () => (await fixture.row(state.id)).status === 'skipped', 'skip on the daemon', STEP_MS,
      { ...fixture.waits, signal });
    await tap(control('undoSkip'), 'Undo skip', signal);
    await waitFor(async () => (await fixture.row(state.id)).status === 'scheduled', 'undo on the daemon', STEP_MS,
      { ...fixture.waits, signal });
    await shot('undone', signal);
  } },
  { name: 'confirmed Compact now on the device compacts once with an operation ID made on the device', async run(context, { scope }) {
    const { signal } = scope;
    const requests = model.count;
    await tap(control('compactNow'), 'Compact now', signal);
    await tap(control('confirmCompact'), 'Confirm compact', signal);
    const row = await waitFor(async () => { const r = await fixture.row(state.id);
      return r.status === 'completed' && r.latestOperation?.state === 'succeeded' ? r : null; },
    'device compaction', DEVICE_COMPACTION_MS, { ...fixture.waits, signal });
    state.operation = row.latestOperation;
    assert.equal(state.operation.kind, 'manual');
    assert.match(state.operation.id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.equal(model.count, requests + 1);
    assert.equal((await fixture.refresh(state.id)).persistence.sessionId, state.sessionId);
    const boundaries = (await fixture.timeline(state.id)).filter(e => e.item.type === 'compaction' && e.item.status === 'completed');
    assert.equal(boundaries.length, 1);
  } },
  { name: 'the native sheet shows the last compaction', async run(context, { scope }) {
    await find(lastCompaction, 'the last compaction in the sheet', scope.signal);
    await shot('completed', scope.signal);
  } },
  { name: 'force-stopping and reopening the app shows the last result and sends nothing', async run(context, { scope }) {
    const { signal } = scope;
    // Like the OS killing the app: its in-memory submission state is gone; the daemon's record remains.
    const requests = model.count;
    await shell(signal, 'am', 'force-stop', PACKAGE);
    await reopen(signal);
    await openConversation(signal);
    await openPopover('the plugin pill after restart', signal);
    await find(lastCompaction, 'the last compaction after restart', signal);
    await shot('after-app-restart', signal);
    assert.deepEqual((await fixture.rpc('operation', { operationId: state.operation.id })).operation, state.operation);
    assert.equal(model.count, requests);
  } },
  { name: 'the plugin log has no plugin errors', async run() {
    checkPluginReports(stderrOf(await fixture.pluginLog()), [], extra);
  } },
];

// ---- run ----------------------------------------------------------------------------------------
await runChecks({
  name: 'android', reportDir, clock, extra, rootPrefix: 'Auto Compact android 한글 ',
  async setup(scope, { temp }) {
    harness = scope.run;
    assert(Number(process.versions.node.split('.')[0]) >= 24, 'Use Node 24 or later');
    for (const path of [apk, tool('platform-tools', 'adb'), tool('emulator', 'emulator')]) await access(path);
    const tools = createRequire(join(resolve(arg('--tools')), 'package.json'));
    const cliPackage = cliPackagePath(tools, PASEO);
    extra.paseo = JSON.parse(await readFile(cliPackage, 'utf8')).version;
    assert.equal(extra.paseo, PASEO);
    let binary = arg('--claude');
    if (!binary) binary = claudeIn(tools);
    await access(binary);
    const version = (name, command, args, env) =>
      runCommand(scope.run, name, command, args, { env, timeout: VERSION_MS, signal: scope.signal });
    extra.claude = (await version('claude --version', binary, ['--version'])).stdout.trim();
    extra.emulatorVersion = (await version('emulator -version', tool('emulator', 'emulator'), ['-version'], androidEnv))
      .stdout.split('\n')[0].trim();
    console.log(`Android E2E on ${process.platform}/${process.arch}; Paseo ${PASEO} app ${apk}; ${extra.emulatorVersion}; Claude ${extra.claude}; ${TO}`);
    const proxy = await scope.use('refusing proxy', () => refusingProxy(scope.run, extra.blocked), started => started.close());
    model = await startModel({ owner: scope.run, clock, ports: scope.run });
    extra.requests = model.requests;
    fixture = await startFixture({ scope, root: temp, packaged: null, cliPackage, appVersion: extra.paseo, binary, model, reportDir,
      readyTimeoutMs: DAEMON_READY_MS, providerEnv: proxy.env,
      install: async f => { await f.paseo('plugin', 'install', SOURCE, '--ref', TO, '--json'); } });
    // The device is part of what the run needs: an image, a tool or a boot
    // that fails is this run's setup failure, not the app's.
    await bootEmulator(scope, scope.signal);
    return {};
  },
  checks,
  // What the device showed when a check failed, once there is a device: its
  // screen, and the tree uiautomator read from it.
  async diagnose() {
    if (!emulator) return undefined;
    await shot('failure');
    return { screen: await adb(['exec-out', 'uiautomator', 'dump', '/dev/tty']) };
  },
});
