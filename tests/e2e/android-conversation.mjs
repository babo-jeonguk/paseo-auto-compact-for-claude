// The run's conversation in the released Android app, driven through adb: the
// app connects to the daemon, its plugin approval is answered, and the
// conversation is reached and held open. Every read of the screen goes through
// here, so whatever a check looks for, Android's own dialogs and Paseo's
// approval sheet are answered first (docs/testing.md, "Android E2E").
import { PILL_TITLE } from '../../client/controls.ts';
import { MINUTE_MS, SECOND_MS } from '../../shared/units.ts';
import { WaitTimedOut, pause, waitFor } from '../simulation/scope.mjs';
import { PluginApprovalError } from '../simulation/ui.mjs';
import { PACKAGE, adbRefused, allNodes, approvalSheet, drawerOpen, nodeById, pillOf, systemDialog, uiTree } from './android-ui.mjs';

// The app's name, as the device's own dialogs give it.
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

// Whether anything on the screen is the app's.
const ofApp = nodes => nodes.some(node => node.pkg === PACKAGE);
// The sheet shows a name with its ID in brackets, or the ID alone.
const names = (shown, id) => shown === id || shown.endsWith(` (${id})`);

// What one read of the screen means for the approval of `subject`, the plugin
// and host IDs of this run. `state` is null, or what is known of the sheet since
// the read that first showed it: `since`, and whether Allow was tapped, which the
// caller sets once the device took the tap. `absent` and `cleared` are ordinary
// screens. Allow is tapped once: a sheet that is closing looks like a lost tap.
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

// What is known of the app since one start of it (`launch`: 'connect' the first
// time, 'reopen' after, launched at `launchedAt`), which the next start replaces
// whole: whether it may connect and has settled (`watch`), its approval sheet
// (`approvalStep`) and whether one was answered, and the way taken to the
// conversation (`conversationMove`). `expected` says whether this start must ask
// for approval ('required') or may ('optional').
const started = (launch, expected, launchedAt) => ({ launch, expected, launchedAt, watch: null, approval: null, approved: false, route: null });
// The start may connect from now on: by itself once reopened, at the Connect tap the first time.
const watching = start => ({ ...start, watch: { connectedAt: null, settled: false } });

// The start after an ordinary screen read at `now`. Once it may connect, it is
// connected when its header's menu button shows, and settled when its approval
// was answered, or, when it may ask none, when the pill shows or
// `APPROVAL_OBSERVE_MS` passed since connecting: the sheet comes seconds after the
// app connects, and a tap that meets it opening declines the plugin for good.
function settleStep(start, tree, now) {
  const { watch } = start;
  if (!watch || watch.settled) return start;
  const connectedAt = watch.connectedAt ?? (nodeById(tree, 'menu-button') ? now : null);
  if (connectedAt === null) return start;
  const settled = start.approved ||
    (start.expected === 'optional' && (pillOf(tree, PILL_TITLE) !== null || now - connectedAt >= APPROVAL_OBSERVE_MS));
  return { ...start, watch: { connectedAt, settled } };
}
// Whether what the app shows may be acted on: not while a start that may connect has not settled.
const ready = start => !start.watch || start.watch.settled;
// Whether the read `tree` may be acted on: the app's screens once the start is
// `ready`, and a read with nothing of the app on it at any time, since all it says
// is that the app is not in front.
const readable = (start, tree) => ready(start) || !ofApp([...allNodes(tree)]);
// Whether a wait that ended now failed the approval: a sheet is up, or a required
// one has not been answered since the app connected.
const approvalFailed = start => start.approval !== null ||
  (start.expected === 'required' && start.watch !== null && start.watch.connectedAt !== null && !start.watch.settled);

// The next move towards the conversation whose drawer row has the test ID `row`,
// from one read of the screen (`tree`, or null when it was no ordinary screen),
// until its pill has held; the app was last launched at `launchedAt`. `state`
// starts as null; the caller keeps the returned one once the device took the move.
function conversationMove(state, tree, { row, now, launchedAt }) {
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
  if (pillOf(tree, PILL_TITLE)) {
    const since = heldSince ?? now;
    return { state: { ...closed, heldSince: since }, kind: now - since >= PILL_HOLD_MS ? 'done' : 'wait' };
  }
  const menu = nodeById(tree, 'menu-button');
  if (!menu || (selectedAt !== null && now - selectedAt < SELECT_SETTLE_MS)) return { state: closed, kind: 'wait' };
  return { state: closed, kind: 'tap', node: menu };
}

// A node by its visible text or its accessibility description: Paseo's own screens.
const labelled = label => tree => [...allNodes(tree)].find(n => [n.text, n.desc].includes(label)) ?? null;
// The field itself, not its visible label of the same name.
const field = label => tree => [...allNodes(tree)].find(n => n.cls === 'android.widget.EditText' && n.desc === label) ?? null;

