// What the Android E2E reads from the device and what it does about it:
// uiautomator's dump of the screen as a tree, the system's own error dialog and
// Paseo's plugin approval sheet over it, the way to the conversation, the AVD it
// runs on, and whether a failed adb command was the device refusing.
import { CommandFailed, exitedOnItsOwn } from '../simulation/process-tree.mjs';
import { SECOND_MS } from '../../shared/units.ts';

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

class NotImplemented extends Error {}
export class ApprovalStuck extends Error {}
export class UnexpectedApproval extends Error {}
export const APPROVAL_SETTLE_MS = 20 * SECOND_MS;
export const PILL_HOLD_MS = 8 * SECOND_MS;
export const SELECT_SETTLE_MS = 30 * SECOND_MS;
export function approvalSheet(tree) { throw new NotImplemented(tree); }
export function drawerOpen(tree) { throw new NotImplemented(tree); }
export function approvalStep(state, tree, { subject, now }) { throw new NotImplemented({ state, tree, subject, now }); }
export function conversationMove(state, tree, { row, pill, now }) { throw new NotImplemented({ state, tree, row, pill, now }); }
