// What the Android E2E reads from the device and what it does about it:
// uiautomator's dump of the screen as a tree, the system's own error dialog and
// Paseo's plugin approval sheet over it, the way to the conversation, the AVD it
// runs on, and whether a failed adb command was the device refusing.
import { CommandFailed, exitedOnItsOwn } from '../simulation/process-tree.mjs';
import { PluginApprovalError } from '../simulation/ui.mjs';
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

// The app under test, as uiautomator names the owner of a node.
export const PACKAGE = 'sh.paseo';
const ofApp = nodes => nodes.some(node => node.pkg === PACKAGE);

// How long the approval sheet may stay up from the first read that showed it. On
// the emulator it was gone by the next read after Allow, and a read takes seconds.
export const APPROVAL_SETTLE_MS = 20 * SECOND_MS;
// How long a freshly started app is watched without a tap when it may show no
// approval sheet at all: on the emulator the sheet came 8 seconds after the app
// connected, and a tap that meets it opening declines the plugin for good.
export const APPROVAL_OBSERVE_MS = 30 * SECOND_MS;

// The sheet was still up at its limit; `allowed` says whether Allow was tapped.
export class ApprovalStuck extends Error {
  name = 'ApprovalStuck';

  constructor(allowed) {
    super(`The plugin approval sheet was still up after ${APPROVAL_SETTLE_MS} ms, Allow ${allowed ? 'tapped' : 'not tapped'}`);
    this.allowed = allowed;
  }
}

// The sheet asks about something else than this run's plugin on its daemon.
export class UnexpectedApproval extends Error {
  name = 'UnexpectedApproval';

  constructor({ plugin, host }) {
    super(`The app asks to approve ${plugin} on ${host}`);
    this.plugin = plugin;
    this.host = host;
  }
}

// Paseo's plugin approval sheet (0.19 and later), or null when it is not up: its
// Allow button, null while it is not there yet, and the plugin and host it names.
// What is behind the sheet stays in the dump.
export function approvalSheet(tree) {
  const nodes = [...allNodes(tree)].filter(node => node.resourceId.startsWith('plugin-execution-approval'));
  if (!nodes.length) return null;
  const part = name => nodes.find(node => node.resourceId === `plugin-execution-approval-${name}`) ?? null;
  return { allow: part('allow'), plugin: part('plugin')?.text ?? '', host: part('host')?.text ?? '' };
}

// The sheet shows a name with its ID in brackets, or the ID alone.
const names = (shown, id) => shown === id || shown.endsWith(` (${id})`);

// What one read of the screen means for the approval of `subject`, the plugin
// and host IDs of this run. `state` is null, or what is known of the sheet since
// the read that first showed it: `since`, and whether Allow was tapped, which the
// caller sets once the device took the tap. `absent` and `cleared` are ordinary
// screens. Allow is tapped once: a sheet that is closing looks like a lost tap.
export function approvalStep(state, tree, { subject, now }) {
  const sheet = approvalSheet(tree);
  if (!sheet) {
    // Only the app itself, without the sheet, shows that the sheet is gone.
    if (state && !ofApp([...allNodes(tree)])) return { state, kind: 'wait' };
    return { state: null, kind: state?.allowed ? 'cleared' : 'absent' };
  }
  const open = state ?? { since: now, allowed: false };
  if (now - open.since >= APPROVAL_SETTLE_MS) throw new PluginApprovalError(new ApprovalStuck(open.allowed));
  if (open.allowed || !sheet.allow) return { state: open, kind: 'wait' };
  if (!names(sheet.plugin, subject.plugin) || !names(sheet.host, subject.host)) throw new PluginApprovalError(new UnexpectedApproval(sheet));
  return { state: open, kind: 'allow', node: sheet.allow };
}

// What is known of the app since one start of it (`launch`: 'connect' the first
// time, 'reopen' after, launched at `launchedAt`), which the next start replaces whole: whether it may
// connect and has settled (`watch`), its approval sheet (`approvalStep`) and
// whether one was answered, and the way taken to the conversation
// (`conversationMove`). `expected` says whether this start must ask for approval
// ('required') or may ('optional').
export const started = (launch, expected, launchedAt) => ({ launch, expected, launchedAt, watch: null, approval: null, approved: false, route: null });
// The start may connect from now on: by itself once reopened, at the Connect tap the first time.
export const watching = start => ({ ...start, watch: { connectedAt: null, settled: false } });

