import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { CommandFailed } from './simulation/process-tree.mjs';
import { TimedOut } from './simulation/scope.mjs';
import { APPROVAL_OBSERVE_MS, APPROVAL_SETTLE_MS, ApprovalStuck, AppCrashed, LAUNCH_MS, PILL_HOLD_MS, SELECT_SETTLE_MS, UnexpectedApproval, adbRefused, allNodes,
  approvalFailed, approvalSheet, approvalStep, avdFor, conversationMove, drawerOpen, nodeById, pillOf, readable, ready, settleStep, started, systemDialog,
  uiTree, watching } from './e2e/android-ui.mjs';
import { PluginApprovalError } from './simulation/ui.mjs';
import { anInstanceOf, sameAs } from './support/same.ts';
import { CONTROL_IDS, PILL_TITLE } from '../client/controls.ts';

// What uiautomator read from the released Paseo 0.16.2 app on an emulator: a
// conversation with the plugin's pill, its popover closed.
const dump = name => readFile(new URL(`fixtures/android/${name}`, import.meta.url), 'utf8');

test('adb counts as refusing only when it answered with an exit code or its own limit cut it', () => {
  const answered = new CommandFailed('adb shell', { code: 1, signal: null, stdout: '', stderr: 'error: device offline' });
  assert.equal(adbRefused(answered), true);
  const timedOut = new CommandFailed('adb shell', { code: null, signal: 'SIGKILL', stdout: '', stderr: '',
    cause: new TimedOut('adb shell', 1), cut: 'timeout' });
  assert.equal(adbRefused(timedOut), true);
  // The run's own signal cut it: the run is ending, and nothing is retried.
  const interrupted = new CommandFailed('adb shell', { code: null, signal: 'SIGKILL', stdout: '', stderr: '',
    cause: new Error('interrupt'), cut: 'signal' });
  assert.equal(adbRefused(interrupted), false);
  // An exit code with broken input or output left open is not a refusal: the
  // command's own pipes failed.
  const brokenPipe = new CommandFailed('adb shell', { code: 1, signal: null, stdout: '', stderr: '',
    io: Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }) });
  assert.equal(adbRefused(brokenPipe), false);
  // Its own limit cut it, but its pipes failed too: that failure is not hidden by a retry.
  const cutAndBroken = new CommandFailed('adb shell', { code: null, signal: 'SIGKILL', stdout: '', stderr: '',
    cause: new TimedOut('adb shell', 1), cut: 'timeout', io: Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }) });
  assert.equal(adbRefused(cutAndBroken), false);
  // A command that could not start is not the device answering.
  assert.equal(adbRefused(Object.assign(new Error('spawn adb ENOENT'), { code: 'ENOENT' })), false);
});

test('the dump reads as a tree: every node with its ID, label, class and centre', async () => {
  const tree = uiTree(await dump('paseo-0.16.2-conversation.xml'));
  assert.equal([...allNodes(tree)].length, 172);
  // Paseo's own test ID is the node's resource-id as written.
  const menu = nodeById(tree, 'menu-button');
  assert.deepEqual({ desc: menu.desc, cls: menu.cls, pkg: menu.pkg, x: menu.x, y: menu.y },
    { desc: 'Open menu', cls: 'android.widget.Button', pkg: 'sh.paseo', x: 89.5, y: 222.5 });
  assert.equal(nodeById(tree, 'workspace-header-title').text, 'Auto Compact simulation');
  assert.equal(nodeById(tree, CONTROL_IDS.skip), null, 'the popover is closed in this dump');
});

test('the pill is the node described by the pill title, and its label is the text inside it', async () => {
  const tree = uiTree(await dump('paseo-0.16.2-conversation.xml'));
  const pill = pillOf(tree, PILL_TITLE);
  assert.equal(pill.label, 'Compact 43m');
  assert.deepEqual({ cls: pill.node.cls, x: pill.node.x, y: pill.node.y }, { cls: 'android.widget.Button', x: 245, y: 2001 });
  // The conversation's title starts with the same words; only the exact title is the pill.
  assert.equal(pillOf(tree, 'Auto Compact sim'), null);
});

