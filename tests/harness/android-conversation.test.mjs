// The conversation in the Android app, driven through adb
// (tests/e2e/android-conversation.mjs): a fake device shows screens captured
// from a real one and answers every command by name, so these tests see which
// commands reach it, when, and what the report keeps. They do not run the app.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { ApprovalStuck, UnexpectedApproval, connectAndroidConversation } from '../e2e/android-conversation.mjs';
import { AppCrashed, ScreenUnread, allNodes, nodeById, pillOf, uiTree } from '../e2e/android-ui.mjs';
import { CommandFailed } from '../simulation/process-tree.mjs';
import { WaitTimedOut, pause } from '../simulation/scope.mjs';
import { PluginApprovalError } from '../simulation/ui.mjs';
import { anInstanceOf, assertSame } from '../support/same.ts';
import { fakeTimers } from '../support/timers.ts';
import { trackedWorks } from '../support/tracked.ts';
import { PILL_TITLE } from '../../client/conversation/controls.ts';

const S = 1000;
// How long a read of the screen takes here, and how long after one the next ends.
const READ = S;
const NEXT_READ = READ + 150;
// A limit of `ms`, as the two reads around it see it: [when the next read ends,
// when the limit takes effect], both from where it counts. A read that ends a
// millisecond early leaves it to the read after.
const edges = ms => [[ms, ms], [ms - 1, ms - 1 + NEXT_READ]];
const dump = name => readFile(new URL(`../fixtures/android/${name}.xml`, import.meta.url), 'utf8');
const node = (attributes, children = '') => `<node ${Object.entries(attributes).map(([name, value]) => `${name}="${value}"`).join(' ')}>${children}</node>`;
const app = (id, more, children) => node({ package: 'sh.paseo', class: 'c', 'resource-id': id, ...more }, children);
const sheet = await dump('paseo-0.21.1-sheet-over-new-chat');
const SCREENS = {
  // The connection form, which no dump was kept of.
  start: app('', { text: 'Direct connection', bounds: '[0,0][11,10]' }),
  form: app('', { text: 'Host', bounds: '[0,0][10,10]' }) + app('', { class: 'android.widget.EditText', 'content-desc': 'Host', bounds: '[0,20][10,30]' }) +
    app('', { text: 'Port', bounds: '[0,40][10,50]' }) + app('', { class: 'android.widget.EditText', 'content-desc': 'Port', bounds: '[0,60][10,70]' }) +
    app('', { text: 'Connect', bounds: '[0,80][10,90]' }),
  // Paseo 0.23's welcome and the menu its button opens, from that release's
  // source: the menu's title reads like the button, and the welcome stays
  // behind the menu. No dump was kept of either.
  welcome: app('welcome-scan-qr', { text: 'Scan QR code', bounds: '[0,0][100,10]' }) + app('welcome-connect-manually', { text: 'Connect manually', bounds: '[0,20][100,30]' }),
  // The app before its header shows, another app, and no window at all.
  connecting: app('splash', { bounds: '[0,0][10,10]' }),
  otherApp: node({ package: 'com.android.launcher3', 'content-desc': 'Paseo', bounds: '[0,0][10,10]' }),
  nothing: 'ERROR: null root node returned by UiTestAutomationBridge.',
  newChat: await dump('paseo-0.21.1-new-chat'),
  sheet,
  sheetNoButton: sheet.replaceAll('plugin-execution-approval-allow', 'other'),
  // A plugin and a host without a name of their own, every other word changed.
  sheetBare: sheet.replaceAll(/(content-desc|text)="([^"]*)"/g, (whole, name, value) => `${name}="${{
    'Auto Compact for Claude (auto-compact-for-claude)': 'auto-compact-for-claude', 'localhost (srv_BBLsqN179e6i)': 'srv_BBLsqN179e6i' }[value] ?? '다른 말'}"`),
  drawer: await dump('paseo-0.21.1-drawer-over-conversation'),
  oldDrawer: await dump('paseo-0.16.2-drawer'),
  conversation: await dump('paseo-0.16.2-conversation'),
  systemUiStalled: await dump('system-ui-not-responding'),
  stalledOverSheet: sheet + await dump('system-ui-not-responding'),
  crashed: await dump('paseo-crashed'),
};
const behindMenu = SCREENS.welcome + app('add-host-method-modal', { bounds: '[0,40][100,100]' }, app('', { text: 'Connect manually', bounds: '[0,40][100,50]' }));
const pairLink = app('add-host-method-pair-link', { text: 'Paste invite link', bounds: '[0,80][100,90]' });
Object.assign(SCREENS, {
  menuWithoutDirect: behindMenu + pairLink,
  manualMenu: behindMenu + pairLink + app('add-host-method-direct', { text: 'Direct connection', bounds: '[0,60][100,70]' }),
  // The menu's rows twice over, as while one sheet replaces another.
  menuTwice: behindMenu + (pairLink + app('add-host-method-direct', { text: 'Direct connection', bounds: '[0,60][100,70]' })).repeat(2),
  // What the shell prints when the device ends the dump for want of memory.
  killed: 'Killed \n',
  busy: 'ERROR: could not get idle state.',
  // More than one control a tap could mean, and the same words in another app.
  twoDirect: SCREENS.start + app('', { text: 'Direct connection', bounds: '[0,20][11,30]' }),
  directAndManual: SCREENS.start + app('', { text: 'Connect manually', bounds: '[0,20][100,30]' }),
  otherAppsDirect: SCREENS.connecting + node({ package: 'com.android.launcher3', text: 'Direct connection', bounds: '[0,0][11,10]' }),
  // A button with its label inside, as React Native gives it: one control.
  labelledButton: app('', { class: 'android.widget.Button', 'content-desc': 'Direct connection', bounds: '[0,0][11,10]' },
    app('', { text: 'Direct connection', bounds: '[2,2][9,8]' })),
});
const subject = { plugin: 'auto-compact-for-claude', host: 'srv_BBLsqN179e6i' };
const ROW = 'sidebar-workspace-row-srv_m323b0faaNue:wks_81643649eb3d7595';
const OLD_ROW = 'sidebar-workspace-row-srv_soDGYzAacNbU:wks_56928229fae3784b';
const ALLOW = 'tap plugin-execution-approval-allow';
const FORM = ['launch', 'tap Direct connection', 'tap Host field', 'clear', 'type 127.0.0.1', 'tap Port field', 'clear', 'type 6767', 'tap Connect'];
const alertTitle = screen => nodeById(uiTree(SCREENS[screen]), 'android:id/alertTitle').text;
const accepted = { launch: 'connect', pluginId: subject.plugin, serverId: subject.host, outcome: 'tap-accepted' };
const cleared = { ...accepted, outcome: 'sheet-cleared' };
const LOOKED_FOR = 'looked-for';
const refused = () => new CommandFailed('adb shell', { code: 1, signal: null, stdout: '', stderr: 'error: device offline' });