// Starts the installed app, connects it by direct connection to the daemon the
// device reaches at 127.0.0.1:`port`, and gives the app once the conversation
// whose drawer row has the test ID `row` is open.
//
// - `adb(args, { signal })` runs one adb command on the device and gives its
//   output; `waits` is the fixture's.
// - `subject` holds the plugin and host IDs the approval sheet must name, and
//   `expected` whether the first connection must show it ('required') or may
//   ('optional').
// - `trail` holds the report's own lists, filled as things happen, so a run that
//   fails keeps them: `systemDialogs`, the title of each dialog the device took
//   an answer to, and `pluginApprovals`, one entry per Allow it took, whose
//   `outcome` goes from 'tap-accepted' to 'sheet-cleared' once the sheet is gone.
//
// A crash of the app is an AppCrashed, an approval that fails or is due when a
// wait ends a PluginApprovalError, and any other wait that ends a WaitTimedOut.
// Only a read, and a tap that answers or navigates, is tried again when adb
// refuses; one a check asked for is not.
export async function connectAndroidConversation({ adb, waits, subject, row, port, expected, trail }, connectSignal) {
  const { clock } = waits;
  // What is known of the app since it was last started; `launch` replaces it.
  let app;
  const shell = (signal, ...args) => adb(['shell', ...args], { signal });
  const press = (node, signal) => shell(signal, 'input', 'tap', String(node.x), String(node.y));

  // What the device shows, as uiautomator's tree, or null when that was no
  // ordinary screen: the system's own error dialog, since a busy device reports
  // its own apps as stalled or crashed over whatever the app shows, or Paseo's
  // plugin approval sheet. Either is answered here, before anything behind it is
  // tapped. Nor is anything the app shows ordinary before its start settled
  // (`readable`), whichever wait reads it.
  async function screen(signal) {
    const tree = uiTree(await adb(['exec-out', 'uiautomator', 'dump', '/dev/tty'], { signal }));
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
  // Runs `look(read, signal)` until it gives something; `read()` is one read of
  // the screen. A wait that ends while the approval is due is that approval's
  // failure (`approvalFailed`).
  async function watch(look, what, signal, timeout) {
    try {
      return await waitFor(attempt => look(() => screen(attempt.signal), attempt.signal), what, timeout,
        { ...waits, signal, retry: adbRefused });
    } catch (error) {
      if (error instanceof WaitTimedOut && approvalFailed(app)) throw new PluginApprovalError(error);
      throw error;
    }
  }
  const find = (pick, what, signal, timeout = SCREEN_MS) => watch(async read => {
    const tree = await read();
    return tree && pick(tree);
  }, what, signal, timeout);
  const tap = async (pick, what, signal) => { await press(await find(pick, what, signal), signal); };
  async function type(label, value, signal) {
    await tap(field(label), `${label} field`, signal);
    await shell(signal, 'input', 'keyevent', 'KEYCODE_MOVE_END', ...Array(24).fill('KEYCODE_DEL'));
    await shell(signal, 'input', 'text', value);
  }

  // Starts the app as `start`, which replaces all that is known of the app before it.
  async function launch(start, signal) {
    app = start;
    await shell(signal, 'monkey', '-p', PACKAGE, '-c', 'android.intent.category.LAUNCHER', '1');
  }
  // Starts the app again. It connects by itself to the host it keeps, and keeps
  // the answer it was given, so it normally asks no more.
  const relaunch = signal => launch(watching(started('reopen', 'optional', clock.now())), signal);
  // Waits until the app's start has settled.
  const settled = signal => watch(async read => {
    await read();
    return ready(app);
  }, `the app settled after its ${app.launch}`, signal, CONNECT_MS);
  // Reaches the conversation from whatever the app shows: it may reopen it, show
  // a new chat, or leave the drawer over an already selected conversation.
  async function openConversation(signal) {
    app.route = null;
    const move = (from, tree) => conversationMove(from, tree, { row, now: clock.now(), launchedAt: app.launchedAt });
    await watch(async (read, attempt) => {
      // Until this read and its move succeed, it counts as one that showed no ordinary screen.
      const before = app.route;
      app.route = move(before, null).state;
      const step = move(before, await read());
      if (step.kind === 'launch') {
        // The new start begins its own way, and nothing is read from it before it settled.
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
  await tap(labelled('Direct connection'), 'Direct connection', connectSignal);
  await type('Host', '127.0.0.1', connectSignal);
  await type('Port', port, connectSignal);
  const connect = await find(labelled('Connect'), 'Connect', connectSignal);
  // The app may connect from this tap on, and is not acted on again until it settled.
  app = watching(app);
  await press(connect, connectSignal);
  await settled(connectSignal);
  await openConversation(connectSignal);
  return {
    // What `pick(tree)` first gives of an ordinary screen, within `timeout`.
    find,
    // Taps the node `pick` gives, once.
    tap,
    // Starts the stopped app again and opens the conversation again.
    async reopen(signal) {
      await relaunch(signal);
      await settled(signal);
      await openConversation(signal);
    },
  };
}