test('attribute values are read as XML writes them', () => {
  const tree = uiTree('<?xml version=\'1.0\' encoding=\'UTF-8\' standalone=\'yes\' ?><hierarchy rotation="0">' +
    '<node text="Skip &amp; undo &lt;now&gt;" resource-id="a&quot;b" class="c" package="p" content-desc="It&apos;s &#233;" ' +
    'bounds="[0,0][10,20]" /></hierarchy>UI hierchary dumped to: /dev/tty');
  const [node] = [...allNodes(tree)].filter(n => n.cls === 'c');
  assert.deepEqual({ text: node.text, id: node.resourceId, desc: node.desc, x: node.x, y: node.y },
    { text: 'Skip & undo <now>', id: 'a"b', desc: 'It\'s é', x: 5, y: 10 });
});

// The dialogs below are what a run read when a system app stalled, a system app
// crashed and the Paseo app crashed. While one is up, the dump holds nothing else.
test('an app that does not respond is waited for: the dialog is answered with its Wait button', async () => {
  const { title, answer } = systemDialog(uiTree(await dump('system-ui-not-responding.xml')), 'Paseo');
  assert.deepEqual({ title, id: answer.resourceId, x: answer.x, y: answer.y },
    { title: 'System UI isn\'t responding', id: 'android:id/aerr_wait', x: 540, y: 1395 });
});

test('the app under test is waited for too: not responding is no crash', async () => {
  const { title, answer } = systemDialog(uiTree(await dump('system-ui-not-responding.xml')), 'System UI');
  assert.deepEqual({ title, id: answer.resourceId }, { title: 'System UI isn\'t responding', id: 'android:id/aerr_wait' });
});

test('the system process is not waited for: its dialog comes back after every Wait, so it is closed', async () => {
  const { title, answer } = systemDialog(uiTree(await dump('system-process-not-responding.xml')), 'Paseo');
  assert.deepEqual({ title, id: answer.resourceId, x: answer.x, y: answer.y },
    { title: 'Process system isn\'t responding', id: 'android:id/aerr_close', x: 540, y: 1265 });
});

test('a system app that crashed offers no Wait: the dialog is answered with its Close button', async () => {
  const { title, answer } = systemDialog(uiTree(await dump('bluetooth-crashed.xml')), 'Paseo');
  assert.deepEqual({ title, id: answer.resourceId, x: answer.x, y: answer.y },
    { title: 'Bluetooth keeps stopping', id: 'android:id/aerr_close', x: 540, y: 1363 });
});

test('the dialog and its buttons are read by their IDs, whatever they say', async () => {
  // Each label is changed in the captured dump, so a reader of the English words finds nothing.
  const relabelled = async (name, labels) => {
    let xml = await dump(name);
    for (const [from, to] of Object.entries(labels)) {
      assert.equal(xml.split(`text="${from}"`).length, 2, `one node says ${from}`);
      xml = xml.replace(`text="${from}"`, `text="${to}"`);
    }
    const { title, answer } = systemDialog(uiTree(xml), 'Paseo');
    return { title, id: answer.resourceId };
  };
  assert.deepEqual(await relabelled('system-ui-not-responding.xml',
    { 'System UI isn\'t responding': '시스템 UI 응답 없음', 'Close app': '앱 닫기', Wait: '대기' }),
  { title: '시스템 UI 응답 없음', id: 'android:id/aerr_wait' });
  assert.deepEqual(await relabelled('bluetooth-crashed.xml',
    { 'Bluetooth keeps stopping': '블루투스 중지됨', 'App info': '앱 정보', 'Close app': '앱 닫기' }),
  { title: '블루투스 중지됨', id: 'android:id/aerr_close' });
});

test('a crash of the app under test is a failure, never a dialog to close', async () => {
  const tree = uiTree(await dump('paseo-crashed.xml'));
  assert.throws(() => systemDialog(tree, 'Paseo'),
    sameAs(anInstanceOf(AppCrashed, { title: 'Paseo keeps stopping' })));
  // The name is matched as a whole word, not as the start of one.
  assert.equal(systemDialog(tree, 'Pas').title, 'Paseo keeps stopping');
});

test('a screen of the app is no system dialog, whatever its text says', async () => {
  assert.equal(systemDialog(uiTree(await dump('paseo-0.16.2-conversation.xml')), 'Paseo'), null);
  // The words of a real dialog, buttons included, on nodes that are not the system's.
  for (const name of ['system-ui-not-responding.xml', 'bluetooth-crashed.xml', 'paseo-crashed.xml'])
    assert.equal(systemDialog(uiTree((await dump(name)).replaceAll('resource-id="android:id/', 'resource-id="app-')), 'Paseo'), null);
  assert.equal(systemDialog(uiTree('ERROR: null root node returned by UiTestAutomationBridge.'), 'Paseo'), null);
});