// The one name of each command the flow may send; any other argv fails the test.
const DUMP = ['exec-out', 'uiautomator', 'dump', '/dev/tty'];
const COMMANDS = [
  ['launch', ['shell', 'monkey', '-p', 'sh.paseo', '-c', 'android.intent.category.LAUNCHER', '1']],
  ['back', ['shell', 'input', 'keyevent', 'KEYCODE_BACK']],
  ['clear', ['shell', 'input', 'keyevent', 'KEYCODE_MOVE_END', ...Array(24).fill('KEYCODE_DEL')]],
  ...['127.0.0.1', '6767'].map(value => [`type ${value}`, ['shell', 'input', 'text', value]]),
];
// Touchable bounds from the form above and the captured XML, independent of
// the driver's coordinate calculation. Only the foreground responds to taps.
const menu = [['menu-button', 32, 165, 147, 280]];
const approval = [['plugin-execution-approval-allow', 551, 1810, 1017, 1925]];
const stalled = [['android:id/aerr_wait', 70, 1332, 1010, 1458]];
const targets = {
  start: [['Direct connection', 0, 0, 11, 10]],
  welcome: [['Scan QR code', 0, 0, 100, 10], ['Connect manually', 0, 20, 100, 30]],
  manualMenu: [['Direct in menu', 0, 60, 100, 70], ['Paste invite link', 0, 80, 100, 90]],
  labelledButton: [['Direct connection', 0, 0, 11, 10]],
  form: [['Host field', 0, 20, 10, 30], ['Port field', 0, 60, 10, 70], ['Connect', 0, 80, 10, 90]],
  newChat: menu, conversation: menu,
  // The clickable child takes the tap before its enclosing row.
  drawer: [['Workspace actions', 981, 511, 1059, 595], [ROW, 21, 496, 1059, 611]],
  oldDrawer: [['Workspace actions', 981, 907, 1059, 991], [OLD_ROW, 21, 892, 1059, 1007], ['sidebar-close', 944, 149, 1059, 265]],
  sheet: approval, sheetBare: approval,
  systemUiStalled: stalled, stalledOverSheet: stalled,
};
// A device that shows `device.screen` (a name in SCREENS, or a function that
// gives one at each read) and names each command it is sent, with its time, in
// `sent`. `device.on[name]` is what the command does: it may change the screen,
// fail, or take its time; `device.on.read` is the same for a read. `hold(at)`
// makes the next read end at `at`. `history` has every command and
// screen read with the approvals the report then held, a repeated read left out.
function setup({ expected = 'optional', row = ROW, afterConnect = 'conversation', asked = subject } = {}) {
  const timers = fakeTimers();
  const trail = { systemDialogs: [], pluginApprovals: [] };
  const sent = [], history = [];
  const saw = name => [name, structuredClone(trail.pluginApprovals)];
  let shown, heldUntil = 0;
  const device = { screen: 'start', on: {
    'tap Direct connection': () => { device.screen = 'form'; },
    'tap Connect': () => { device.screen = afterConnect; },
  } };
  const nameOf = (args) => {
    const known = COMMANDS.find(([, argv]) => isDeepStrictEqual(args, argv));
    if (known) return known[0];
    const [, , , x, y] = args;
    assert.deepEqual(args, ['shell', 'input', 'tap', x, y]);
    assert(x.trim() && y.trim(), 'a blank coordinate is not zero');
    const target = targets[shown]?.find(([, left, top, right, bottom]) =>
      left <= Number(x) && Number(x) < right && top <= Number(y) && Number(y) < bottom);
    assert(target, `missed tap on ${shown}: ${x},${y}`);
    return `tap ${target[0]}`;
  };
  const adb = async (args, { signal }) => {
    signal.throwIfAborted();
    if (isDeepStrictEqual(args, DUMP)) {
      await device.on.read?.(signal);
      const ends = Math.max(timers.now() + READ, heldUntil);
      await pause(ends - timers.now(), { clock: timers, signal });
      const screen = typeof device.screen === 'function' ? device.screen() : device.screen;
      const read = saw(screen);
      if (!isDeepStrictEqual(read, history.at(-1))) history.push(read);
      shown = screen;
      return SCREENS[screen];
    }
    const name = nameOf(args);
    sent.push([timers.now(), name]);
    history.push(saw(name));
    await device.on[name]?.(signal);
    return '';
  };
  const notes = [];
  const owner = trackedWorks({ note: failure => { notes.push(failure); }, clock: timers });
  const work = new AbortController(), check = new AbortController();
  // Moves time on until `promise` settles, and gives its failure, or null, and
  // when that was. No failure may be left for the run to report beside it.
  const end = async (promise) => {
    let outcome;
    promise.then(() => { outcome = { failure: null, at: timers.now() }; }, (failure) => { outcome = { failure, at: timers.now() }; });
    while (!outcome) await timers.jump(NEXT_READ);
    await timers.jump(0);
    assert.deepEqual(notes, []);
    return outcome;
  };
  const ended = async promise => (await end(promise)).failure;
  const connect = () => connectAndroidConversation({ adb, waits: { clock: timers, owner }, subject: asked, row, port: '6767', expected, trail }, work.signal);
  return { timers, trail, sent, history, device, work, check, end, ended, connect, names: () => sent.map(([, name]) => name),
    // Shows `screen` for `ms` and then what `next` gives.
    until: (ms, screen, next) => { const from = timers.now(); return () => (timers.now() - from < ms ? screen : next()); },
    hold: (at) => { heldUntil = at; },
    // The app connected with the conversation open, what it was sent forgotten,
    // and the connection's signal over.
    async opened() {
      const connecting = connect();
      assert.equal(await ended(connecting), null);
      sent.length = 0;
      work.abort(new Error('the connection is over'));
      return connecting;
    } };
}
// That `at` is `ms` after `from`, as closely as a wait's `reads` tell.
const passed = (from, at, ms, reads = 1) => assert(at - from >= ms && at - from <= ms + reads * NEXT_READ, `${at - from} ms, not ${ms}`);

