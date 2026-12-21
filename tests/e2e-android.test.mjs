import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { CommandFailed } from './simulation/process-tree.mjs';
import { TimedOut } from './simulation/scope.mjs';
import { adbRefused, allNodes, avdFor, nodeById, pillOf, uiTree } from './e2e/android-ui.mjs';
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

// The run keeps its AVD between runs, so the name must say which image it has:
// an AVD made from another image is never booted in its place.
test('each system image has an AVD of its own, named with the characters an AVD name may hold', () => {
  const images = ['system-images;android-34;google_apis;x86_64', 'system-images;android-35;google_apis;x86_64',
    'system-images;android-34;google_apis_playstore;x86_64', 'system-images;android-34;google_apis;arm64-v8a'];
  const names = images.map(avdFor);
  assert.equal(new Set(names).size, images.length);
  for (const name of names) assert.match(name, /^[A-Za-z0-9._-]+$/);
  assert.equal(avdFor(images[0]), names[0]);
});