// The screens below are the 0.21.1 app's while it asks to approve the plugin, and both apps' drawers.
// In these dumps attributes this reader does not use are left out.
const screens = {
  newChat: 'paseo-0.21.1-new-chat.xml', sheet: 'paseo-0.21.1-sheet-over-new-chat.xml', sheetOverDrawer: 'paseo-0.21.1-sheet-over-drawer.xml',
  drawer: 'paseo-0.21.1-drawer-over-conversation.xml', oldDrawer: 'paseo-0.16.2-drawer.xml', conversation: 'paseo-0.16.2-conversation.xml',
};
const screenOf = async name => uiTree(await dump(screens[name]));
// What a dump holds while the app is not there: nothing at all, or another app.
const empty = uiTree('ERROR: null root node returned by UiTestAutomationBridge.');
const otherApp = uiTree('<hierarchy><node class="c" package="com.android.launcher3" content-desc="Paseo" bounds="[0,0][10,10]" /></hierarchy>');
const subject = { plugin: 'auto-compact-for-claude', host: 'srv_BBLsqN179e6i' };

test('the approval sheet is read by its test IDs, over a chat and over the drawer', async () => {
  const read = async name => { const sheet = approvalSheet(await screenOf(name));
    return sheet && { allow: { id: sheet.allow.resourceId, x: sheet.allow.x, y: sheet.allow.y }, plugin: sheet.plugin, host: sheet.host }; };
  const allow = { id: 'plugin-execution-approval-allow', x: 784, y: 1867.5 };
  const plugin = 'Auto Compact for Claude (auto-compact-for-claude)';
  assert.deepEqual(await read('sheet'), { allow, plugin, host: 'localhost (srv_BBLsqN179e6i)' });
  assert.deepEqual(await read('sheetOverDrawer'), { allow, plugin, host: 'localhost (srv_otHUChPjen0G)' });
  for (const name of ['newChat', 'drawer', 'oldDrawer', 'conversation']) assert.equal(await read(name), null, name);
  // Whatever the screen says, the IDs decide: every label but the plugin's and the host's is changed, or every ID is.
  const named = [plugin, 'localhost (srv_BBLsqN179e6i)'];
  const relabelled = (await dump(screens.sheet)).replaceAll(/(content-desc|text)="([^"]*)"/g,
    (whole, name, value) => (named.includes(value) ? whole : `${name}="다른 말"`));
  assert.equal(approvalStep(null, uiTree(relabelled), { subject, now: 1 }).node.resourceId, 'plugin-execution-approval-allow');
  assert.equal(approvalSheet(uiTree((await dump(screens.sheet)).replaceAll('resource-id="plugin-', 'resource-id="other-'))), null);
});