// The start after an ordinary screen read at `now`. Once it may connect, it is
// connected when its header's menu button shows, and settled when its approval
// was answered, or, when it may ask none, when the pill `pill` shows or
// `APPROVAL_OBSERVE_MS` passed since connecting: the sheet comes seconds after the
// app connects, and a tap that meets it opening declines the plugin for good.
export function settleStep(start, tree, { pill, now }) {
  const { watch } = start;
  if (!watch || watch.settled) return start;
  const connectedAt = watch.connectedAt ?? (nodeById(tree, 'menu-button') ? now : null);
  if (connectedAt === null) return start;
  const settled = start.approved ||
    (start.expected === 'optional' && (pillOf(tree, pill) !== null || now - connectedAt >= APPROVAL_OBSERVE_MS));
  return { ...start, watch: { connectedAt, settled } };
}
// Whether what the app shows may be acted on: not while a start that may connect has not settled.
export const ready = start => !start.watch || start.watch.settled;
// Whether the read `tree` may be acted on: the app's screens once the start is
// `ready`, and a read with nothing of the app on it at any time, since all it says
// is that the app is not in front.
export const readable = (start, tree) => ready(start) || !ofApp([...allNodes(tree)]);
// Whether a wait that ended now failed the approval: a sheet is up, or a required
// one has not been answered since the app connected.
export const approvalFailed = start => start.approval !== null ||
  (start.expected === 'required' && start.watch !== null && start.watch.connectedAt !== null && !start.watch.settled);

// Whether the app's drawer is open: its button for a new workspace is there. The
// conversation behind the drawer stays in the dump.
export const drawerOpen = tree => nodeById(tree, 'sidebar-global-new-workspace') !== null;

// How long the conversation's pill must stay on screen, with the drawer closed,
// before the conversation counts as open: after a restart the app can show the
// last conversation briefly and then move to a new chat.
export const PILL_HOLD_MS = 8 * SECOND_MS;
// How long a selected conversation may take to show its pill on the emulator
// before the drawer is opened again.
export const SELECT_SETTLE_MS = 30 * SECOND_MS;
// How long a launched app may take to come to the front before it is launched
// again: a launch adb refused may not have reached the device.
export const LAUNCH_MS = 20 * SECOND_MS;

// The next move towards the conversation whose drawer row has the test ID `row`,
// from one read of the screen (`tree`, or null when it was no ordinary screen),
// until its pill, described by `pill`, has held; the app was last launched at
// `launchedAt`. `state` starts as null; the caller keeps the returned one once the
// device took the move.
export function conversationMove(state, tree, { row, pill, now, launchedAt }) {
  const { rowTapped, selectedAt, heldSince } = state ?? { rowTapped: false, selectedAt: null, heldSince: null };
  // Any read but one that shows the pill starts the hold over.
  const waiting = { rowTapped, selectedAt, heldSince: null };
  const nodes = tree ? [...allNodes(tree)] : [];
  if (!nodes.length) return { state: waiting, kind: 'wait' };
  if (!ofApp(nodes)) {
    // The app is started again, and that start knows nothing of this one's way.
    return now - launchedAt >= LAUNCH_MS ? { state: null, kind: 'launch' } : { state: waiting, kind: 'wait' };
  }
  if (drawerOpen(tree)) {
    if (!rowTapped) {
      const node = nodeById(tree, row);
      return node ? { state: { rowTapped: true, selectedAt: now, heldSince: null }, kind: 'tap', node } : { state: waiting, kind: 'wait' };
    }
    // The drawer stayed over the selected conversation. The 0.21.1 drawer has no
    // button to close it; Back does, but on the home screen Back leaves the app.
    const node = nodeById(tree, 'sidebar-close');
    const left = { ...waiting, rowTapped: false };
    return node ? { state: left, kind: 'tap', node } : { state: left, kind: 'back' };
  }
  const closed = { ...waiting, rowTapped: false };
  if (pillOf(tree, pill)) {
    const since = heldSince ?? now;
    return { state: { ...closed, heldSince: since }, kind: now - since >= PILL_HOLD_MS ? 'done' : 'wait' };
  }
  const menu = nodeById(tree, 'menu-button');
  if (!menu || (selectedAt !== null && now - selectedAt < SELECT_SETTLE_MS)) return { state: closed, kind: 'wait' };
  return { state: closed, kind: 'tap', node: menu };
}