test('the app connects through its form, and the conversation is open once its pill held for 8 seconds', async () => {
  for (const [readEnds, opens] of edges(8 * S)) {
    const f = setup();
    const reads = [];
    // The first read lets the app settle; the way to the conversation starts with the next.
    f.device.on['tap Connect'] = () => { f.device.screen = () => {
      if (reads.push(f.timers.now()) === 2) f.hold(reads[1] + readEnds);
      return 'conversation';
    }; };
    const { failure, at } = await f.end(f.connect());
    assert.equal(failure, null);
    assert.deepEqual(f.names(), FORM);
    assert.equal(at - reads[1], opens);
    assert.deepEqual(f.trail, { systemDialogs: [], pluginApprovals: [] });
  }
});

test('a welcome that keeps Direct connection in a menu is opened once, however long it lingers', async () => {
  const f = setup();
  f.device.screen = 'welcome';
  f.device.on['tap Connect manually'] = () => {
    f.device.screen = f.until(10 * S, 'welcome', () => { f.device.screen = f.until(5 * S, 'menuWithoutDirect', () => 'manualMenu'); return 'menuWithoutDirect'; });
  };
  f.device.on['tap Direct in menu'] = () => { f.device.screen = f.until(5 * S, 'manualMenu', () => 'form'); };
  assert.equal(await f.ended(f.connect()), null);
  assert.deepEqual(f.names(), ['launch', 'tap Connect manually', 'tap Direct in menu', ...FORM.slice(2)]);
});

