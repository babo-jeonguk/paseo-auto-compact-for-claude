// What the Android E2E reads from the device: uiautomator's dump of the screen
// as a tree, the system's own error dialog and Paseo's plugin approval sheet over
// it, the AVD it runs on, and whether a failed adb command was the device
// refusing. What the run does about it is in android-conversation.mjs.
import { CommandFailed, exitedOnItsOwn } from '../simulation/process-tree.mjs';

// The AVD the run keeps for one system image, by a name that says which: an
// AVD made from another image is not this one.
export const avdFor = image => `auto-compact-e2e-${image.replace(/[^A-Za-z0-9._-]+/g, '-')}`;

// The device is not answering yet: adb exited with an exit code and nothing
// else of it failed (no device, or the device refused), or its own limit cut
// it with no I/O failure beside it. A command the run's signal cut, one whose
// pipes failed, or one that could not start is not that, and is never retried.
export const adbRefused = error => exitedOnItsOwn(error) ||
  (error instanceof CommandFailed && error.cut === 'timeout' && error.io === undefined);

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: '\'' };
const decoded = value => value.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, name) =>
  name[0] === '#' ? String.fromCodePoint(Number(name[1] === 'x' || name[1] === 'X' ? `0${name.slice(1)}` : name.slice(1)))
    : ENTITIES[name] ?? whole);
const attributes = tag => Object.fromEntries([...tag.matchAll(/([\w-]+)="([^"]*)"/g)].map(([, name, value]) => [name, decoded(value)]));

// A node of the screen: its resource-id (a React Native test ID as written),
// accessibility description, text, class and package, the centre of its
// bounds, and its children in order.
function nodeOf(tag) {
  const a = attributes(tag);
  const [x1, y1, x2, y2] = (a.bounds?.match(/-?\d+/g) ?? []).map(Number);
  return { resourceId: a['resource-id'] ?? '', desc: a['content-desc'] ?? '', text: a.text ?? '', cls: a.class ?? '',
    pkg: a.package ?? '', x: (x1 + x2) / 2, y: (y1 + y2) / 2, children: [] };
}

// The screen uiautomator dumped, as a tree under one root. Output after the
// closing tag (the dump's own "dumped to" line) is not part of it.
export function uiTree(xml) {
  const root = { resourceId: '', desc: '', text: '', cls: '', pkg: '', x: NaN, y: NaN, children: [] };
  const open = [root];
  for (const [tag] of xml.matchAll(/<\/?node\b[^>]*>/g)) {
    if (tag.startsWith('</')) {
      if (open.length > 1) open.pop();
      continue;
    }
    const node = nodeOf(tag);
    open.at(-1).children.push(node);
    if (!tag.endsWith('/>')) open.push(node);
  }
  return root;
}

// A dump that holds no screen at all, so nothing can be said of what the device
// shows. `output` says what came instead: `killed` when the device ended the
// dump, `no-root` when it had no window to read, `other` for anything else.
export class ScreenUnread extends Error {
  name = 'ScreenUnread';

  constructor(output) {
    super(`The device gave no screen to read: ${output}`);
    this.output = output;
  }
}

// The ScreenUnread for a dump without a screen, or null when it held one.
export function screenUnread(output, tree) {
  if (tree.children.length > 0) return null;
  return new ScreenUnread(/^\s*Killed\s*$/.test(output) ? 'killed' : output.includes('null root node') ? 'no-root' : 'other');
}

// Every node under `node`, depth first, in screen order.
export function* allNodes(node) {
  for (const child of node.children) {
    yield child;
    yield* allNodes(child);
  }
}

// The first node with resource-id `id`, or null.
export const nodeById = (tree, id) => [...allNodes(tree)].find(node => node.resourceId === id) ?? null;

// The composer pill: the node whose description is exactly `title`, with its
// label, the first text inside it; or null when no such node is on screen.
export function pillOf(tree, title) {
  const node = [...allNodes(tree)].find(candidate => candidate.desc === title);
  if (!node) return null;
  return { node, label: [...allNodes(node)].find(child => child.text)?.text ?? '' };
}

// The app under test crashed: Android's dialog names it. The crash is the
// check's result, so the dialog is left on the screen for the diagnostics.
export class AppCrashed extends Error {
  name = 'AppCrashed';

  constructor(title) {
    super(`The app under test crashed: ${title}`);
    this.title = title;
  }
}

// The name Android's dialog gives its own system process.
const SYSTEM_PROCESS = 'Process system';

// Android's own error dialog, when that is what the screen shows, or null: its
// `title` and the button that `answer`s it. An app that does not respond is
// waited for; a crash offers no Wait and is closed. The system process is closed
// too: its dialog can come back after every Wait, and Close only ends the dialog,
// since Android never kills that process for it. A crash of the app named `app`
// throws `AppCrashed`. The dialog says whose it is only in its title, which starts
// with the name on the English device the run boots.
export function systemDialog(tree, app) {
  const close = nodeById(tree, 'android:id/aerr_close');
  if (!close) return null;
  const title = nodeById(tree, 'android:id/alertTitle')?.text ?? '';
  const about = name => title.startsWith(`${name} `);
  const wait = nodeById(tree, 'android:id/aerr_wait');
  if (!wait && about(app)) throw new AppCrashed(title);
  return { title, answer: wait && !about(SYSTEM_PROCESS) ? wait : close };
}

// The app under test, as uiautomator names the owner of a node.
export const PACKAGE = 'sh.paseo';

// Paseo's plugin approval sheet (0.19 and later), or null when it is not up: its
// Allow button, null while it is not there yet, and the plugin and host it names.
// What is behind the sheet stays in the dump.
export function approvalSheet(tree) {
  const nodes = [...allNodes(tree)].filter(node => node.resourceId.startsWith('plugin-execution-approval'));
  if (!nodes.length) return null;
  const part = name => nodes.find(node => node.resourceId === `plugin-execution-approval-${name}`) ?? null;
  return { allow: part('allow'), plugin: part('plugin')?.text ?? '', host: part('host')?.text ?? '' };
}

// Whether the app's drawer is open: its button for a new workspace is there. The
// conversation behind the drawer stays in the dump.
export const drawerOpen = tree => nodeById(tree, 'sidebar-global-new-workspace') !== null;
