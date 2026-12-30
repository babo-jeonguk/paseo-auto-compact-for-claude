// The run's conversation in the released Android app, driven through adb: the
// app connects to the daemon, its plugin approval is answered, and the
// conversation is reached and held open. Whatever a check looks for on the
// screen, Android's own dialogs and Paseo's approval sheet are answered first
// (docs/testing.md, "Android E2E").
import { PILL_TITLE } from '../../client/conversation/controls.ts';
import { MINUTE_MS, SECOND_MS } from '../../shared/units.ts';
import { WaitTimedOut, pause, waitFor } from '../simulation/scope.mjs';
import { PluginApprovalError } from '../simulation/ui.mjs';
import { PACKAGE, adbRefused, allNodes, approvalSheet, drawerOpen, nodeById, pillOf, screenUnread, systemDialog, uiTree } from './android-ui.mjs';

const APP_NAME = 'Paseo';
// How long an element of the app or the plugin may take to appear.
const SCREEN_MS = 2 * MINUTE_MS;
// How long the app may take, from when it may connect, to connect to the daemon and settle (`settleStep`).
const CONNECT_MS = 3 * MINUTE_MS;
// How long reaching the conversation may take from whatever the app shows: its
// start, its connection to the daemon, and the taps in between.
const NAVIGATE_MS = 3 * MINUTE_MS;
// How long the app's drawer takes to settle after a tap, before the screen is read again.
const DRAWER_SETTLE_MS = 3 * SECOND_MS;
// How long the approval sheet may stay up from the first read that showed it. On
// the emulator it was gone by the next read after Allow, and a read takes seconds.
const APPROVAL_SETTLE_MS = 20 * SECOND_MS;
// How long a freshly started app is watched without a tap when it may show no
// approval sheet at all: on the emulator the sheet came 8 seconds after the app
// connected, and a tap that meets it opening declines the plugin for good.
const APPROVAL_OBSERVE_MS = 30 * SECOND_MS;
// How long the conversation's pill must stay on screen, with the drawer closed,
// before the conversation counts as open: after a restart the app can show the
// last conversation briefly and then move to a new chat.
const PILL_HOLD_MS = 8 * SECOND_MS;
// How long a selected conversation may take to show its pill on the emulator
// before the drawer is opened again.
const SELECT_SETTLE_MS = 30 * SECOND_MS;
// How long a launched app may take to come to the front before it is launched
// again: a launch adb refused may not have reached the device.
const LAUNCH_MS = 20 * SECOND_MS;

export class ApprovalStuck extends Error {
  name = 'ApprovalStuck';

  constructor(allowed) {
    super(`The plugin approval sheet was still up after ${APPROVAL_SETTLE_MS} ms, Allow ${allowed ? 'tapped' : 'not tapped'}`);
    this.allowed = allowed;
  }
}

export class UnexpectedApproval extends Error {
  name = 'UnexpectedApproval';

  constructor({ plugin, host }) {
    super(`The app asks to approve ${plugin} on ${host}`);
    this.plugin = plugin;
    this.host = host;
  }
}

const ofApp = nodes => nodes.some(node => node.pkg === PACKAGE);
// The sheet shows a name with its ID in brackets, or the ID alone.
const names = (shown, id) => shown === id || shown.endsWith(` (${id})`);