test('a menu without Direct connection fails the connection: nothing else is tapped or typed', async () => {
  const f = setup();
  f.device.screen = 'welcome';
  f.device.on['tap Connect manually'] = () => { f.device.screen = 'menuWithoutDirect'; };
  assertSame(await f.ended(f.connect()), anInstanceOf(WaitTimedOut, { timeout: 120 * S, cause: undefined }));
  assert.deepEqual(f.names(), ['launch', 'tap Connect manually']);
});

test('nothing is tapped unless one control in front is meant, by its ID or its label', async () => {
  for (const screen of ['menuWithoutDirect', 'menuTwice', 'twoDirect', 'directAndManual', 'otherAppsDirect']) {
    const f = setup();
    f.device.screen = screen;
    assertSame(await f.ended(f.connect()), anInstanceOf(WaitTimedOut, { timeout: 120 * S, cause: undefined }));
    assert.deepEqual(f.names(), ['launch'], screen);
  }
  const f = setup();
  f.device.screen = 'labelledButton';
  assert.equal(await f.ended(f.connect()), null);
  assert.deepEqual(f.names(), FORM);
});

test('a menu button adb refuses to tap fails the connection: it is not tapped again', async () => {
  const f = setup();
  const failure = refused();
  f.device.screen = 'welcome';
  f.device.on['tap Connect manually'] = () => { throw failure; };
  assert.equal(await f.ended(f.connect()), failure);
  assert.deepEqual(f.names(), ['launch', 'tap Connect manually']);
});

test('a wait that ends without a screen to read says so, and one that read the screen blames the missing control', async () => {
  const timedOut = cause => anInstanceOf(WaitTimedOut, { timeout: 120 * S, cause });
  for (const [screen, output] of [['killed', 'killed'], ['nothing', 'no-root'], ['busy', 'other']]) {
    const f = setup();
    f.device.screen = screen;
    assertSame(await f.ended(f.connect()), timedOut(anInstanceOf(ScreenUnread, { output })));
    assert.deepEqual(f.names(), ['launch']);
  }
  const later = setup();
  later.device.screen = later.until(60 * S, 'killed', () => 'connecting');
  assertSame(await later.ended(later.connect()), timedOut(undefined));
  // Dumps the device kills now and then are waited out.
  const passing = setup();
  passing.device.screen = passing.until(30 * S, 'killed', () => 'start');
  assert.equal(await passing.ended(passing.connect()), null);
  assert.deepEqual(passing.names(), FORM);
});

test('a form field adb refuses to tap fails the connection: it is not tapped again', async () => {
  const f = setup();
  const failure = refused();
  f.device.on['tap Host field'] = () => { throw failure; };
  assert.equal(await f.ended(f.connect()), failure);
  assert.deepEqual(f.names(), FORM.slice(0, 3));
});

