import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { CommandFailed } from './simulation/process-tree.mjs';
import { TimedOut } from './simulation/scope.mjs';
import { AppCrashed, adbRefused, allNodes, avdFor, nodeById, pillOf, systemDialog, uiTree } from './e2e/android-ui.mjs';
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