// The caller sets `state.allowed` once the device took the tap. Allow is tapped
// once: a sheet that is closing looks like a lost tap.
function approvalStep(state, tree, { subject, now }) {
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

// The next start of the app replaces all of this. `expected` says whether this
// one must ask for approval ('required') or may ('optional').
const started = (launch, expected, launchedAt) => ({ launch, expected, launchedAt, watch: null, approval: null, approved: false, route: null });
// The start may connect from now on: by itself once reopened, at the Connect tap the first time.
const watching = start => ({ ...start, watch: { connectedAt: null, settled: false } });

// The header's menu button shows only once the app connected.
function settleStep(start, tree, now) {
  const { watch } = start;
  if (!watch || watch.settled) return start;
  const connectedAt = watch.connectedAt ?? (nodeById(tree, 'menu-button') ? now : null);
  if (connectedAt === null) return start;
  const settled = start.approved ||
    (start.expected === 'optional' && (pillOf(tree, PILL_TITLE) !== null || now - connectedAt >= APPROVAL_OBSERVE_MS));
  return { ...start, watch: { connectedAt, settled } };
}
const ready = start => !start.watch || start.watch.settled;
// A read with nothing of the app on it only says the app is not in front, so it
// counts at any time.
const readable = (start, tree) => ready(start) || !ofApp([...allNodes(tree)]);
const approvalFailed = start => start.approval !== null ||
  (start.expected === 'required' && start.watch !== null && start.watch.connectedAt !== null && !start.watch.settled);

// The caller keeps the returned state only once the device took the move.
function conversationMove(state, tree, { row, now, launchedAt }) {
  const { rowTapped, selectedAt, heldSince } = state ?? { rowTapped: false, selectedAt: null, heldSince: null };
  const waiting = { rowTapped, selectedAt, heldSince: null };
  const nodes = tree ? [...allNodes(tree)] : [];
  if (!nodes.length) return { state: waiting, kind: 'wait' };
  if (!ofApp(nodes)) {
    return now - launchedAt >= LAUNCH_MS ? { kind: 'launch' } : { state: waiting, kind: 'wait' };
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
  if (pillOf(tree, PILL_TITLE)) {
    const since = heldSince ?? now;
    return { state: { ...closed, heldSince: since }, kind: now - since >= PILL_HOLD_MS ? 'done' : 'wait' };
  }
  const menu = nodeById(tree, 'menu-button');
  if (!menu || (selectedAt !== null && now - selectedAt < SELECT_SETTLE_MS)) return { state: closed, kind: 'wait' };
  return { state: closed, kind: 'tap', node: menu };
}

const labelled = label => tree => [...allNodes(tree)].find(n => [n.text, n.desc].includes(label)) ?? null;
// The field itself, not its visible label of the same name.
const field = label => tree => [...allNodes(tree)].find(n => n.cls === 'android.widget.EditText' && n.desc === label) ?? null;

// The app's nodes that `matches` names. A control's label can be a node inside
// it, so a match within a match is the same control.
function* controls(node, matches) {
  for (const child of node.children) {
    if (child.pkg === PACKAGE && matches(child)) yield child;
    else yield* controls(child, matches);
  }
}
// The one such control, or null when there is none or more than one.
function only(tree, matches) {
  const [first, ...others] = controls(tree, matches);
  return first && others.length === 0 ? first : null;
}
const withId = id => node => node.resourceId === id;
const says = label => node => [node.text, node.desc].includes(label);

// The app's welcome offers Direct connection itself, or behind Connect manually,
// whose menu lies over the welcome. The menu and its methods have test IDs, and
// its title reads like the button.
const DIRECT = 'Direct connection', MANUAL = 'Connect manually';
const menuDirect = tree => only(tree, withId('add-host-method-direct'));
// The next control on the way to the connection form, and whether it opens the
// menu. A menu that is up is the only place to look; a welcome is read by its
// test IDs, and one without them by its labels.
function towardsForm(tree) {
  const nodes = [...allNodes(tree)].filter(node => node.pkg === PACKAGE);
  if (nodes.some(node => node.resourceId.startsWith('add-host-method-'))) {
    const node = menuDirect(tree);
    return node && { node, opensMenu: false };
  }
  const ids = ['welcome-direct-connection', 'welcome-connect-manually'];
  const node = nodes.some(({ resourceId }) => ids.includes(resourceId))
    ? only(tree, ({ resourceId }) => ids.includes(resourceId))
    : only(tree, candidate => says(DIRECT)(candidate) || says(MANUAL)(candidate));
  return node && { node, opensMenu: node.resourceId === ids[1] || (node.resourceId !== ids[0] && says(MANUAL)(node)) };
}

// Starts the installed app, connects it by direct connection to the daemon the
// device reaches at 127.0.0.1:`port`, and gives the app once the conversation
// whose drawer row has the test ID `row` is open.
//
// `subject` holds the plugin and host IDs the approval sheet must name. `trail`
// holds the report's own lists, filled as things happen, so a run that fails
// keeps them.
export async function connectAndroidConversation({ adb, waits, subject, row, port, expected, trail }, connectSignal) {
  const { clock } = waits;
  let app;
  // Why the last read of the screen that ended had no screen in it, or null.
  let unread = null;
  const shell = (signal, ...args) => adb(['shell', ...args], { signal });
  const press = (node, signal) => shell(signal, 'input', 'tap', String(node.x), String(node.y));

  // Null when the screen is not to be acted on. A busy device reports its own
  // apps as stalled or crashed over whatever the app shows, so the system's
  // dialog and the approval sheet are answered before anything behind them.
  async function screen(signal) {
    let output;
    try { output = await adb(['exec-out', 'uiautomator', 'dump', '/dev/tty'], { signal }); } catch (error) {
      // A read its wait cut says nothing; one the device refused is the wait's own cause.
      if (!signal.aborted) unread = null;
      throw error;
    }
    const tree = uiTree(output);
    unread = screenUnread(output, tree);
    const dialog = systemDialog(tree, APP_NAME);
    if (dialog) {
      await press(dialog.answer, signal);
      trail.systemDialogs.push(dialog.title);
      return null;
    }
    const step = approvalStep(app.approval, tree, { subject, now: clock.now() });
    app.approval = step.state;
    if (step.kind === 'allow') {
      try {
        await press(step.node, signal);
      } catch (error) {
        if (signal.aborted) throw error;
        throw new PluginApprovalError(error);
      }
      app.approval = { ...step.state, allowed: true };
      trail.pluginApprovals.push({ launch: app.launch, pluginId: subject.plugin, serverId: subject.host, outcome: 'tap-accepted' });
    }
    if (step.kind === 'cleared') {
      app.approved = true;
      trail.pluginApprovals.at(-1).outcome = 'sheet-cleared';
    }
    if (step.kind !== 'absent' && step.kind !== 'cleared') return null;
    app = settleStep(app, tree, clock.now());
    return readable(app, tree) ? tree : null;
  }
  async function watch(look, what, signal, timeout) {
    unread = null;
    try {
      return await waitFor(attempt => look(() => screen(attempt.signal), attempt.signal), what, timeout,
        { ...waits, signal, retry: adbRefused });
    } catch (error) {
      // A screen that could not be read is not a control that was missing from it.
      if (error instanceof WaitTimedOut && unread) error.cause = unread;
      if (error instanceof WaitTimedOut && approvalFailed(app)) throw new PluginApprovalError(error);
      throw error;
    }
  }
  const find = (pick, what, signal, timeout = SCREEN_MS) => watch(async read => {
    const tree = await read();
    return tree && pick(tree);
  }, what, signal, timeout);
  const tap = async (pick, what, signal) => { await press(await find(pick, what, signal), signal); };
  // Each button is tapped once, so a welcome that lingers behind its menu is not tapped again.
  async function openDirectForm(signal) {
    const first = await find(towardsForm, `${DIRECT} or ${MANUAL}`, signal);
    await press(first.node, signal);
    if (first.opensMenu) await tap(menuDirect, `${DIRECT} under ${MANUAL}`, signal);
  }
  async function type(label, value, signal) {
    await tap(field(label), `${label} field`, signal);
    await shell(signal, 'input', 'keyevent', 'KEYCODE_MOVE_END', ...Array(24).fill('KEYCODE_DEL'));
    await shell(signal, 'input', 'text', value);
  }

  async function launch(start, signal) {
    app = start;
    await shell(signal, 'monkey', '-p', PACKAGE, '-c', 'android.intent.category.LAUNCHER', '1');
  }
  // The app connects by itself to the host it keeps, and keeps the answer it was
  // given, so it normally asks no more.
  const relaunch = signal => launch(watching(started('reopen', 'optional', clock.now())), signal);
  const settled = signal => watch(async read => {
    await read();
    return ready(app);
  }, `the app settled after its ${app.launch}`, signal, CONNECT_MS);
  async function openConversation(signal) {
    const move = (from, tree) => conversationMove(from, tree, { row, now: clock.now(), launchedAt: app.launchedAt });
    await watch(async (read, attempt) => {
      // Until this read and its move succeed, it counts as one that showed no ordinary screen.
      const before = app.route;
      app.route = move(before, null).state;
      const step = move(before, await read());
      if (step.kind === 'launch') {
        await relaunch(attempt);
        return false;
      }
      if (step.kind === 'back') await shell(attempt, 'input', 'keyevent', 'KEYCODE_BACK');
      if (step.kind === 'tap') await press(step.node, attempt);
      app.route = step.state;
      if (step.kind === 'back' || step.kind === 'tap') await pause(DRAWER_SETTLE_MS, { clock, signal: attempt });
      return step.kind === 'done';
    }, 'the conversation with the plugin pill', signal, NAVIGATE_MS);
  }

  await launch(started('connect', expected, clock.now()), connectSignal);
  await openDirectForm(connectSignal);
  await type('Host', '127.0.0.1', connectSignal);
  await type('Port', port, connectSignal);
  const connect = await find(labelled('Connect'), 'Connect', connectSignal);
  // The app may connect from this tap on, and is not acted on again until it settled.
  app = watching(app);
  await press(connect, connectSignal);
  await settled(connectSignal);
  await openConversation(connectSignal);
  return {
    find,
    tap,
    async reopen(signal) {
      await relaunch(signal);
      await settled(signal);
      await openConversation(signal);
    },
  };
}