test('the report follows each start\'s own approval, and nothing but the answered sheet settles a required one', async () => {
  const f = setup({ expected: 'required' });
  // Shows each screen for its time, and the last one from then on.
  const show = (...screens) => {
    const [[screen, ms], ...rest] = screens;
    f.device.screen = rest.length ? f.until(ms, screen, () => { show(...rest); return rest[0][0]; }) : screen;
  };
  // Each stretch but the last is longer than the pill has to hold.
  f.device.on['tap Connect'] = () => { show(['conversation', 100 * S], ['sheetNoButton', 15 * S], ['conversation', 15 * S], ['sheetNoButton', 15 * S], ['sheet']); };
  f.device.on[ALLOW] = () => { show(['sheet', 3 * S], ['otherApp', 3 * S], ['nothing', 3 * S], ['conversation']); };
  const connecting = f.connect();
  assert.equal(await f.ended(connecting), null);
  assert.deepEqual(f.names(), [...FORM, ALLOW]);
  const connected = [cleared], tapped = [accepted];
  assert.deepEqual(f.history.slice(f.history.findIndex(([name]) => name === 'tap Connect') + 1), [
    ['conversation', []], ['sheetNoButton', []], ['conversation', []], ['sheetNoButton', []], ['sheet', []], [ALLOW, []],
    ['sheet', tapped], ['otherApp', tapped], ['nothing', tapped], ['conversation', tapped], ['conversation', connected],
  ]);
  const phone = await connecting;
  f.device.on.launch = () => { f.device.screen = 'sheet'; };
  f.history.length = 0;
  assert.equal(await f.ended(phone.reopen(f.check.signal)), null);
  const again = [cleared, { ...accepted, launch: 'reopen' }], reopened = [cleared, { ...cleared, launch: 'reopen' }];
  assert.deepEqual(f.history, [['launch', connected], ['sheet', connected], [ALLOW, connected],
    ['sheet', again], ['otherApp', again], ['nothing', again], ['conversation', again], ['conversation', reopened]]);
  f.device.on[ALLOW] = () => {};
  f.history.length = 0;
  assertSame(await f.ended(phone.reopen(f.check.signal)), anInstanceOf(PluginApprovalError, { cause: anInstanceOf(ApprovalStuck, { allowed: true }) }));
  const stuck = [...reopened, { ...accepted, launch: 'reopen' }];
  assert.deepEqual(f.history, [['launch', reopened], ['sheet', reopened], [ALLOW, reopened], ['sheet', stuck]]);
  assert.deepEqual(f.trail.pluginApprovals, stuck);
});

test('a sheet is known by its IDs, and by the bare ID of a plugin or host without a name', async () => {
  const f = setup({ expected: 'required', afterConnect: 'sheetBare' });
  f.device.on[ALLOW] = () => { f.device.screen = 'conversation'; };
  assert.equal(await f.ended(f.connect()), null);
  assert.deepEqual(f.trail.pluginApprovals, [cleared]);
});

test('a sheet for another plugin or another host is never allowed', async () => {
  // The ID is the whole name in the brackets, not a part of it.
  for (const other of [{ plugin: 'compact-for-claude' }, { host: 'srv_otHUChPjen0G' }]) {
    const f = setup({ afterConnect: 'sheet', asked: { ...subject, ...other } });
    assertSame(await f.ended(f.connect()), anInstanceOf(PluginApprovalError, { cause: anInstanceOf(UnexpectedApproval,
      { plugin: 'Auto Compact for Claude (auto-compact-for-claude)', host: 'localhost (srv_BBLsqN179e6i)' }) }));
    assert.deepEqual(f.names(), FORM);
  }
});

test('a sheet still up 20 seconds after it was first seen is a failed approval, tapped or not', async () => {
  // Another app and an empty screen tell nothing about the sheet, so its time goes on behind them.
  for (const [screens, allowed] of [[['sheet'], true], [['sheetNoButton'], false], [['sheetNoButton', 'otherApp', 'nothing', 'sheetNoButton'], false]]) {
    for (const [readEnds, fails] of edges(20 * S)) {
      const f = setup();
      const left = [...screens];
      let shownAt;
      f.device.on['tap Connect'] = () => { f.device.screen = () => {
        shownAt ??= f.timers.now();
        if (left.length === 1) f.hold(shownAt + readEnds);
        return left.length > 1 ? left.shift() : left[0];
      }; };
      const { failure, at } = await f.end(f.connect());
      assertSame(failure, anInstanceOf(PluginApprovalError, { cause: anInstanceOf(ApprovalStuck, { allowed }) }));
      assert.equal(at - shownAt, fails);
      assert.deepEqual(f.names(), allowed ? [...FORM, ALLOW] : FORM);
      assert.deepEqual(f.trail.pluginApprovals, allowed ? [accepted] : []);
    }
  }
});

test('an Allow the device refuses fails the approval at once, and one the run cut is no answer', async () => {
  const failing = setup({ afterConnect: 'sheet' });
  const failure = refused();
  failing.device.on[ALLOW] = () => { throw failure; };
  assertSame(await failing.ended(failing.connect()), anInstanceOf(PluginApprovalError, { cause: failure }));
  const cut = setup({ afterConnect: 'sheet' });
  const interrupt = new Error('interrupt');
  cut.device.on[ALLOW] = signal => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => {
      reject(new CommandFailed('adb shell', { code: null, signal: 'SIGKILL', stdout: '', stderr: '', cause: signal.reason, cut: 'signal' }));
    });
    cut.work.abort(interrupt);
  });
  assert.equal(await cut.ended(cut.connect()), interrupt);
  for (const f of [failing, cut]) {
    assert.deepEqual(f.names(), [...FORM, ALLOW]);
    assert.deepEqual(f.trail.pluginApprovals, []);
  }
});

