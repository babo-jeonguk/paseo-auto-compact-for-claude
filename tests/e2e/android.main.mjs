// Android app E2E. The released Paseo Android app runs in a fresh emulator and connects by direct
// connection to an isolated daemon on this host, where the plugin is installed from GitHub. The
// plugin's client code then runs natively in the app (Hermes, React Native views) and is driven
// through uiautomator. Simulated: model responses only (tests/simulation/model.mjs); other Claude
// traffic goes to a refusing proxy.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createRequire } from 'node:module';
import { access, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { closeSync, openSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { homedir, tmpdir, release } from 'node:os';
import { fileURLToPath } from 'node:url';
import { startFixture, waitFor } from '../simulation/fixture.mjs';
import { startModel } from '../simulation/model.mjs';
import { hasExited, runCommand, spawnTracked, stopTree } from '../simulation/process-tree.mjs';
import { realClock } from '../simulation/real-clock.mjs';
import { pause, runHarness } from '../simulation/scope.mjs';
import { MINUTE_MS, SECOND_MS } from '../../shared/units.ts';
import { checkPluginReports, cliPackagePath, installedPlugin, parseOptions, publishReport, refusingProxy, remoteRevision, revisionOf,
  runChecks, SOURCE as DEFAULT_SOURCE, stderrOf, removeRoot } from './common.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const simulation = resolve(here, '../simulation');
const PACKAGE = 'sh.paseo';
const run = promisify(execFile);
const arg = parseOptions('android.mjs', [['--paseo', '0.16.2'], ['--to', 'main'], ['--apk', ''],
  ['--source', DEFAULT_SOURCE],
  ['--sdk', process.env.ANDROID_HOME ?? join(homedir(), 'Android', 'Sdk')],
  ['--system-image', 'system-images;android-34;google_apis;x86_64'], ['--avd-home', join(tmpdir(), 'auto-compact-e2e-avd')],
  ['--port', '5584'], ['--claude', ''], ['--tools', simulation],
  ['--report-dir', join(resolve(here, '../..'), 'test-results', 'e2e')]],
  [['--apk', 'the Paseo Android APK of the same version, paseo-v<version>-android.apk']]);
const [TO, SOURCE, PASEO] = [arg('--to'), arg('--source'), arg('--paseo')];
const apk = resolve(arg('--apk')), sdk = resolve(arg('--sdk')), avdHome = resolve(arg('--avd-home'));
const serial = `emulator-${arg('--port')}`;
const AVD = 'auto-compact-e2e';

const reportDir = join(resolve(arg('--report-dir')), `android-paseo-${PASEO}`);
await mkdir(reportDir, { recursive: true });
const root = await mkdtemp(join(tmpdir(), 'Auto Compact android 한글 '));
// The run's clock: every wait, stamp and duration of this run reads it.
const clock = realClock;
// How long a check waits for one step of the daemon, the app or the plugin
// when the step names no limit of its own: seconds on a loaded runner, so this
// only bounds a step that hangs.
const STEP_MS = 45 * SECOND_MS;
// How long the app's drawer takes to settle after a tap, before the screen is read again.
const DRAWER_SETTLE_MS = 3 * SECOND_MS;
// How long one adb query of the device (a UI dump, a screenshot) may take on a
// loaded emulator.
const ADB_QUERY_MS = MINUTE_MS;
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
// How long a compaction started on the device may take to its recorded
// outcome: a native compaction, reached through the device's slower client.
const DEVICE_COMPACTION_MS = 3 * MINUTE_MS;
const report = { startedAt: new Date(clock.wallNow()).toISOString(), result: 'running', host: process.platform, arch: process.arch,
  osRelease: release(), node: process.version, to: TO, source: SOURCE, apk, checks: [], anrDismissed: 0,
  model: 'synthetic-loopback; no paid model requests', root };
const checks = [];
const check = (name, fn) => checks.push({ name, run: fn });
let fixture, model, emulator;

// ---- emulator and adb -------------------------------------------------------------------------
const tool = (...path) => join(sdk, ...path);
const androidEnv = { ...process.env, ANDROID_HOME: sdk, ANDROID_SDK_ROOT: sdk, ANDROID_AVD_HOME: avdHome };
const adb = async (args, timeout = 120_000) =>
  (await run(tool('platform-tools', 'adb'), ['-s', serial, ...args], { env: androidEnv, timeout, maxBuffer: 32 * 1024 * 1024 })).stdout;
const shell = (...args) => adb(['shell', ...args]);
// The device is not answering yet: adb exited with a code (no device, or the
// device refused), or its timeout cut it. A command that could not run is not that.
const adbRefused = error => typeof error.code === 'number' || error.killed === true;
// How long the SDK may take to list the virtual devices, and to create one.
const AVD_LIST_MS = MINUTE_MS;
const AVD_CREATE_MS = 5 * MINUTE_MS;
const NOTIFICATIONS = 'android.permission.POST_NOTIFICATIONS';
// The emulator belongs to the run's scope from its spawn: whatever happens
// after it, the scope's end asks it to quit and then ends its process group.
async function bootEmulator(scope) {
  await mkdir(avdHome, { recursive: true });
  // The serial must be this run's alone: a device already answering to it would take the run's
  // commands, and its end would stop that device.
  const devices = (await run(tool('platform-tools', 'adb'), ['devices'], { env: androidEnv, timeout: AVD_LIST_MS })).stdout;
  assert(!devices.split(/\r?\n/).some(line => line.split(/\s+/)[0] === serial),
    `${serial} is already running; stop it or choose another --port`);
  const avds = (await run(tool('emulator', 'emulator'), ['-list-avds'], { env: androidEnv, timeout: AVD_LIST_MS })).stdout.split(/\r?\n/);
  if (!avds.includes(AVD)) {
    // avdmanager asks whether to build a custom hardware profile.
    await runCommand(scope.run, 'avdmanager create avd', tool('cmdline-tools', 'latest', 'bin', 'avdmanager'),
      ['create', 'avd', '-n', AVD, '-k', arg('--system-image'), '-d', 'pixel_6', '--force'],
      { env: androidEnv, input: 'no\n', signal: scope.signal, timeout: AVD_CREATE_MS });
    const config = join(avdHome, `${AVD}.avd`, 'config.ini');
    await writeFile(config, (await readFile(config, 'utf8')).replace(/^hw\.ramSize=.*$/m, 'hw.ramSize=2048'));
  }
  const log = openSync(join(reportDir, 'emulator.log'), 'w');
  try {
    // A fresh data partition per run; two cores keep the emulator's own hang watchdog quieter on a busy host.
    emulator = await scope.use('emulator', () => spawnTracked(scope.run, 'emulator', tool('emulator', 'emulator'),
      ['-avd', AVD, '-port', arg('--port'), '-wipe-data', '-no-window',
        '-no-audio', '-no-snapshot', '-no-boot-anim', '-gpu', 'swiftshader_indirect', '-cores', '2'],
      { env: androidEnv, stdio: ['ignore', log, log] }),
    async started => {
      report.emulatorStop = await stopTree(scope.run, 'emulator', started, { request: () => adb(['emu', 'kill'], EMULATOR_GRACE_MS), graceMs: EMULATOR_GRACE_MS });
    },
    { ms: EMULATOR_STOP_MS });
  } finally { closeSync(log); }
  await waitFor(async () => {
    assert(!hasExited(emulator.child), 'emulator exited; see emulator.log');
    return (await shell('getprop', 'sys.boot_completed')).trim() === '1';
  }, 'emulator boot', EMULATOR_BOOT_MS, { ...fixture.waits, retry: adbRefused });
  report.android = (await shell('getprop', 'ro.build.version.release')).trim();
  report.androidSdk = Number((await shell('getprop', 'ro.build.version.sdk')).trim());
}

// ---- UI through uiautomator -------------------------------------------------------------------
const attribute = (node, name) => node.match(new RegExp(`${name}="([^"]*)"`))?.[1] ?? '';
async function nodes() {
  const xml = await adb(['exec-out', 'uiautomator', 'dump', '/dev/tty'], ADB_QUERY_MS);
  return [...xml.matchAll(/<node [^>]*>/g)].map(([node]) => {
    const [x1, y1, x2, y2] = (attribute(node, 'bounds').match(/\d+/g) ?? []).map(Number);
    return { text: attribute(node, 'text').replace(/&amp;/g, '&'), desc: attribute(node, 'content-desc').replace(/&amp;/g, '&'),
      cls: attribute(node, 'class'), pkg: attribute(node, 'package'), x: (x1 + x2) / 2, y: (y1 + y2) / 2 };
  });
}
const matches = (node, label) => typeof label === 'function' ? label(node)
  : [node.text, node.desc].some(value => label instanceof RegExp ? label.test(value) : value === label);
// A busy emulator reports its own System UI as not responding; waiting is the safe answer.
async function find(label, what = String(label), timeout = 120_000) {
  return waitFor(async () => {
    const list = await nodes();
    const anr = list.find(n => /isn.t responding/.test(n.text)) && list.find(n => n.text === 'Wait');
    if (anr) { report.anrDismissed++; await shell('input', 'tap', String(anr.x), String(anr.y)); return null; }
    return list.find(n => matches(n, label)) ?? null;
  }, what, timeout, { ...fixture.waits, retry: adbRefused });
}
const tap = async (label, what) => { const node = await find(label, what); await shell('input', 'tap', String(node.x), String(node.y)); };
// The field itself, not its visible label of the same name.
async function type(label, value) {
  await tap(node => node.cls === 'android.widget.EditText' && node.desc === label, `${label} field`);
  await shell('input', 'keyevent', 'KEYCODE_MOVE_END', ...Array(24).fill('KEYCODE_DEL'));
  await shell('input', 'text', value);
}
const shot = async name => writeFile(join(reportDir, `${name}.png`),
  (await run(tool('platform-tools', 'adb'), ['-s', serial, 'exec-out', 'screencap', '-p'],
    { env: androidEnv, encoding: 'buffer', maxBuffer: 64 * 1024 * 1024, timeout: ADB_QUERY_MS })).stdout);
const launch = () => shell('monkey', '-p', PACKAGE, '-c', 'android.intent.category.LAUNCHER', '1');
// Reach the conversation from whatever the app shows: it may reopen it, show a new chat, or leave
// the drawer over an already selected conversation. After a restart the app can show the last
// conversation briefly and then move to a new chat, so require the view to hold.
// The drawer lists "New workspace" with "Schedules"; a home screen can show "New workspace" alone.
// Never press Back: on the home screen it leaves the app. A selected conversation can take ten
// seconds to show its pill on the emulator, so wait before acting again.
const openConversation = () => { let since = 0, tries = 0, selectedAt = 0; return waitFor(async () => {
  const list = await nodes();
  if (list.length && !list.some(n => n.pkg === PACKAGE)) { await launch(); selectedAt = clock.now(); return null; }
  const label = value => list.some(n => n.text === value || n.desc === value);
  const drawer = label('New workspace') && label('Schedules');
  const pill = list.some(n => /^Compact (on|in \d+m)$/.test(n.text));
  if (pill && !drawer) { since ||= clock.now(); return clock.now() - since >= 8_000; }
  since = 0;
  if (!drawer && clock.now() - selectedAt < 30_000) return null;
  if (drawer) {
    const conversation = list.find(n => /^Auto Compact simulation/.test(n.desc) || n.text === 'Auto Compact simulation');
    // Alternate: select the conversation, and if the drawer stays over it, close the drawer.
    if (conversation && tries++ % 2 === 0) {
      await shell('input', 'tap', String(conversation.x), String(conversation.y));
      selectedAt = clock.now();
    } else {
      const close = list.find(n => /^Close (menu|sidebar)$/.test(n.desc));
      if (close) await shell('input', 'tap', String(close.x), String(close.y));
    }
    await pause(DRAWER_SETTLE_MS, fixture.waits);
  } else {
    const menu = list.find(n => n.desc === 'Open menu');
    if (menu) await shell('input', 'tap', String(menu.x), String(menu.y));
  }
  return null;
}, 'the conversation with the plugin pill', NAVIGATE_MS, { ...fixture.waits, retry: adbRefused }); };

// ---- checks -------------------------------------------------------------------------------------
const state = {};
check(`the plugin installs from GitHub at ${TO} and a conversation earns a 55-minute reservation`, async () => {
  const info = await installedPlugin(fixture);
  assert.equal(info.status, 'running', JSON.stringify(info));
  report.revision = revisionOf(info);
  const expected = await remoteRevision(SOURCE, TO);
  if (expected) assert.equal(report.revision, expected);
  state.id = await fixture.agent();
  await fixture.turn(state.id, 'ANDROID_READY: reply without tools.');
  await waitFor(async () => (await fixture.row(state.id)).status === 'scheduled', 'reservation', STEP_MS, fixture.waits);
  state.sessionId = (await fixture.refresh(state.id)).persistence.sessionId;
});
check('the Android app installs and connects to the isolated daemon by direct connection', async (scope) => {
  await bootEmulator(scope);
  await adb(['install', '-r', apk], 1_200_000);
  const installed = await shell('dumpsys', 'package', PACKAGE);
  report.appVersion = installed.match(/versionName=(\S+)/)?.[1] ?? null;
  assert.equal(report.appVersion, PASEO, 'the app must match the requested Paseo version');
  // Granted where there is something to grant: the permission exists from Android 13 (SDK 33),
  // and only for an app that requests it.
  const grantable = Number.isInteger(report.androidSdk) && report.androidSdk >= 33 && installed.includes(NOTIFICATIONS);
  if (grantable) await shell('pm', 'grant', PACKAGE, NOTIFICATIONS);
  report.notificationPermission = grantable ? 'granted' : 'not applicable';
  // The device's 127.0.0.1:<port> reaches this host's daemon; the daemon sees a loopback client.
  const port = fixture.target.split(':').at(-1);
  await adb(['reverse', `tcp:${port}`, `tcp:${port}`]);
  await launch();
  await tap('Direct connection');
  await type('Host', '127.0.0.1');
  await type('Port', port);
  await tap('Connect');
  await find(/^Open menu$/, 'the connected app', 180_000);
  await openConversation();
  await shot('connected');
});
check('the plugin pill renders natively with the reservation', async () => {
  state.pill = (await find(/^Compact \d+[mh]$/, 'the plugin pill with its countdown', 120_000)).text;
  await shot('pill');
});
check('Skip and Undo in the native sheet update the daemon', async () => {
  await tap(/^Compact \d+[mh]$/, 'the plugin pill');
  await tap('Skip this time');
  await waitFor(async () => (await fixture.row(state.id)).status === 'skipped', 'skip on the daemon', STEP_MS, fixture.waits);
  await tap('Undo skip');
  await waitFor(async () => (await fixture.row(state.id)).status === 'scheduled', 'undo on the daemon', STEP_MS, fixture.waits);
  await shot('undone');
});
check('confirmed Compact now on the device compacts once with an operation ID made on the device', async () => {
  const requests = model.count;
  await tap('Compact now');
  await tap('Confirm compact');
  const row = await waitFor(async () => { const r = await fixture.row(state.id);
    return r.status === 'completed' && r.latestOperation?.state === 'succeeded' ? r : null; }, 'device compaction', DEVICE_COMPACTION_MS, fixture.waits);
  state.operation = row.latestOperation;
  assert.equal(state.operation.kind, 'manual');
  assert.match(state.operation.id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(model.count, requests + 1);
  assert.equal((await fixture.refresh(state.id)).persistence.sessionId, state.sessionId);
  const boundaries = (await fixture.timeline(state.id)).filter(e => e.item.type === 'compaction' && e.item.status === 'completed');
  assert.equal(boundaries.length, 1);
});
check('the native sheet shows the last compaction', async () => {
  await find(/^Last compaction: /, 'the last compaction in the sheet', 120_000);
  await shot('completed');
});
check('force-stopping and reopening the app shows the last result and sends nothing', async () => {
  // Like the OS killing the app: its in-memory submission state is gone; the daemon's record remains.
  const requests = model.count;
  await shell('am', 'force-stop', PACKAGE);
  await launch();
  await find(/^Open menu$/, 'the reconnected app', 180_000);
  await openConversation();
  await tap(/^Compact (on|in \d+m)$/, 'the plugin pill after restart');
  await find(/^Last compaction: /, 'the last compaction after restart', 120_000);
  await shot('after-app-restart');
  assert.deepEqual((await fixture.rpc('operation', { operationId: state.operation.id })).operation, state.operation);
  assert.equal(model.count, requests);
});
check('the plugin log has no plugin errors', async () => {
  checkPluginReports(stderrOf(await fixture.pluginLog()), [], report);
});

// ---- run ----------------------------------------------------------------------------------------
await runHarness(async scope => {
  assert(Number(process.versions.node.split('.')[0]) >= 24, 'Use Node 24 or later');
  for (const path of [apk, tool('platform-tools', 'adb'), tool('emulator', 'emulator')]) await access(path);
  const tools = createRequire(join(resolve(arg('--tools')), 'package.json'));
  const cliPackage = cliPackagePath(tools, PASEO);
  report.paseo = JSON.parse(await readFile(cliPackage, 'utf8')).version;
  assert.equal(report.paseo, PASEO);
  let binary = arg('--claude');
  if (!binary) binary = join(dirname(tools.resolve(`@anthropic-ai/claude-code-${process.platform}-${process.arch}/package.json`)),
    process.platform === 'win32' ? 'claude.exe' : 'claude');
  await access(binary);
  report.claude = (await run(binary, ['--version'], { timeout: 30_000 })).stdout.trim();
  report.emulatorVersion = (await run(tool('emulator', 'emulator'), ['-version'], { env: androidEnv })).stdout.split('\n')[0].trim();
  console.log(`Android E2E on ${process.platform}/${process.arch}; Paseo ${PASEO} app ${apk}; ${report.emulatorVersion}; Claude ${report.claude}; ${TO}`);

  report.blocked = [];
  const proxy = await scope.use('refusing proxy', () => refusingProxy(report.blocked), started => started.close());
  model = await startModel({ owner: scope.run, clock });
  fixture = await startFixture({ scope, root, plugin: null, cliPackage, appVersion: report.paseo, binary, model, reportDir,
    readyTimeoutMs: 240_000, providerEnv: proxy.env,
    install: async f => { await f.paseo('plugin', 'install', SOURCE, '--ref', TO, '--json'); } });
  // What the device showed when a check failed, once there is a device.
  await runChecks(checks, report, scope, { diagnose: async () => { if (emulator) await shot('failure'); } });
}, {
  clock,
  // The temporary root goes only after a run with no failure; a failed run keeps it for inspection.
  retention: async () => { await removeRoot(root); delete report.root; },
  publish(outcome) {
    publishReport(report, checks, outcome, { clock, reportDir, model, refused: `${report.blocked?.length ?? 0} refused connections` });
  },
});