test('the drawer is read by a test ID both apps have, whatever it says', async () => {
  for (const [name, open] of [['drawer', true], ['oldDrawer', true], ['sheetOverDrawer', true], ['newChat', false], ['sheet', false],
    ['conversation', false]]) assert.equal(drawerOpen(await screenOf(name)), open, name);
  for (const name of ['drawer', 'oldDrawer']) {
    const xml = await dump(screens[name]);
    assert.equal(drawerOpen(uiTree(xml.replaceAll(/(content-desc|text)="[^"]*"/g, '$1="다른 말"'))), true, name);
    assert.equal(drawerOpen(uiTree(xml.replaceAll('resource-id="sidebar-', 'resource-id="other-'))), false, name);
  }
});

test('a sheet is allowed once, waited for until it is gone, and only then counts as cleared', async () => {
  const sheet = await screenOf('sheet');
  const first = approvalStep(null, sheet, { subject, now: 1000 });
  assert.deepEqual({ kind: first.kind, id: first.node.resourceId, state: first.state },
    { kind: 'allow', id: 'plugin-execution-approval-allow', state: { since: 1000, allowed: false } });
  // The tap was taken: the sheet closing, or a lost tap, is never tapped again.
  const allowed = { ...first.state, allowed: true };
  const waiting = approvalStep(allowed, sheet, { subject, now: 2000 });
  assert.deepEqual(waiting, { state: allowed, kind: 'wait' });
  assert.deepEqual(approvalStep(allowed, await screenOf('newChat'), { subject, now: 3000 }), { state: null, kind: 'cleared' });
  // A sheet after that is a new one.
  assert.deepEqual(approvalStep(null, sheet, { subject, now: 9000 }).state, { since: 9000, allowed: false });
});

test('an app with no sheet shows an ordinary screen, and a sheet that goes unanswered is not approved', async () => {
  for (const name of ['newChat', 'drawer', 'oldDrawer', 'conversation'])
    assert.deepEqual(approvalStep(null, await screenOf(name), { subject, now: 5 }), { state: null, kind: 'absent' }, name);
  const unanswered = { since: 1, allowed: false };
  assert.deepEqual(approvalStep(unanswered, await screenOf('newChat'), { subject, now: 5 }), { state: null, kind: 'absent' });
});

test('a read with nothing of the app proves neither that a sheet is gone nor that none is up', () => {
  for (const allowed of [true, false]) for (const tree of [empty, otherApp]) {
    const state = { since: 1, allowed };
    assert.deepEqual(approvalStep(state, tree, { subject, now: 5 }), { state, kind: 'wait' });
  }
  for (const tree of [empty, otherApp]) assert.deepEqual(approvalStep(null, tree, { subject, now: 5 }), { state: null, kind: 'absent' });
});

test('a sheet without its button yet is waited for, from when it was first seen', async () => {
  const unready = uiTree((await dump(screens.sheet)).replaceAll('plugin-execution-approval-allow', 'other'));
  const first = approvalStep(null, unready, { subject, now: 1000 });
  assert.deepEqual(first, { state: { since: 1000, allowed: false }, kind: 'wait' });
  const ready = approvalStep(first.state, await screenOf('sheet'), { subject, now: 2000 });
  assert.deepEqual({ kind: ready.kind, state: ready.state }, { kind: 'allow', state: { since: 1000, allowed: false } });
});

test('a sheet still up at its limit is a failed approval, tapped or not', async () => {
  const sheet = await screenOf('sheet');
  for (const allowed of [true, false]) {
    const state = { since: 1000, allowed };
    assert.equal(approvalStep(state, sheet, { subject, now: 1000 + APPROVAL_SETTLE_MS - 1 }).kind, allowed ? 'wait' : 'allow');
    assert.throws(() => approvalStep(state, sheet, { subject, now: 1000 + APPROVAL_SETTLE_MS }),
      sameAs(anInstanceOf(PluginApprovalError, { cause: anInstanceOf(ApprovalStuck, { allowed }) })));
  }
});

test('a sheet for another plugin or another host is never allowed', async () => {
  const sheet = await screenOf('sheet');
  // The ID is the whole name in the brackets, not a part of it.
  for (const other of [{ ...subject, plugin: 'compact-for-claude' }, { ...subject, host: 'srv_otHUChPjen0G' }])
    assert.throws(() => approvalStep(null, sheet, { subject: other, now: 1 }), sameAs(anInstanceOf(PluginApprovalError, {
      cause: anInstanceOf(UnexpectedApproval, { plugin: 'Auto Compact for Claude (auto-compact-for-claude)', host: 'localhost (srv_BBLsqN179e6i)' }) })));
  // A plugin or a host without a name of its own is shown as its bare ID.
  const bare = uiTree((await dump(screens.sheet)).replace('Auto Compact for Claude (auto-compact-for-claude)', 'auto-compact-for-claude')
    .replace('localhost (srv_BBLsqN179e6i)', 'srv_BBLsqN179e6i'));
  assert.equal(approvalStep(null, bare, { subject, now: 1 }).kind, 'allow');
});

const newRow = 'sidebar-workspace-row-srv_m323b0faaNue:wks_81643649eb3d7595';
const oldRow = 'sidebar-workspace-row-srv_soDGYzAacNbU:wks_56928229fae3784b';
// What the run does next, as the ID it taps or the kind of move.
// By default the app was last launched a minute before.
const moveOf = (state, tree, { row = newRow, now = 1000, launchedAt = now - 60_000 } = {}) => {
  const { kind, node, state: next } = conversationMove(state, tree, { row, pill: PILL_TITLE, now, launchedAt });
  return { move: node?.resourceId ?? kind, state: next };
};

test('the conversation is opened by its own row in both drawers, not by a title that reads the same', async () => {
  // Behind the 0.21.1 drawer the conversation's header has the same title, earlier on the screen.
  const drawer = await screenOf('drawer');
  const title = nodeById(drawer, newRow).desc;
  assert.equal([...allNodes(drawer)].find(n => [n.text, n.desc].includes(title)).resourceId, 'workspace-header-title');
  assert.equal(moveOf(null, await screenOf('drawer')).move, newRow);
  assert.equal(moveOf(null, await screenOf('oldDrawer'), { row: oldRow }).move, oldRow);
  // Another conversation's row is not taken in its place.
  assert.equal(moveOf(null, await screenOf('drawer'), { row: oldRow }).move, 'wait');
});

test('a drawer that stays open after the row was tapped is left, then the row is tapped again', async () => {
  for (const [name, row, leave] of [['drawer', newRow, 'back'], ['oldDrawer', oldRow, 'sidebar-close']]) {
    const tree = await screenOf(name);
    const tapped = moveOf(null, tree, { row });
    const left = moveOf(tapped.state, tree, { row, now: 2000 });
    assert.equal(left.move, leave);
    assert.equal(moveOf(left.state, tree, { row, now: 3000 }).move, row);
  }
});

test('Back is pressed only on an open drawer whose row was tapped: anywhere else it can leave the app', async () => {
  const { state } = moveOf(null, await screenOf('drawer'));
  for (const tree of [await screenOf('newChat'), await screenOf('conversation'), otherApp, empty, null])
    for (const now of [1001, 1000 + SELECT_SETTLE_MS]) assert.notEqual(moveOf(state, tree, { now }).move, 'back');
  // The row tapped in one drawer says nothing about the next one.
  const closed = moveOf(state, await screenOf('newChat'), { now: 1001 });
  assert.equal(moveOf(closed.state, await screenOf('drawer'), { now: 1002 }).move, newRow);
});

test('without the drawer the menu is opened, once a selected conversation had its time to show', async () => {
  const chat = await screenOf('newChat');
  assert.equal(moveOf(null, chat).move, 'menu-button');
  const { state } = moveOf(null, await screenOf('drawer'), { now: 1000 });
  assert.equal(moveOf(state, chat, { now: 1000 + SELECT_SETTLE_MS - 1 }).move, 'wait');
  assert.equal(moveOf(state, chat, { now: 1000 + SELECT_SETTLE_MS }).move, 'menu-button');
});

test('the conversation is open once its pill held over reads in a row, the drawer closed', async () => {
  const conversation = await screenOf('conversation');
  const first = moveOf(null, conversation, { now: 1000 });
  assert.equal(first.move, 'wait');
  const held = moveOf(first.state, conversation, { now: 1000 + PILL_HOLD_MS - 1 });
  assert.equal(held.move, 'wait');
  assert.equal(moveOf(held.state, conversation, { now: 1000 + PILL_HOLD_MS }).move, 'done');
  // Any other read starts the hold over: a dialog or the sheet (no ordinary screen), nothing, another app, a new chat, the drawer.
  for (const tree of [null, empty, otherApp, await screenOf('newChat'), await screenOf('oldDrawer')]) {
    const broken = moveOf(first.state, tree, { now: 2000 });
    assert.equal(moveOf(broken.state, conversation, { now: 1000 + PILL_HOLD_MS }).move, 'wait');
  }
});

test('the app is started again when only another app shows, and a read of nothing is waited out', async () => {
  assert.equal(moveOf(null, otherApp).move, 'launch');
  assert.equal(moveOf(null, empty).move, 'wait');
  assert.equal(moveOf(null, null).move, 'wait');
});

test('a start of the app forgets the way taken before it: its drawer gets the row and its new chat the menu at once', async () => {
  const tapped = moveOf(null, await screenOf('drawer'), { now: 1000 });
  const away = moveOf(tapped.state, otherApp, { now: 2000 });
  assert.deepEqual(away, { move: 'launch', state: null });
  assert.equal(moveOf(away.state, await screenOf('drawer'), { now: 3000 }).move, newRow);
  assert.equal(moveOf(away.state, await screenOf('newChat'), { now: 3000 }).move, 'menu-button');
});

// A start of the app as the run reads it: `settle` gives what is known after each read in `reads`, `[tree, now]`.
const settle = (start, reads) => reads.reduce((known, [tree, now]) => settleStep(known, tree, { pill: PILL_TITLE, now }), start);

test('a start knows nothing of the one before it, and its app is acted on while it cannot connect yet', async () => {
  for (const [launch, expected] of [['connect', 'required'], ['reopen', 'optional']])
    assert.deepEqual(started(launch, expected, 5), { launch, expected, launchedAt: 5, watch: null, approval: null, approved: false, route: null });
  // The first start shows the connection form, which is filled in before the app connects.
  const first = started('connect', 'required', 0);
  assert.equal(ready(first), true);
  assert.equal(ready(settle(first, [[await screenOf('newChat'), 1000]])), true);
});

test('from when it may connect, a start is not acted on until it is connected and its approval answered', async () => {
  const start = watching(started('connect', 'required', 0));
  assert.equal(ready(start), false);
  // Another app, nothing, or a screen of the app without its header: not connected yet.
  const waiting = settle(start, [[otherApp, 1000], [empty, 2000], [uiTree('<hierarchy><node class="c" package="sh.paseo" bounds="[0,0][1,1]" /></hierarchy>'), 3000]]);
  assert.deepEqual(waiting.watch, { connectedAt: null, settled: false });
  // Connected, and the pill on the screen: still not, however long, until the approval was answered.
  const connected = settle(waiting, [[await screenOf('conversation'), 4000], [await screenOf('conversation'), 600_000]]);
  assert.deepEqual(connected.watch, { connectedAt: 4000, settled: false });
  assert.equal(ready(connected), false);
  assert.equal(ready(settle({ ...connected, approved: true }, [[await screenOf('newChat'), 600_001]])), true);
});

test('a start that may show no approval is acted on once the pill shows, or 30 s after it connected', async () => {
  const start = watching(started('reopen', 'optional', 0));
  assert.equal(ready(settle(start, [[await screenOf('conversation'), 1000]])), true);
  // Counted from the connection, not from the start.
  const connected = settle(start, [[otherApp, 1000], [await screenOf('newChat'), 50_000]]);
  assert.equal(ready(settle(connected, [[await screenOf('newChat'), 79_999]])), false);
  assert.equal(ready(settle(connected, [[await screenOf('newChat'), 80_000]])), true);
  // Once acted on, a later screen does not take it back.
  assert.equal(ready(settle(start, [[await screenOf('conversation'), 1000], [await screenOf('newChat'), 1001], [otherApp, 1002]])), true);
});

test('a wait that ends while a sheet is up, or while a required sheet has not come since connecting, is a failed approval', async () => {
  const required = watching(started('connect', 'required', 0));
  const connected = settle(required, [[await screenOf('newChat'), 1000]]);
  assert.equal(approvalFailed(connected), true);
  assert.equal(approvalFailed(required), false);
  assert.equal(approvalFailed(settle(watching(started('reopen', 'optional', 0)), [[await screenOf('newChat'), 1000]])), false);
  assert.equal(approvalFailed(settle({ ...connected, approved: true }, [[await screenOf('newChat'), 2000]])), false);
  assert.equal(approvalFailed({ ...started('reopen', 'optional', 0), approval: { since: 1000, allowed: true } }), true);
});

test('another app in front is launched over once the last launch had its time to bring the app up', () => {
  assert.equal(moveOf(null, otherApp, { launchedAt: 1000, now: 1000 + LAUNCH_MS - 1 }).move, 'wait');
  assert.equal(moveOf(null, otherApp, { launchedAt: 1000, now: 1000 + LAUNCH_MS }).move, 'launch');
});

test('before its start settled, a read is acted on only if it has nothing of the app: it says the app is not in front', async () => {
  const start = watching(started('reopen', 'optional', 0));
  for (const [tree, shown] of [[await screenOf('newChat'), false], [await screenOf('drawer'), false], [otherApp, true], [empty, true]])
    assert.equal(readable(start, tree), shown);
  const settled = settle(start, [[await screenOf('conversation'), 1000]]);
  for (const tree of [await screenOf('newChat'), await screenOf('drawer'), otherApp, empty]) assert.equal(readable(settled, tree), true);
});

test('the approval and navigation limits keep their agreed values', () => {
  assert.equal(LAUNCH_MS, 20_000);
  assert.equal(APPROVAL_SETTLE_MS, 20_000);
  assert.equal(APPROVAL_OBSERVE_MS, 30_000);
  assert.equal(PILL_HOLD_MS, 8_000);
  assert.equal(SELECT_SETTLE_MS, 30_000);
});

// The run keeps its AVD between runs, so the name must say which image it has:
// an AVD made from another image is never booted in its place.
test('each system image has an AVD of its own, named with the characters an AVD name may hold', () => {
  const images = ['system-images;android-34;google_apis;x86_64', 'system-images;android-35;google_apis;x86_64',
    'system-images;android-34;google_atd;x86_64', 'system-images;android-34;google_apis;arm64-v8a'];
  const names = images.map(avdFor);
  assert.equal(new Set(names).size, images.length);
  for (const name of names) assert.match(name, /^[A-Za-z0-9._-]+$/);
  assert.equal(avdFor(images[0]), names[0]);
});