test('a required approval that never comes fails the approval once the app connected, and the wait before that', async () => {
  const timedOut = anInstanceOf(WaitTimedOut, { timeout: 180 * S });
  const connected = setup({ expected: 'required' });
  assertSame(await connected.ended(connected.connect()), anInstanceOf(PluginApprovalError, { cause: timedOut }));
  const connecting = setup({ expected: 'required', afterConnect: 'connecting' });
  assertSame(await connecting.ended(connecting.connect()), timedOut);
  for (const f of [connected, connecting]) assert.deepEqual(f.names(), FORM);
});

test('an app that may ask no approval is left alone for 30 seconds from when it connected, unless the pill shows', async () => {
  for (const [readEnds, settles] of edges(30 * S)) {
    const f = setup();
    let at;
    f.device.on['tap Connect'] = () => {
      f.device.screen = f.until(50 * S, 'otherApp', () => {
        if (at === undefined) f.hold((at = f.timers.now()) + readEnds);
        return 'newChat';
      });
    };
    f.device.on['tap menu-button'] = () => { f.device.screen = 'conversation'; };
    assert.equal(await f.ended(f.connect()), null);
    const [tappedAt, name] = f.sent.at(-1);
    assert.equal(name, 'tap menu-button');
    // One read lets the app settle, and the next gives the way.
    assert.equal(tappedAt - at, settles + READ);
  }
});

// From here on the app is opened again, which starts from whatever it shows.
async function reopen(options, screen, on = () => {}) {
  const f = setup(options);
  const phone = await f.opened();
  Object.assign(f.device.on, { launch: () => { f.device.screen = screen; } }, on(f));
  return { ...f, reopening: phone.reopen(f.check.signal) };
}

test('the conversation is opened by its own row, and a drawer that stays is left before the row is tapped again', async () => {
  for (const [drawer, row, leave] of [['drawer', ROW, 'back'], ['oldDrawer', OLD_ROW, 'tap sidebar-close']]) {
    let taps = 0;
    const f = await reopen({ row }, drawer, ({ device }) => ({ [`tap ${row}`]: () => { if (++taps === 2) device.screen = 'conversation'; } }));
    assert.equal(await f.ended(f.reopening), null);
    assert.deepEqual(f.names(), ['launch', `tap ${row}`, leave, `tap ${row}`]);
    // The drawer has its time to settle after each.
    const [, first, second, third] = f.sent.map(([at]) => at);
    assert.deepEqual([second - first, third - second], [3 * S + NEXT_READ, 3 * S + NEXT_READ]);
  }
  // Behind this drawer the conversation's header has the row's title, earlier on the screen.
  const tree = uiTree(SCREENS.drawer);
  assert.equal([...allNodes(tree)].find(({ text, desc }) => [text, desc].includes(nodeById(tree, ROW).desc)).resourceId, 'workspace-header-title');
});

test('another conversation\'s row is not taken in its place, and the wait for it ends', async () => {
  const f = await reopen({ row: OLD_ROW }, 'drawer');
  assertSame(await f.ended(f.reopening), anInstanceOf(WaitTimedOut, { timeout: 180 * S }));
  assert.deepEqual(f.names(), ['launch']);
});

test('a move adb refuses is made again: only one the device took counts', async () => {
  let rows = 0, backs = 0;
  const f = await reopen({}, 'drawer', f => ({
    [`tap ${ROW}`]: () => { if (++rows === 1) throw refused(); if (rows === 3) f.device.screen = 'conversation'; },
    back: () => { if (++backs === 1) throw refused(); },
  }));
  assert.equal(await f.ended(f.reopening), null);
  assert.deepEqual(f.names(), ['launch', `tap ${ROW}`, `tap ${ROW}`, 'back', 'back', `tap ${ROW}`]);
});

test('without the drawer the menu is opened, after a selected conversation had 30 seconds to show, and its drawer gets the row again', async () => {
  for (const [readEnds, opens] of edges(30 * S)) {
    let rows = 0;
    const f = await reopen({}, 'newChat', f => ({
      'tap menu-button': () => { f.device.screen = 'drawer'; },
      [`tap ${ROW}`]: () => {
        f.device.screen = ++rows === 1 ? 'newChat' : 'conversation';
        if (rows === 1) f.hold(f.timers.now() + readEnds);
      },
    }));
    assert.equal(await f.ended(f.reopening), null);
    assert.deepEqual(f.names(), ['launch', 'tap menu-button', `tap ${ROW}`, 'tap menu-button', `tap ${ROW}`]);
    assert.equal(f.sent[3][0] - f.sent[2][0], opens);
  }
});

test('the pill has to hold for 8 seconds without a break: any other read starts it over', async () => {
  for (const between of ['nothing', 'otherApp', 'newChat', 'oldDrawer', 'systemUiStalled', 'a refused read']) {
    let shownAgain;
    const f = await reopen({ row: 'none' }, 'conversation', ({ device, until, timers }) => ({ launch: () => {
      device.screen = until(6 * S, 'conversation', () => {
        device.screen = () => { shownAgain ??= timers.now(); return 'conversation'; };
        if (between === 'a refused read') throw refused();
        return between;
      });
    } }));
    const { failure, at } = await f.end(f.reopening);
    assert.equal(failure, null, between);
    passed(shownAgain, at, 8 * S);
  }
});

test('another app in front is launched over every 20 seconds, also when a launch failed, within the one wait', async () => {
  let launches = 0;
  const f = await reopen({}, 'conversation', ({ device, until }) => ({ launch: () => {
    launches++;
    // The pill lets the start settle; then another app takes the front.
    if (launches === 1) device.screen = until(READ + 1, 'conversation', () => 'otherApp');
    if (launches === 2) throw refused();
  } }));
  const { failure, at } = await f.end(f.reopening);
  assertSame(failure, anInstanceOf(WaitTimedOut, { timeout: 180 * S }));
  assert.deepEqual(f.names(), Array(9).fill('launch'));
  for (const [i, [sentAt]] of f.sent.entries()) if (i > 0) passed(f.sent[i - 1][0], sentAt, 20 * S);
  passed(f.sent[0][0], at, 180 * S);
});

test('an app another one took the front from is launched again once its launch had 20 seconds', async () => {
  for (const [readEnds, launches] of edges(20 * S)) {
    const f = await reopen({}, 'conversation', f => ({ launch: () => {
      const at = f.timers.now();
      // The pill lets the start settle; then another app takes the front.
      f.device.screen = f.sent.length > 1 ? 'conversation'
        : f.until(READ + 1, 'conversation', () => { f.hold(at + readEnds); return 'otherApp'; });
    } }));
    assert.equal(await f.ended(f.reopening), null);
    assert.deepEqual(f.names(), ['launch', 'launch']);
    assert.equal(f.sent[1][0] - f.sent[0][0], launches);
  }
});

test('an app started again over another one is left alone until it settled, and knows nothing of the row tapped before', async () => {
  let launches = 0;
  const f = await reopen({}, 'drawer', f => ({
    // The app shows the conversation for a moment, which settles it, and then its drawer.
    launch: () => { f.device.screen = ++launches === 1 ? f.until(READ + 1, 'conversation', () => 'drawer') : 'drawer'; },
    [`tap ${ROW}`]: () => { f.device.screen = launches === 1 ? 'otherApp' : 'conversation'; },
  }));
  assert.equal(await f.ended(f.reopening), null);
  assert.deepEqual(f.names(), ['launch', `tap ${ROW}`, 'launch', `tap ${ROW}`]);
  passed(f.sent[2][0], f.sent[3][0], 30 * S, 2);
});

test('an empty screen is waited out, never launched over', async () => {
  const f = await reopen({}, 'conversation', f => ({ launch: () => {
    f.device.screen = f.until(READ + 1, 'conversation', () => (f.timers.now() - f.sent[0][0] < 60 * S ? 'nothing' : 'conversation'));
  } }));
  assert.equal(await f.ended(f.reopening), null);
  assert.deepEqual(f.names(), ['launch']);
});

test('an interrupt while the drawer settles ends the way there: nothing more is sent', async () => {
  const interrupt = new Error('interrupt');
  const f = await reopen({}, 'drawer', f => ({ [`tap ${ROW}`]: () => { f.timers.setTimeout(() => { f.check.abort(interrupt); }, S); } }));
  assert.equal(await f.ended(f.reopening), interrupt);
  assert.deepEqual(f.names(), ['launch', `tap ${ROW}`]);
});

test('whatever a check looks for, a system dialog and a second sheet are answered first', async () => {
  const f = setup();
  const phone = await f.opened();
  const wait = 'tap android:id/aerr_wait';
  let waits = 0;
  // The dialog lies over the sheet: it is answered first, and the sheet once it is gone.
  f.device.screen = 'stalledOverSheet';
  f.device.on[wait] = () => { assert.deepEqual(f.trail.pluginApprovals, []); if (++waits === 1) throw refused(); f.device.screen = 'sheet'; };
  f.device.on[ALLOW] = () => { f.device.screen = 'conversation'; };
  const finding = phone.find(tree => pillOf(tree, PILL_TITLE), 'the pill', f.check.signal);
  assert.equal(await f.ended(finding), null);
  assert.deepEqual(await finding, pillOf(uiTree(SCREENS.conversation), PILL_TITLE), 'what the check picked');
  assert.deepEqual(f.names(), [wait, wait, ALLOW]);
  assert.deepEqual(f.trail, { systemDialogs: [alertTitle('stalledOverSheet')], pluginApprovals: [cleared] });
});

test('a check that ends with a sheet up is that approval\'s failure, also once the sheet is out of sight', async () => {
  for (const hidden of [false, true]) {
    const f = setup();
    const phone = await f.opened();
    let reads = 0;
    f.device.screen = () => (hidden && ++reads > 1 ? 'otherApp' : 'sheetNoButton');
    assertSame(await f.ended(phone.find(() => true, LOOKED_FOR, f.check.signal, 5 * S)),
      anInstanceOf(PluginApprovalError, { cause: anInstanceOf(WaitTimedOut, { label: LOOKED_FOR, timeout: 5 * S }) }));
  }
});

test('what a wait sends is cut with the wait, and what a check sends itself only by the check', async () => {
  const wait = 'tap android:id/aerr_wait';
  for (const [screen, command, look] of [
    ['conversation', 'read', (phone, signal) => phone.find(() => null, LOOKED_FOR, signal)],
    ['systemUiStalled', wait, (phone, signal) => phone.find(() => null, LOOKED_FOR, signal)],
    ['sheet', ALLOW, (phone, signal) => phone.find(() => null, LOOKED_FOR, signal)],
    ['newChat', 'tap menu-button', (phone, signal) => phone.reopen(signal)],
    ['drawer', `tap ${ROW}`, (phone, signal) => phone.reopen(signal)],
  ]) {
    const f = setup();
    const phone = await f.opened();
    f.device.screen = screen;
    f.device.on.launch = (signal) => { assert.equal(signal, f.check.signal); };
    let given;
    f.device.on[command] = (signal) => { given = signal; return new Promise((resolve, reject) => { signal.addEventListener('abort', () => { reject(signal.reason); }); }); };
    assert.notEqual(await f.ended(look(phone, f.check.signal)), null, command);
    assert.deepEqual([given.aborted, f.check.signal.aborted], [true, false], command);
  }
  const f = setup();
  const phone = await f.opened();
  f.device.on['tap menu-button'] = (signal) => { assert.equal(signal, f.check.signal); };
  assert.equal(await f.ended(phone.tap(tree => nodeById(tree, 'menu-button'), 'the menu', f.check.signal)), null);
});

test('a crash of the app fails the check and stays on the screen', async () => {
  const f = setup();
  const phone = await f.opened();
  f.device.screen = 'crashed';
  assertSame(await f.ended(phone.tap(() => assert.fail('nothing ordinary is shown'), 'the pill', f.check.signal)),
    anInstanceOf(AppCrashed, { title: alertTitle('crashed') }));
  assert.deepEqual(f.names(), []);
  assert.deepEqual(f.trail.systemDialogs, []);
});

test('a wait ends at the check\'s own limit with the last refusal, and another failure ends it at once', async () => {
  const f = setup();
  const phone = await f.opened();
  const failure = refused();
  f.device.screen = () => { throw failure; };
  assertSame(await f.ended(phone.find(() => true, LOOKED_FOR, f.check.signal, 5 * S)),
    anInstanceOf(WaitTimedOut, { label: LOOKED_FOR, timeout: 5 * S, cause: failure }));
  f.device.screen = 'conversation';
  assertSame(await f.ended(phone.find(() => null, LOOKED_FOR, f.check.signal)), anInstanceOf(WaitTimedOut, { timeout: 120 * S }));
  const other = new Error('spawn adb ENOENT');
  f.device.screen = () => { throw other; };
  assert.equal(await f.ended(phone.find(() => true, LOOKED_FOR, f.check.signal)), other);
});

test('a control is tapped once: a tap adb refuses is the check\'s failure', async () => {
  const f = setup();
  const phone = await f.opened();
  const menu = tree => nodeById(tree, 'menu-button');
  assert.equal(await f.ended(phone.tap(menu, 'the menu', f.check.signal)), null);
  const failure = refused();
  f.device.on['tap menu-button'] = () => { throw failure; };
  assert.equal(await f.ended(phone.tap(menu, 'the menu', f.check.signal)), failure);
  assert.deepEqual(f.names(), ['tap menu-button', 'tap menu-button']);
});
