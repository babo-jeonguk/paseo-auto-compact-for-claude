import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { access, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative } from 'node:path';
import { matchPluginReports, PLUGIN, stderrOf } from '../e2e/common.mjs';
import { useConversations } from './check-conversations.mjs';
import { notYetWritten, pause, torn, waitFor } from './fixture.mjs';
import { commandTrace, completedBoundaries as boundaries, nativeOutcome } from './native-compaction-evidence.mjs';
import { connectionProxy } from './proxy.mjs';
import { messageQueue, noProject, providerSwitching, timelineRewind } from './paseo-versions.mjs';
import { DAY_MS, HOUR_MS, MINUTE_MS, SECOND_MS } from '../../shared/units.ts';

// How long a scenario waits for one step of the daemon, Claude or the plugin
// when the step names no limit of its own: a native reply or a state change on
// a loaded CI runner takes seconds, so this only bounds a step that hangs.
const STEP_MS = 45 * SECOND_MS;
// How long a native compaction may take from its request to its recorded
// outcome: Claude's compaction request, its summary turn and the plugin's
// settle, on a loaded CI runner.
const COMPACTION_MS = 2 * MINUTE_MS;
// How long a step waits on the synthetic background shell (`sleep 20` in
// model.mjs) or the turn its completion starts: the shell's twenty seconds and
// a native turn on a loaded CI runner.
const SHELL_TURN_MS = 90 * SECOND_MS;
// How long a one-minute reservation may take to be compacted by the periodic
// pass: its minute, the pass's period, and the compaction itself.
const AUTOMATIC_MS = 100 * SECOND_MS;
// How far past a reservation's deadline a check waits, so the deadline has
// surely passed by the plugin's clock too.
const PAST_DEADLINE_MS = 2 * SECOND_MS;
// A line of Claude's transcript that does not parse after its turn has ended,
// when Claude has written every line whole.
export class TranscriptLineUnreadable extends Error {
  name = 'TranscriptLineUnreadable';

  constructor(path, line, cause) {
    super(`${path}: line ${line} is not JSON`, { cause });
    this.path = path;
    this.line = line;
  }
}
const scheduled = (f, id, source) => waitFor(async () => {
  const row = await f.row(id);
  return row.status === 'scheduled' && row.dueAt && (!source || row.cache?.source === source) ? row : null;
}, `scheduled reservation${source ? ` (${source})` : ''}`, STEP_MS, f.waits);
// Waits until Paseo has closed the conversation's turn. An operation can settle
// before that, and a plugin stopped in between fails the turn's end hook, which
// Paseo logs as the plugin's error.
const turnClosed = (f, id) => waitFor(async () => (await f.row(id)).status !== 'busy', 'the /compact turn closed', STEP_MS, f.waits);
// Waits for the plugin's outcome of `operationId`, then checks it against what
// Claude and Paseo recorded themselves. Every caller dispatched the command.
async function settledAgainstEvidence(f, id, operationId) {
  const operation = await waitFor(async () => {
    const current = (await f.rpc('operation', { operationId })).operation;
    return ['succeeded', 'failed', 'unknown'].includes(current?.state) ? current : null;
  }, 'settled compaction outcome', STEP_MS, f.waits);
  return nativeOutcome(f, id, operationId, operation.state);
}
// Starts Compact now on a conversation whose reply is scheduled and holds
// Claude's compaction request at the model; `next` holds the request after it.
async function heldCompaction(f, model, id) {
  const row = await scheduled(f, id);
  const compact = model.holdNext();
  const requestsBefore = model.count;
  const accepted = await f.rpc('now', { agentId: id, revision: row.revision, target: row.target });
  assert.equal(accepted.status, 'running'); assert(accepted.operationId);
  await waitFor(() => compact.requestId, 'in-flight compaction', STEP_MS, f.waits);
  return { row, compact, accepted, requestsBefore, next: model.holdNext() };
}
// Settles a held compaction that other input overlapped, then checks the
// follow-up: its own reply, one model request each, and when the compaction
// completed, a follow-up request that started only after Claude recorded that
// completion. Both times come from the same machine clock. What the host did
// with the input is returned for the caller to check: whether the compaction
// request was answered or cut off, read once the model has seen that request
// close.
async function overlapSettled(f, model, id, held, label) {
  await waitFor(() => held.next.requestId, `${label}: its own request`, STEP_MS, f.waits);
  held.next.release();
  const { receipt, ...evidence } = await settledAgainstEvidence(f, id, held.accepted.operationId);
  await replied(f, id, held.next, `${label}: its own reply`);
  assert.equal(model.count - held.requestsBefore, 2, 'one compaction request and one for the follow-up');
  const compaction = model.requests.find(request => request.id === held.compact.requestId);
  const followUp = model.requests.find(request => request.id === held.next.requestId);
  if (evidence.outcome === 'succeeded')
    assert(followUp.at >= receipt.observedAt,
      `the follow-up started ${receipt.observedAt - followUp.at} ms before Claude recorded the compaction`);
  await waitFor(() => compaction.closedAt !== undefined, `${label}: the compaction request closed`, STEP_MS, f.waits);
  return { ...evidence, compactionRequest: compaction.cancelled ? 'cut off' : 'answered' };
}
// Paseo batches agent messages per recipient for two seconds. Waiting 750 ms
// longer shows whether this host delivers one while the compaction runs.
const AGENT_MESSAGE_BATCH_WAIT_MS = 2 * SECOND_MS + 750;
// The request an interrupted earlier instance left behind, dated from when the
// scenario writes it: prepared ten minutes before and expired five minutes
// before, so the plugin finds it well past its expiry rather than about to
// expire.
const LEFT_PREPARED_AGO_MS = 10 * MINUTE_MS;
const LEFT_EXPIRED_AGO_MS = 5 * MINUTE_MS;
const repliesTo = request => row =>
  row.item.type === 'assistant_message' && row.item.text.includes(`SIMULATION_REPLY_${request.requestId}:`);
const replied = (f, id, request, label) =>
  waitFor(async () => (await f.timeline(id)).some(repliesTo(request)), label, STEP_MS, f.waits);

async function openAccount(f, scope, account) {
  const id = await f.agent(account.provider);
  scope.add('disable ' + account.provider, () => f.rpc('toggle', { agentId: id, enabled: false }));
  return { ...account, id, marker: randomUUID() };
}

async function reserveAccount(f, account) {
  const { id, marker } = account;
  await f.turn(id, marker + ': reply without tools.');
  const { dueAt } = await scheduled(f, id);
  const sessionId = (await f.refresh(id)).persistence.sessionId;
  assert(sessionId);
  const ledger = await f.ledger(id);
  assert.equal(ledger.sessionId, sessionId);
  assert(ledger.ordinaryEndedAt && ledger.ordinaryEndedAt < dueAt);
  return { ...account, sessionId, dueAt };
}

async function checkAccount(f, account, peer, compactions) {
  const { id, sessionId, marker } = account;
  const agent = await f.refresh(id);
  assert.equal(agent.provider, account.provider);
  assert.equal(agent.persistence.sessionId, sessionId);
  const ledger = await f.ledger(id);
  assert.equal(ledger.sessionId, sessionId);
  const path = await realpath(ledger.transcriptPath);
  const projects = await realpath(join(account.dir, 'projects'));
  assert.notEqual(projects, await realpath(join(peer.dir, 'projects')));
  const inside = relative(projects, path);
  assert(!isAbsolute(inside) && !inside.startsWith('..'), 'transcript belongs to ' + account.provider);
  assert.equal(basename(path), sessionId + '.jsonl');
  const transcript = await readFile(path, 'utf8');
  assert(transcript.includes(marker) && !transcript.includes(peer.marker), 'each transcript has only its own turn');
  const rows = await f.timeline(id);
  assert.equal(rows.filter(row => row.item.type === 'user_message' && row.item.text === '/compact').length, compactions);
  if (compactions) assert.equal(boundaries(rows).length, compactions);
  else assert(!rows.some(row => row.item.type === 'compaction'));
  assert.equal((await f.observerFiles(id).receiptNames()).length, compactions);
}

export const scenarios = [
  {
    name: 'native Claude transcript creates a real 55-minute reservation',
    async run(context) {
      const { fixture: f, model } = context;
      const { config } = await f.client.getDaemonConfig();
      assert.deepEqual((config.agents?.providers ?? config.providers).claude.command, [f.binary]);
      model.setTtl('1h');
      context.id = await f.agent();
      const reply = await f.turn(context.id, 'BASELINE: reply without tools.');
      assert.match(reply.text, /SIMULATION_REPLY_/);
      context.baseline = await waitFor(async () => {
        const row = await f.row(context.id);
        return row.status === 'scheduled' && row.cache?.source === 'transcript' ? row : null;
      }, 'observed one-hour TTL and scheduled reservation', STEP_MS, f.waits);
      assert.equal(context.baseline.cache.ttlMinutes, 60);
      assert(context.baseline.dueAt > f.clock.wallNow() + 54 * MINUTE_MS);
      assert(context.baseline.dueAt < f.clock.wallNow() + 56 * MINUTE_MS);
      context.sessionId = (await f.refresh(context.id)).persistence.sessionId;
    },
  },
  {
    name: 'batched background-agent notifications finish without phantom pending input and earn a new reservation',
    async run({ fixture: f, model }) {
      const id = await f.agent();
      model.notifyAgentsNext();
      await f.send(id, 'AGENT_BATCH: use the requested background agents, then reply without further tools.');
      const ledger = await waitFor(async () => {
        const state = await f.ledger(id);
        const agent = await f.refresh(id);
        return state.revision >= 3 && state.ordinaryEndedAt && state.activeTurns.length === 0 &&
          agent.status === 'idle' && !agent.activeTurn ? state : null;
      }, 'both background notifications consumed by the main session', STEP_MS, { ...f.waits, retry: notYetWritten });
      assert.equal(ledger.pendingInputs, 0, 'all input was answered, so no pending-input warning should remain');
      const row = await f.row(id);
      assert.notEqual(row.status, 'busy');
      assert.notEqual(row.busyReason, 'input');
      assert.equal(row.inputIdleSince, null);
      // The notification turn ended after the user's turn and earns its own reservation.
      await scheduled(f, id);
      await f.rpc('toggle', { agentId: id, enabled: false });
    },
  },
  {
    name: 'a background notification absorbed into the active turn leaves no pending input and can schedule',
    async run({ fixture: f, model }) {
      const id = await f.agent();
      await f.client.setAgentMode(id, 'bypassPermissions');
      model.notifyDuringTurnNext();
      await f.send(id, 'MID_TURN_NOTIFICATION: run the synthetic waits and then reply without other tools.');
      const ledger = await waitFor(async () => {
        const state = await f.ledger(id), agent = await f.refresh(id);
        return state.revision >= 2 && state.ordinaryEndedAt && state.transcriptPath &&
          !state.activeTurns.length && agent.status === 'idle' && !agent.activeTurn ? state : null;
      }, 'background notification handled within the main turn', STEP_MS, { ...f.waits, retry: notYetWritten });
      // The turn has ended, so Claude has written every line whole; one that does not parse fails the read.
      const transcript = (await readFile(ledger.transcriptPath, 'utf8')).split('\n').filter(line => line.trim())
        .map((line, index) => {
          try { return JSON.parse(line); }
          catch (error) { throw new TranscriptLineUnreadable(ledger.transcriptPath, index + 1, error); }
        });
      assert(transcript.some(row => row.type === 'queue-operation' && row.reason === 'absorbed_mid_turn'),
        'The notification must actually be absorbed into this turn, rather than handled by a fresh turn');
      assert.equal(ledger.pendingInputs, 0, 'an already delivered notification must not remain queued');
      const row = await scheduled(f, id);
      assert.equal(row.inputIdleSince, null);
      assert.notEqual(row.busyReason, 'input');
      await f.rpc('toggle', { agentId: id, enabled: false });
    },
  },
  {
    name: 'a background shell outlives compaction and its completion notification is delivered without a resend',
    async run({ fixture: f, model }) {
      await f.settings({ idleMinutes: 50 });
      const id = await f.agent();
      model.backgroundShellNext();
      await f.turn(id, 'BACKGROUND_SHELL_COMPACT: start the synthetic background shell, then reply without further tools.');
      const agent = await f.refresh(id);
      const work = await waitFor(async () => {
        const rows = await f.client.listAgentBackgroundWork(id);
        return rows.length ? rows : null;
      }, 'background shell still running', STEP_MS, f.waits);
      const shellId = work[0].id;
      const row = await scheduled(f, id);
      const sessionId = agent.persistence.sessionId;
      const completedBefore = boundaries(await f.timeline(id)).length;
      const requestsBefore = model.count;
      assert(agent.backgroundWork.count >= 1, 'the shell must still be running at Compact now');
      const accepted = await f.rpc('now', { agentId: id, revision: row.revision, target: row.target });
      assert.equal(accepted.status, 'running'); assert(accepted.operationId);
      await waitFor(async () => {
        const current = (await f.rpc('operation', { operationId: accepted.operationId })).operation;
        return current?.state === 'succeeded' ? current : null;
      }, 'compaction while background work runs', COMPACTION_MS, f.waits);
      assert.equal((await f.refresh(id)).persistence.sessionId, sessionId);
      const compactedTimeline = await f.timeline(id);
      assert.equal(boundaries(compactedTimeline).length, completedBefore + 1);
      const boundaryAt = compactedTimeline.findIndex(entry =>
        entry.item.type === 'compaction' && entry.item.status === 'completed');
      assert(boundaryAt >= 0, 'a native compaction boundary must be on the timeline');
      const notification = await waitFor(() => model.requests.slice(requestsBefore).find(request =>
        request.texts?.some(text => /task-notification|SYSTEM NOTIFICATION/i.test(text) &&
          /completed/i.test(text) && text.includes(shellId))),
        'background completion notification request', SHELL_TURN_MS, f.waits);
      assert(notification.texts.some(text => text.includes(shellId)),
        'the completion notification must name the background shell');
      await waitFor(async () => {
        const rows = await f.timeline(id);
        return rows.length > boundaryAt && rows.slice(boundaryAt + 1)
          .some(entry => entry.item.type === 'assistant_message') ? rows : null;
      }, 'assistant reply after the completion notification', SHELL_TURN_MS, f.waits);
      const state = await waitFor(async () => {
        const ledger = await f.ledger(id);
        return ledger.pendingInputs === 0 && ledger.activeTurns.length === 0 &&
          ledger.compact?.status === 'completed' ? ledger : null;
      }, 'ledger settled after the notification turn', STEP_MS, { ...f.waits, retry: notYetWritten });
      assert.equal(state.pendingInputs, 0, 'a delivered completion notification must not remain queued');
      const fresh = await scheduled(f, id);
      assert.notEqual(fresh.revision, row.revision, 'the notification turn is new activity');
      await waitFor(async () => (await f.client.listAgentBackgroundWork(id)).length === 0,
        'background shell end', SHELL_TURN_MS, f.waits);
      const commands = (await f.timeline(id)).filter(entry =>
        entry.item.type === 'user_message' && entry.item.text === '/compact');
      assert.equal(commands.length, 1, 'compaction must not be resent');
      await f.rpc('toggle', { agentId: id, enabled: false });
    },
  },
  {
    name: '50-minute automatic delay is preserved; manual compaction works below the token threshold',
    async run({ fixture: f, id, baseline }) {
      useConversations(id);
      await f.settings({ idleMinutes: 50 });
      const row = await scheduled(f, id);
      // The default delay is 55 minutes; 50 moves the due time 5 minutes earlier.
      assert.equal(baseline.dueAt - row.dueAt, (55 - 50) * MINUTE_MS);
      await f.settings({ threshold: 600_000 });
      const manualId = await f.agent();
      await f.turn(manualId, 'MANUAL_BELOW_THRESHOLD: reply without tools.');
      const tooSmall = await scheduled(f, manualId);
      assert(tooSmall.tokens < 600_000);
      const sessionId = (await f.refresh(manualId)).persistence.sessionId;
      const accepted = await f.rpc('now', { agentId: manualId, revision: tooSmall.revision });
      assert.equal(accepted.status, 'running'); assert(accepted.operationId);
      await waitFor(async () => {
        const current = await f.row(manualId);
        return current.status === 'completed' && current.operationId === accepted.operationId;
      }, 'manual compaction below threshold', STEP_MS, f.waits);
      assert.equal((await f.refresh(manualId)).persistence.sessionId, sessionId);
      assert.equal(boundaries(await f.timeline(manualId)).length, 1);
      await f.settings({ threshold: 400_000 });
      assert.equal((await f.settings()).idleMinutes, 50);
    },
  },
  {
    name: 'global, provider and conversation switches control automation independently',
    async run({ fixture: f, id }) {
      useConversations(id);
      await f.settings({ enabled: false });
      assert.equal((await f.row(id)).status, 'disabled');
      await f.settings({ enabled: true, disabledProviders: ['claude'] });
      assert.equal((await f.row(id)).status, 'disabled');
      await f.settings({ disabledProviders: [] });
      await f.rpc('toggle', { agentId: id, enabled: false });
      assert.equal((await f.row(id)).enabled, false);
      await f.rpc('toggle', { agentId: id, enabled: true });
      await scheduled(f, id);
    },
  },
  {
    name: 'Skip and Undo keep the same deadline; new input cancels the previous reservation',
    async run({ fixture: f, model, id }) {
      useConversations(id);
      const row = await scheduled(f, id);
      assert.equal((await f.rpc('skip', { agentId: id, revision: row.revision })).changed, true);
      const skipped = await f.row(id);
      assert.equal(skipped.status, 'skipped'); assert(skipped.undoSkip?.id);
      assert.equal((await f.rpc('undo-skip', { agentId: id, revision: row.revision, skipId: skipped.undoSkip.id })).changed, true);
      assert.equal((await f.row(id)).dueAt, row.dueAt);
      const gate = model.holdNext();
      await f.send(id, 'NEW_INPUT: cancel the old timer and reply without tools.');
      await waitFor(() => gate.requestId, 'new user request', STEP_MS, f.waits);
      const busy = await f.row(id);
      assert.equal(busy.status, 'busy'); assert.equal(busy.dueAt, null);
      gate.release();
      const next = await scheduled(f, id);
      assert.notEqual(next.revision, row.revision);
      assert.equal((await f.rpc('undo-skip', { agentId: id, revision: row.revision, skipId: skipped.undoSkip.id })).changed, false);
    },
  },
  {
    name: 'real automatic timer compacts once in the same native session without a manual RPC',
    async run({ fixture: f, id, sessionId }) {
      useConversations(id);
      const before = boundaries(await f.timeline(id)).length;
      await f.settings({ idleMinutes: 1 });
      await scheduled(f, id);
      await waitFor(async () => (await f.row(id)).status === 'completed', 'automatic one-minute compaction', AUTOMATIC_MS, f.waits);
      assert.equal((await f.refresh(id)).persistence.sessionId, sessionId);
      assert.equal(boundaries(await f.timeline(id)).length, before + 1);
      // The periodic pass runs again: a second conversation's own automatic
      // compaction is the evidence that it did, and this one stays as it was.
      const second = await f.agent();
      await f.turn(second, 'AUTOMATIC_SECOND: reply without tools.');
      await scheduled(f, second);
      await waitFor(async () => (await f.row(second)).status === 'completed', 'a second automatic one-minute compaction', AUTOMATIC_MS, f.waits);
      await f.rpc('toggle', { agentId: second, enabled: false });
      const row = await f.row(id);
      assert.equal(row.status, 'completed'); assert.equal(row.dueAt, null);
      assert.equal(boundaries(await f.timeline(id)).length, before + 1);
    },
  },
  {
    name: 'explicit Compact now completes and keeps the native session',
    async run({ fixture: f, id, sessionId }) {
      useConversations(id);
      await f.settings({ idleMinutes: 50 });
      await f.turn(id, 'MANUAL_READY: reply without tools.');
      const row = await scheduled(f, id);
      const accepted = await f.rpc('now', { agentId: id, revision: row.revision });
      assert.equal(accepted.status, 'running'); assert(accepted.operationId);
      await waitFor(async () => {
        const current = await f.row(id);
        return current.status === 'completed' && current.operationId === accepted.operationId;
      }, 'explicit manual compaction', STEP_MS, f.waits);
      assert.equal((await f.refresh(id)).persistence.sessionId, sessionId);
    },
  },
  {
    name: 'a No project conversation compacts by Compact now and then by its own timer',
    capability: noProject,
    async run({ fixture: f }, { scope }) {
      const app = await f.connectNoProject();
      if (!app) return { skipped: 'plugins see No project conversations from stable Paseo 0.23.3' };
      scope.add('No project client', () => app.close());
      const original = await f.settings();
      scope.add('restore automation', () => f.settings(original));
      await f.settings({ idleMinutes: 50 });
      const { workspace } = await app.createWorkspace({ source: { kind: 'managed_directory' }, title: 'Auto Compact simulation' });
      assert.equal(workspace.projectId, null);
      const agent = await app.createAgent({ provider: 'claude', cwd: workspace.workspaceDirectory, workspaceId: workspace.id,
        model: 'claude-sonnet-4-6[1m]', modeId: 'default', title: 'Auto Compact simulation' });
      assert.equal(agent.workspaceId, workspace.id);
      const { id } = agent;
      useConversations(id);
      // Every request about the conversation comes from the client that sees it.
      const rpc = (name, input) => app.invokePluginRpc(PLUGIN, `auto-compact.${name}`, input);
      const asApp = { waits: f.waits, row: async agentId => (await rpc('session', { agentId })).row };
      scope.add('disable the No project conversation', () => rpc('toggle', { agentId: id, enabled: false }));
      const compactions = async () => boundaries((await app.fetchAgentTimeline(id, { limit: 200 })).entries).length;
      const completed = (operationId, label) => waitFor(async () => {
        const { operation } = await rpc('operation', { operationId });
        return operation?.state === 'succeeded' ? operation : null;
      }, label, COMPACTION_MS, f.waits);

      // A request reads the conversation on its caller's connection.
      await app.sendMessage(id, 'NO_PROJECT_MANUAL: reply without tools.');
      const row = await scheduled(asApp, id);
      const accepted = await rpc('now', { agentId: id, revision: row.revision, target: row.target });
      assert.equal(accepted.status, 'running', JSON.stringify(accepted));
      await completed(accepted.operationId, 'No project Compact now');
      assert.equal(await compactions(), 1);

      // The timer has only the plugin's own connection.
      await turnClosed(asApp, id);
      await f.settings({ idleMinutes: 1 });
      await app.sendMessage(id, 'NO_PROJECT_AUTOMATIC: reply without tools.');
      const reserved = await scheduled(asApp, id);
      assert.notEqual(reserved.revision, row.revision, 'the new reply is what is reserved');
      const { operationId } = await waitFor(async () => {
        const current = await asApp.row(id);
        return current.operationId && current.operationId !== accepted.operationId ? current : null;
      }, 'No project automatic request', AUTOMATIC_MS, f.waits);
      const automatic = await completed(operationId, 'No project automatic compaction');
      assert.deepEqual([automatic.kind, automatic.agentId, automatic.revision, automatic.target],
        ['automatic', id, reserved.revision, reserved.target]);
      assert(automatic.createdAt >= reserved.dueAt, 'the automatic request began when it was due');
      assert.equal(await compactions(), 2);
    },
  },
  {
    name: 'manual operation is idempotent and remains queryable after new activity',
    async run({ fixture: f, model }) {
      const id = await f.agent();
      await f.turn(id, 'IDEMPOTENCY_READY: reply without tools.');
      const row = await scheduled(f, id);
      const input = { agentId: id, revision: row.revision, target: row.target, operationId: randomUUID() };
      const gate = model.holdNext();
      const accepted = await f.rpc('now', input);
      assert.equal(accepted.status, 'running');
      assert.equal(accepted.operationId, input.operationId);
      assert.equal(accepted.operation.id, input.operationId);
      await waitFor(() => gate.requestId, 'in-flight idempotent compaction', STEP_MS, f.waits);
      const duplicate = await f.rpc('now', input);
      assert.equal(duplicate.operation.id, input.operationId);
      assert(['dispatching', 'observing'].includes(duplicate.operation.state));
      const conflict = await f.rpc('now', { ...input, revision: `${input.revision}-different` });
      assert.equal(conflict.status, 'blocked');
      assert.equal(conflict.code, 'idempotency_conflict');
      assert.equal(conflict.operationId, null);
      assert.equal(conflict.operation, null);
      gate.release();
      const finished = await waitFor(async () => {
        const operation = (await f.rpc('operation', { operationId: input.operationId })).operation;
        return operation?.state === 'succeeded' ? operation : null;
      }, 'idempotent operation completion', STEP_MS, f.waits);
      const completedDuplicate = await f.rpc('now', input);
      assert.equal(completedDuplicate.operation.id, input.operationId);
      assert.equal(completedDuplicate.operation.state, 'succeeded');
      assert.equal(boundaries(await f.timeline(id)).length, 1);
      await f.turn(id, 'IDEMPOTENCY_LATER_ACTIVITY: reply without tools.');
      assert.deepEqual((await f.rpc('operation', { operationId: input.operationId })).operation, finished);
      assert.equal(boundaries(await f.timeline(id)).length, 1);
      await f.rpc('toggle', { agentId: id, enabled: false });
    },
  },
  {
    name: 'an in-flight operation recovers after plugin reload without resending',
    async run({ fixture: f, model }) {
      const id = await f.agent();
      await f.turn(id, 'RECOVERY_READY: reply without tools.');
      const row = await scheduled(f, id);
      const operationId = randomUUID();
      const gate = model.holdNext();
      const before = model.count;
      const accepted = await f.rpc('now', { agentId: id, revision: row.revision, target: row.target, operationId });
      assert.equal(accepted.status, 'running');
      assert.equal(accepted.operation.id, operationId);
      await waitFor(() => gate.requestId, 'in-flight recovery compaction', STEP_MS, f.waits);
      assert.equal(model.count, before + 1);
      assert.equal((await f.client.reloadPlugin('auto-compact-for-claude')).status, 'running');
      gate.release();
      const recovered = await waitFor(async () => {
        const operation = (await f.rpc('operation', { operationId })).operation;
        return operation?.state === 'succeeded' ? operation : null;
      }, 'operation reconciled after plugin reload', COMPACTION_MS, f.waits);
      assert.equal(recovered.id, operationId);
      assert.equal(model.count, before + 1, 'recovery must not send another model request');
      const receipt = await f.receipt(id, operationId);
      assert.equal(receipt.id, operationId);
      assert.equal(receipt.status, 'completed');
      const { commands, completed, onTurn } = commandTrace(await f.timeline(id), operationId);
      assert(commands[0]?.turnId, 'operation ID must identify the compaction command turn');
      assert.equal(completed.length, 1);
      assert.equal(onTurn.length, 1);
      await f.rpc('toggle', { agentId: id, enabled: false });
    },
  },
  {
    name: 'two conversations compact at the same time; each operation is linked only to its own evidence',
    async run({ fixture: f, model }) {
      const a = await f.agent(), b = await f.agent();
      await f.turn(a, 'CONCURRENT_A_READY: reply without tools.');
      await f.turn(b, 'CONCURRENT_B_READY: reply without tools.');
      const rowA = await scheduled(f, a), rowB = await scheduled(f, b);
      const sessionA = (await f.refresh(a)).persistence.sessionId;
      const sessionB = (await f.refresh(b)).persistence.sessionId;
      const before = model.count;
      const operationA = randomUUID(), operationB = randomUUID();
      const gate = model.holdNext();
      const acceptedA = await f.rpc('now', { agentId: a, revision: rowA.revision, target: rowA.target, operationId: operationA });
      assert.equal(acceptedA.status, 'running');
      assert.equal(acceptedA.code, 'accepted');
      assert.equal(acceptedA.operationId, operationA);
      await waitFor(() => gate.requestId, 'in-flight compaction for conversation A', STEP_MS, f.waits);
      assert.equal(model.count, before + 1);
      const heldA = (await f.rpc('operation', { operationId: operationA })).operation;
      assert(['dispatching', 'observing'].includes(heldA.state), JSON.stringify(heldA));
      // A's compaction is now waiting on the held model request. B must not
      // queue behind it: accepted, sent, and finished on its own.
      const acceptedB = await f.rpc('now', { agentId: b, revision: rowB.revision, target: rowB.target, operationId: operationB });
      assert.equal(acceptedB.status, 'running');
      assert.equal(acceptedB.code, 'accepted');
      assert.equal(acceptedB.operationId, operationB);
      await waitFor(async () => {
        const operation = (await f.rpc('operation', { operationId: operationB })).operation;
        return operation?.state === 'succeeded' ? operation : null;
      }, 'conversation B compaction while A is still held', STEP_MS, f.waits);
      const stillHeldA = (await f.rpc('operation', { operationId: operationA })).operation;
      assert(['dispatching', 'observing'].includes(stillHeldA.state),
        `A must still be pending while B completes, not ${stillHeldA.state}`);
      // A second request for A under a new ID returns A's existing operation.
      const duplicateA = await f.rpc('now', {
        agentId: a, revision: rowA.revision, target: rowA.target, operationId: randomUUID() });
      assert.equal(duplicateA.code, 'existing');
      assert.equal(duplicateA.operationId, operationA);
      assert.equal(model.count, before + 2, 'the existing-operation answer and B together must send exactly two requests');
      gate.release();
      await waitFor(async () => {
        const operation = (await f.rpc('operation', { operationId: operationA })).operation;
        return operation?.state === 'succeeded' ? operation : null;
      }, 'conversation A compaction after release', STEP_MS, f.waits);
      assert.equal(model.count, before + 2, 'each conversation must send exactly one model request');
      for (const [id, operationId, otherOperationId, sessionId] of
        [[a, operationA, operationB, sessionA], [b, operationB, operationA, sessionB]]) {
        const receipt = await f.receipt(id, operationId);
        assert.equal(receipt.id, operationId);
        assert.equal(receipt.status, 'completed');
        const timeline = await f.timeline(id);
        const { commands, completed, onTurn } = commandTrace(timeline, operationId);
        assert(commands[0]?.turnId, 'the operation ID must identify its own compaction command turn');
        assert.equal(completed.length, 1, 'only this conversation\'s compaction boundary may complete');
        assert.equal(onTurn.length, 1, 'the receipt and boundary must belong to the same command');
        assert(!JSON.stringify(timeline).includes(otherOperationId),
          'another conversation\'s operation must not appear on this timeline');
        assert.equal((await f.refresh(id)).persistence.sessionId, sessionId,
          'concurrent compaction must keep each native session');
      }
      await f.rpc('toggle', { agentId: a, enabled: false });
      await f.rpc('toggle', { agentId: b, enabled: false });
    },
  },
  {
    name: 'aged terminal records and receipts are pruned without replay; recent and pending records survive',
    async run({ fixture: f, model }) {
      // The stored result of a conversation is answered only while Paseo has
      // that conversation, so each cloned record belongs to a real one.
      const id = await f.agent(), recentAgent = await f.agent(), pendingAgent = await f.agent();
      await f.turn(id, 'RETENTION_READY: reply without tools.');
      const row = await scheduled(f, id);
      const operationId = randomUUID();
      await f.rpc('now', { agentId: id, revision: row.revision, target: row.target, operationId });
      await waitFor(async () => (await f.rpc('operation', { operationId })).operation?.state === 'succeeded', 'retention compaction', STEP_MS, f.waits);
      const receipt = await f.receipt(id, operationId);
      const statePath = join(f.home, 'plugin-data/auto-compact-for-claude/state.json');
      const files = f.observerFiles(id), recentFiles = f.observerFiles(recentAgent);
      const pendingFiles = f.observerFiles(pendingAgent);
      const recentId = randomUUID(), orphanId = randomUUID(), recentOrphanId = randomUUID();
      await turnClosed(f, id);
      // Age and clone records only while the plugin is stopped. These are
      // retention fixtures, not simulated passage of real reservation time.
      await f.client.disablePlugin('auto-compact-for-claude');
      const state = JSON.parse(await readFile(statePath, 'utf8'));
      const old = state.operations.find(entry => entry.id === operationId);
      assert(old);
      old.createdAt = old.updatedAt = f.clock.wallNow() - 8 * DAY_MS;
      state.operations.push({ ...structuredClone(old), id: recentId, agentId: recentAgent,
        createdAt: f.clock.wallNow(), updatedAt: f.clock.wallNow() });
      await mkdir(dirname(recentFiles.receiptPath(recentId)), { recursive: true });
      await writeFile(recentFiles.receiptPath(recentId), JSON.stringify({ ...receipt, id: recentId }));
      await writeFile(files.receiptPath(orphanId), JSON.stringify({ ...receipt, id: orphanId, observedAt: f.clock.wallNow() - 8 * DAY_MS }));
      await writeFile(files.receiptPath(recentOrphanId), JSON.stringify({ ...receipt, id: recentOrphanId, observedAt: f.clock.wallNow() }));
      await writeFile(statePath, JSON.stringify(state));
      const requests = model.count;
      assert.equal((await f.client.enablePlugin('auto-compact-for-claude')).status, 'running');
      await waitFor(async () => !(await f.rpc('operation', { operationId })).operation, 'old operation cleanup', STEP_MS, f.waits);
      await assert.rejects(access(files.receiptPath(operationId)), { code: 'ENOENT' });
      await assert.rejects(access(files.receiptPath(orphanId)), { code: 'ENOENT' });
      await access(files.receiptPath(recentOrphanId));
      assert((await f.rpc('operation', { operationId: recentId })).operation);
      await access(recentFiles.receiptPath(recentId));
      const latest = await f.row(id);
      const guarded = await f.rpc('now', { agentId: id, revision: latest.revision, target: latest.target, operationId: randomUUID() });
      assert.equal(guarded.code, 'existing', `pruning must preserve the same-activity guard: ${guarded.detail}`);
      assert.equal(model.count, requests, 'cleanup and the guard must not resend compaction');

      await f.client.disablePlugin('auto-compact-for-claude');
      const pendingState = JSON.parse(await readFile(statePath, 'utf8'));
      const pendingId = randomUUID(), future = f.clock.wallNow() + HOUR_MS;
      // Automatic work not sent yet, so its retry time keeps it untouched for
      // this check. A manual request would end here: its connection is gone.
      pendingState.operations.push({ ...structuredClone(old), id: pendingId, agentId: pendingAgent, kind: 'automatic',
        inputFingerprint: null, reservationEndedAt: old.createdAt, deliveryExpiresAt: future,
        state: 'requested', result: null, evidence: undefined, sendBy: future, nextAttemptAt: future });
      await mkdir(dirname(pendingFiles.receiptPath(pendingId)), { recursive: true });
      // Old enough to be pruned, so only its pending record keeps it.
      await writeFile(pendingFiles.receiptPath(pendingId), JSON.stringify({ ...receipt, id: pendingId, observedAt: f.clock.wallNow() - 8 * DAY_MS }));
      await writeFile(statePath, JSON.stringify(pendingState));
      assert.equal((await f.client.enablePlugin('auto-compact-for-claude')).status, 'running');
      assert.equal((await f.rpc('operation', { operationId: pendingId })).operation?.state, 'requested', 'pending record must survive as it was');
      await access(pendingFiles.receiptPath(pendingId));
      assert.equal(model.count, requests, 'pending recovery must not resend');
      // Remove only the synthetic pending record while stopped so it cannot
      // block unrelated later scenarios.
      await f.client.disablePlugin('auto-compact-for-claude');
      const finalState = JSON.parse(await readFile(statePath, 'utf8'));
      finalState.operations = finalState.operations.filter(entry => entry.id !== pendingId);
      await writeFile(statePath, JSON.stringify(finalState));
      await rm(pendingFiles.receiptPath(pendingId));
      assert.equal((await f.client.enablePlugin('auto-compact-for-claude')).status, 'running');
      await f.rpc('toggle', { agentId: id, enabled: false });
    },
  },
  {
    name: 'input during compaction keeps its own reply and cannot be mistaken for compact success',
    async run({ fixture: f, model, id }) {
      useConversations(id);
      await f.turn(id, 'RACE_READY: reply without tools.');
      const row = await scheduled(f, id);
      const compact = model.holdNext();
      const operation = await f.rpc('now', { agentId: id, revision: row.revision });
      assert.equal(operation.status, 'running'); assert(operation.operationId);
      await waitFor(() => compact.requestId, 'in-flight compaction', STEP_MS, f.waits);
      const user = model.holdNext();
      await f.send(id, 'INPUT_DURING_COMPACT: reply without tools.', { activeTurnBehavior: 'interrupt' });
      compact.release();
      await waitFor(() => user.requestId, 'overlapping user request', STEP_MS, f.waits);
      const result = await waitFor(async () => {
        const receipt = (await f.ledger(id)).compact;
        return receipt && receipt.status !== 'running' ? receipt : null;
      }, 'native overlapping compact outcome', STEP_MS, { ...f.waits, retry: notYetWritten });
      // Claude can acknowledge cancellation before the overlapping input is
      // observed. A confirmed cancellation is failed; an uncertain outcome is
      // unknown. Neither may be promoted to successful compaction.
      assert(result.status === 'unknown' || (result.status === 'failed' &&
        /cancel|without completing|did not complete/i.test(result.reason)), JSON.stringify(result));
      // The native receipt can settle before the worker persists its outcome.
      // Keep the user request held until the original operation has settled and
      // the row reflects that the conversation is still busy.
      await waitFor(async () => {
        const current = (await f.rpc('operation', { operationId: operation.operationId })).operation;
        assert.notEqual(current?.state, 'succeeded', 'overlapping input must not complete compaction');
        if (!current || !['failed', 'unknown'].includes(current.state)) return null;
        return (await f.row(id)).status === 'busy';
      }, 'settled compaction and busy overlapping input', STEP_MS, f.waits);
      user.release();
      await replied(f, id, user, 'the user\'s own assistant reply');
      const fresh = await scheduled(f, id);
      assert.notEqual(fresh.revision, row.revision);
      const settled = (await f.rpc('operation', { operationId: operation.operationId })).operation;
      assert(['failed', 'unknown'].includes(settled?.state), JSON.stringify(settled));
    },
  },
  {
    name: 'an open state subscription hears a compaction start and finish, and a read after each event shows it',
    async run({ fixture: f, model }, { scope }) {
      await f.settings({ idleMinutes: 50 });
      const id = await f.agent();
      const other = await f.agent();
      await f.turn(id, 'SUBSCRIPTION_READY: reply without tools.');
      const row = await scheduled(f, id);
      const subscription = await scope.use('subscription', () => f.subscribe({ agentId: id }), opened => opened.close());
      const everything = await scope.use('subscription to everything', () => f.subscribe(), opened => opened.close());
      // A screen reads only when it hears an event: wait for each new event, read once after it,
      // and stop at the first read that shows what the screen should. `heard` is how many
      // events had arrived before the step whose events are awaited, taken before that step.
      const afterEvents = async (heard, wanted, label) => {
        return waitFor(async () => {
          if (subscription.events.length === heard) return null;
          heard = subscription.events.length;
          const current = await f.row(id);
          return wanted(current) ? current : null;
        }, label, STEP_MS, f.waits);
      };
      scope.add('compaction off', () => f.rpc('toggle', { agentId: id, enabled: false }));
      // Each subscription starts by asking its screen to read everything.
      await waitFor(() => subscription.events.length, 'the first event', STEP_MS, f.waits);
      assert.equal(subscription.events[0].agentId, null);
      const compact = model.holdNext();
      const beforeStart = subscription.events.length;
      const accepted = await f.rpc('now', { agentId: id, revision: row.revision, target: row.target });
      assert.equal(accepted.status, 'running'); assert(accepted.operationId);
      await waitFor(() => compact.requestId, 'in-flight compaction', STEP_MS, f.waits);
      await afterEvents(beforeStart, current => current.status === 'running', 'a read after an event shows the compaction running');
      const beforeFinish = subscription.events.length;
      compact.release();
      const finished = await afterEvents(beforeFinish, current => current.latestOperation?.id === accepted.operationId &&
        current.latestOperation?.state === 'succeeded', 'a read after an event shows the finished compaction');
      assert.notEqual(finished.status, 'running');
      // A change to another conversation reaches a subscription to everything, not this one.
      const heardOther = () => everything.events.some(event => event.agentId === other);
      assert((await f.rpc('toggle', { agentId: other, enabled: false })).changed);
      await waitFor(heardOther, 'the other conversation\'s event on a subscription to everything', STEP_MS, f.waits);
      assert(subscription.events.every(event => event.agentId === null || event.agentId === id),
        'a subscription narrowed to this conversation hears no other');
      return { events: subscription.events.length };
    },
  },
  {
    name: 'a subscriber whose connection drops during a compaction reads the finished state once it reconnects',
    async run({ fixture: f, model }, { scope }) {
      await f.settings({ idleMinutes: 50 });
      const id = await f.agent();
      await f.turn(id, 'RECONNECT_READY: reply without tools.');
      const row = await scheduled(f, id);
      scope.add('compaction off', () => f.rpc('toggle', { agentId: id, enabled: false }));
      const proxy = await scope.use('connection proxy', () => connectionProxy(scope.run, () => f.target), started => started.close());
      // A client that reconnects on its own after its connection drops, as an app does.
      const app = await scope.use('app client', () => f.connect({ via: proxy.url }), client => client.close());
      const subscription = await scope.use('subscription', () => f.subscribe({ agentId: id }, app), opened => opened.close());
      await waitFor(() => subscription.events.length, 'the subscription is live', STEP_MS, f.waits);
      const compact = model.holdNext();
      const accepted = await f.rpc('now', { agentId: id, revision: row.revision, target: row.target });
      await waitFor(() => compact.requestId, 'in-flight compaction', STEP_MS, f.waits);
      proxy.offline();
      compact.release();
      await waitFor(async () => (await f.rpc('operation', { operationId: accepted.operationId })).operation
        ?.state === 'succeeded', 'the compaction finishes while the subscriber is offline', COMPACTION_MS, f.waits);
      const missed = subscription.events.length;
      proxy.online();
      // Nothing missed is replayed. The client subscribes again by itself, and
      // the plugin starts that subscription by asking it to read everything.
      await waitFor(() => subscription.events.slice(missed).some(event => event.agentId === null),
        'a read-everything event after the reconnect', STEP_MS, f.waits);
      const current = (await app.invokePluginRpc('auto-compact-for-claude', 'auto-compact.session', { agentId: id })).row;
      assert.equal(current.latestOperation?.id, accepted.operationId);
      assert.equal(current.latestOperation?.state, 'succeeded');
      assert.notEqual(current.status, 'running');
      return { disconnects: proxy.disconnects, afterReconnect: subscription.events.slice(missed) };
    },
  },
  {
    name: 'input steered into a compaction is answered after it, and the compaction completes',
    async run({ fixture: f, model }) {
      await f.settings({ idleMinutes: 50 });
      const id = await f.agent();
      await f.turn(id, 'STEER_READY: reply without tools.');
      const held = await heldCompaction(f, model, id);
      // Paseo delivers a steer after the compaction instead of stopping it.
      try { await f.send(id, 'STEERED_DURING_COMPACT: reply without tools.', { activeTurnBehavior: 'steer' }); }
      finally { held.compact.release(); }
      const evidence = await overlapSettled(f, model, id, held, 'the steered message');
      assert.equal(evidence.outcome, 'succeeded', JSON.stringify(evidence));
      assert.equal(evidence.compactionRequest, 'answered', JSON.stringify(evidence));
      const fresh = await scheduled(f, id);
      assert.notEqual(fresh.revision, held.row.revision);
      await f.rpc('toggle', { agentId: id, enabled: false });
      return evidence;
    },
  },
  {
    name: 'a message from another agent during a compaction is answered after it, and the compaction completes',
    async run({ fixture: f, model }) {
      await f.settings({ idleMinutes: 50 });
      const id = await f.agent(), source = await f.agent();
      await f.rpc('toggle', { agentId: source, enabled: false });
      await f.turn(id, 'AGENT_MESSAGE_READY: reply without tools.');
      const held = await heldCompaction(f, model, id);
      try {
        await f.send(id, 'AGENT_MESSAGE_DURING_COMPACT: reply without tools.', { sourceAgentId: source });
        // No event marks a message that was not delivered, so this keeps the compaction
        // open past the batch window before letting it finish.
        await pause(AGENT_MESSAGE_BATCH_WAIT_MS, f.waits);
      } finally { held.compact.release(); }
      const evidence = await overlapSettled(f, model, id, held, 'the agent message');
      // Paseo holds a message from another agent until the compaction's turn ends.
      assert.equal(evidence.outcome, 'succeeded', JSON.stringify(evidence));
      assert.equal(evidence.compactionRequest, 'answered', JSON.stringify(evidence));
      await f.rpc('toggle', { agentId: id, enabled: false });
      return evidence;
    },
  },
  {
    name: "Paseo queues another agent's message unheld during a turn and delivers it afterwards",
    capability: messageQueue,
    async run({ fixture: f, model }, { evidence }) {
      const id = await f.agent(), source = await f.agent();
      const queue = f.agentQueue(id);
      // COMPAT(agentQueue): added in Paseo v0.19.0; remove once the minimum is 0.19.0 or later.
      if (!queue) return { skipped: 'host has no message queue to read' };
      for (const agentId of [id, source]) await f.rpc('toggle', { agentId, enabled: false });
      const run = randomUUID();
      const anchor = `QUEUE_ANCHOR ${run}: reply without tools.`, followUp = `QUEUE_FOLLOW_UP ${run}: reply without tools.`;
      const carries = (hold, text) => model.requests.find(request => request.id === hold.requestId).texts.some(sent => sent.includes(text));
      // Paseo keeps the queue for as long as a turn runs, so the held turn, not a timer, decides when the message leaves it.
      const first = model.holdNext();
      let second;
      try {
        await f.send(id, anchor);
        await waitFor(() => first.requestId, 'the anchor turn reaches the model', STEP_MS, f.waits);
        assert(carries(first, anchor), 'the held request is the anchor turn');
        await f.send(id, followUp, { sourceAgentId: source, activeTurnBehavior: 'queue' });
        const { items } = await queue.list();
        const waiting = items.filter(item => item.text.includes(followUp));
        evidence({ target: id, source, waiting, firstRequest: first.requestId });
        assert.equal(waiting.length, 1, JSON.stringify(items));
        const [{ id: message, held, state, sender }] = waiting;
        assert(typeof message === 'string' && message.length > 0, 'the queued message has an ID');
        assert.deepEqual({ held, state, kind: sender.kind, agentId: sender.agentId },
          { held: false, state: 'queued', kind: 'agent_message', agentId: source });
        second = model.holdNext();
        first.release();
        await waitFor(() => second.requestId, 'the queued message reaches the model', STEP_MS, f.waits);
        evidence({ target: id, source, waiting, firstRequest: first.requestId, secondRequest: second.requestId });
        assert.notEqual(second.requestId, first.requestId);
        assert(carries(second, followUp), 'the next request carries the queued message');
        second.release();
        await replied(f, id, second, 'the queued message is answered');
        // An anchor turn the message had cut off would leave no reply of its own.
        const rows = await f.timeline(id);
        const anchorReply = rows.findIndex(repliesTo(first));
        assert(anchorReply >= 0 && anchorReply < rows.findIndex(repliesTo(second)), 'the anchor turn is answered first');
      } finally {
        first.release();
        second?.release();
      }
    },
  },
  {
    name: 'after a thinking-level change, the observer keeps working and Compact now completes on its own evidence',
    async run({ fixture: f }) {
      await f.settings({ idleMinutes: 50 });
      const id = await f.agent();
      await f.client.setAgentThinkingOption(id, 'low');
      await f.turn(id, 'EFFORT_READY: reply without tools.');
      const before = await f.ledger(id);
      // Paseo 0.17 applies this to a running Claude query; otherwise the next
      // query restarts. The reply below absorbs either before compaction.
      await f.client.setAgentThinkingOption(id, 'high');
      await f.turn(id, 'EFFORT_CHANGED: reply without tools.');
      const row = await scheduled(f, id);
      const prepared = await f.ledger(id);
      const accepted = await f.rpc('now', { agentId: id, revision: row.revision, target: row.target });
      assert.equal(accepted.status, 'running'); assert(accepted.operationId);
      const { receipt, ...evidence } = await settledAgainstEvidence(f, id, accepted.operationId);
      assert.equal(evidence.outcome, 'succeeded', JSON.stringify(evidence));
      assert.equal(receipt.launchId, prepared.launchId);
      assert.equal(receipt.generation, prepared.generation);
      await f.rpc('toggle', { agentId: id, enabled: false });
      return { ...evidence, observerKept: prepared.launchId === before.launchId && prepared.generation === before.generation };
    },
  },
  {
    name: 'new responses re-detect five-minute and mixed TTL, then recover to one hour',
    async run({ fixture: f, model, id }) {
      useConversations(id);
      await f.settings({ idleMinutes: 55 });
      for (const ttl of ['5m', 'mixed']) {
        model.setTtl(ttl);
        await f.turn(id, `TTL_${ttl}: reply without tools.`);
        const row = await waitFor(async () => {
          const value = await f.row(id);
          return value.status === 'blocked' && value.blockedReason === 'idle_delay_exceeds_cache' &&
            value.cache?.source === 'transcript' && value.cache.ttlMinutes === 5 ? value : null;
        }, `${ttl} transcript TTL`, STEP_MS, f.waits);
        assert.equal(row.status, 'blocked'); assert.equal(row.blockedReason, 'idle_delay_exceeds_cache'); assert.equal(row.cache.ttlMinutes, 5);
        assert.equal((await f.settings()).idleMinutes, 55);
        if (ttl === 'mixed') assert.equal(row.cache.mixed, true);
      }
      model.setTtl('1h'); await f.turn(id, 'TTL_RECOVERY: reply without tools.');
      assert.equal((await scheduled(f, id, 'transcript')).cache.ttlMinutes, 60);
    },
  },
  {
    name: 'missing TTL keeps 55- and 50-minute scheduling with a disclosed default',
    async run(context) {
      const { fixture: f, model } = context;
      model.setTtl('missing');
      context.fallbackId = await f.agent();
      await f.turn(context.fallbackId, 'TTL_MISSING: reply without tools.');
      const fiftyFive = await scheduled(f, context.fallbackId, 'default');
      assert.equal(fiftyFive.cache.ttlMinutes, 60); assert.equal(fiftyFive.cache.source, 'default');
      await f.settings({ idleMinutes: 50 });
      const fifty = await scheduled(f, context.fallbackId, 'default');
      assert.equal(fiftyFive.dueAt - fifty.dueAt, (55 - 50) * MINUTE_MS);
    },
  },
  {
    name: 'configured TTL works without transcript data and environment overrides merged settings',
    async run(context) {
      const { fixture: f, model } = context;
      model.setTtl('missing');
      await f.claudeSettings({ promptCacheTtl: '1h' });
      context.settingsId = await f.agent();
      await f.turn(context.settingsId, 'TTL_SETTINGS: reply without tools.');
      assert.equal((await scheduled(f, context.settingsId, 'settings')).cache.ttlMinutes, 60);
      await f.claudeSettings({ promptCacheTtl: '5m' });
      context.envId = await f.agent('claude-env');
      await f.turn(context.envId, 'TTL_ENVIRONMENT: reply without tools.');
      assert.equal((await scheduled(f, context.envId, 'environment')).cache.ttlMinutes, 60);
      await f.claudeSettings({}); model.setTtl('1h');
    },
  },
  {
    name: 'a session whose observer never loads is missing only after a reply finishes, and Compact now is refused unsent',
    async run({ fixture: f, model }, { scope }) {
      // Claude Code does not load Mods while hooks are disabled.
      await f.claudeSettings({ disableAllHooks: true });
      scope.add('Claude settings', () => f.claudeSettings({}));
      const id = await f.agent();
      await f.turn(id, 'NO_OBSERVER: reply without tools.');
      assert.deepEqual(await f.ledger(id), {}, 'the observer must not have loaded');
      // The reply started and finished after the launch was prepared, so the
      // placeholder is no longer a starting observer.
      const row = await waitFor(async () => {
        const value = await f.row(id);
        return value.status === 'blocked' && value.blockedReason === 'observer_missing' ? value : null;
      }, 'missing observer after a completed reply', STEP_MS, f.waits);
      assert(row.tokens !== null);
      const requests = model.count, operationId = randomUUID();
      // Accepted, then refused at once: the answer already says it failed before
      // dispatch, not retried until its send deadline expires.
      const accepted = await f.rpc('now', { agentId: id, revision: row.revision, target: row.target, operationId });
      assert.deepEqual([accepted.code, accepted.status, accepted.operationId], ['accepted', 'failed', operationId]);
      const { operation } = await f.rpc('operation', { operationId });
      for (const { state, result } of [accepted.operation, operation]) {
        assert.equal(state, 'failed');
        assert.equal(result.code, 'failed_before_dispatch');
      }
      assert.equal(model.count, requests, 'nothing may be sent to the model');
      assert.equal((await f.timeline(id)).filter(entry =>
        entry.item.type === 'user_message' && entry.item.text === '/compact').length, 0);
      await f.rpc('toggle', { agentId: id, enabled: false });
    },
  },
  {
    name: 'a request an earlier instance left prepared refuses at most one /compact and is retired on reload',
    async run({ fixture: f }) {
      const id = await f.agent();
      await f.turn(id, 'LEFTOVER_READY: reply without tools.');
      // Off, so no reservation of the plugin's own runs in between.
      await f.rpc('toggle', { agentId: id, enabled: false });
      const files = f.observerFiles(id);
      const { launchId } = await files.current();
      const request = files.requestFile(launchId);
      // An expired request for an operation the state does not hold, as an
      // interrupted earlier instance can leave it in a running launch.
      const leave = async () => {
        const ledger = await f.ledger(id);
        const prepared = { id: randomUUID(), preparation: randomUUID(), launchId, generation: ledger.generation,
          sessionId: ledger.sessionId, revision: ledger.revision, preparedAt: f.clock.wallNow() - LEFT_PREPARED_AGO_MS,
          expiresAt: f.clock.wallNow() - LEFT_EXPIRED_AGO_MS, requireCache: false, cacheDeadline: null, clockEpoch: ledger.clockEpoch,
          status: 'prepared' };
        await writeFile(request.path, JSON.stringify(prepared));
        return prepared;
      };
      const compactions = async () => boundaries(await f.timeline(id)).length;
      const idle = async () => (await f.row(id)).status !== 'busy';
      const left = await leave();
      const before = await compactions();
      await f.send(id, '/compact');
      // Claude checks the command against the leftover and refuses it.
      const refused = await waitFor(async () => {
        const { compact } = await f.ledger(id);
        return compact?.id === left.id && compact.status === 'failed' && await idle() ? compact : null;
      }, 'first /compact refused against the leftover', STEP_MS, { ...f.waits, retry: notYetWritten });
      assert.match(refused.reason ?? '', /expired/i);
      assert.equal(await compactions(), before, 'the refused command compacted nothing');
      // Every later command runs as the user's own, each with its own boundary,
      // also after new activity that the leftover was prepared before. Each
      // follows an ordinary reply: right after a compaction, Claude has nothing
      // to compact and returns without one.
      for (const [index, label] of ['second', 'third'].entries()) {
        await f.turn(id, `LEFTOVER_${label.toUpperCase()}: reply without tools.`);
        await f.send(id, '/compact');
        await waitFor(async () => await compactions() === before + index + 1 && await idle(),
          `${label} /compact runs as the user's own`, COMPACTION_MS, f.waits);
        assert.equal((await f.ledger(id)).compact?.id, null, label);
      }
      // Left by the instance a reload replaces: the next one retires it at
      // startup, as unsent, since the state holds no such operation.
      const stranded = await leave();
      assert.equal((await f.client.reloadPlugin('auto-compact-for-claude')).status, 'running');
      const retired = await waitFor(async () => {
        const { value } = await request.read();
        return value.status !== 'prepared' ? value : null;
      }, 'leftover request retired after reload', STEP_MS, f.waits);
      assert.deepEqual(retired, { id: stranded.id, preparation: stranded.preparation, status: 'settled' });
    },
  },
  {
    name: 'a request the observer cannot read blocks a manual /compact until the conversation is reopened in a new launch',
    async run({ fixture: f, model, expectedReports }, { scope }) {
      // The one fixed instruction a blocked /compact gives the user.
      const REOPEN = 'Auto Compact could not read its reservation. Reopen this conversation, then run /compact again.';
      const id = await f.agent();
      const files = f.observerFiles(id);
      // A live probe of the running daemon's log, waiting for one report; the run's
      // final check matches the whole log.
      const pluginLines = async () => stderrOf(await f.client.getPluginLogs(PLUGIN));
      const logged = (texts, label) => waitFor(async () =>
        (await pluginLines()).some(line => texts.every(text => line.includes(text))), label, STEP_MS, f.waits);
      const compactions = async () => boundaries(await f.timeline(id)).length;
      // One public command, exactly one new completed boundary, on that command's own turn,
      // and an attributable receipt.
      const compactNow = async label => {
        const row = await scheduled(f, id);
        const before = await compactions();
        const accepted = await f.rpc('now', { agentId: id, revision: row.revision, target: row.target });
        assert.equal(accepted.status, 'running', label);
        const { receipt, ...evidence } = await settledAgainstEvidence(f, id, accepted.operationId);
        assert.equal(evidence.outcome, 'succeeded', `${label}: ${JSON.stringify(evidence)}`);
        assert.equal(evidence.boundaries, before + 1, `${label}: exactly one new compaction`);
        assert.deepEqual(evidence.turnTriggers, ['manual'], `${label}: on the command's own turn`);
        return { accepted, receipt };
      };
      scope.add('compaction off', () => f.rpc('toggle', { agentId: id, enabled: false }));
      // A healthy Compact now: one public command, one compaction, an attributable receipt.
      await f.turn(id, 'UNREADABLE_READY: reply without tools.');
      const { launchId } = await files.current();
      const first = await compactNow('the first Compact now');
      assert.equal(first.receipt.launchId, launchId);
      // Once that operation's request is retired, it is overwritten with text no parser reads.
      const request = files.requestFile(launchId);
      const retired = await waitFor(async () => {
        const { text, value } = await request.read();
        return ['settled', 'cancelled'].includes(value.status) ? text : null;
      }, 'the operation\'s request retired', STEP_MS, f.waits);
      await writeFile(request.path, '{ not json');
      // A manual /compact is blocked with the reopen instruction, and nothing compacts.
      await f.turn(id, 'UNREADABLE_BLOCKED: reply without tools.');
      const before = await compactions();
      await f.send(id, '/compact');
      // One read of the ledger answers both what was refused and why.
      const refusal = await waitFor(async () => {
        const ledger = await f.ledger(id);
        const { compact } = ledger;
        return compact?.id === null && compact.status === 'failed' && ledger.faults.some(fault => fault.stage === 'request.parse')
          && (await f.row(id)).status !== 'busy' ? ledger : null;
      }, 'manual /compact refused against the unreadable request', STEP_MS, { ...f.waits, retry: notYetWritten });
      assert.equal(refusal.compact.reason, REOPEN);
      assert.equal(await compactions(), before, 'the refused command compacted nothing');
      // The Mod recorded why in the launch's ledger; a read of that ledger reports it
      // once under the conversation.
      const parseFaults = refusal.faults.filter(fault => fault.stage === 'request.parse');
      assert.equal(parseFaults.length, 1, 'the Mod recorded one unreadable request');
      const parseFault = { kind: 'ObserverModFault', markers: ['request.parse', parseFaults[0].id] };
      await f.row(id);
      expectedReports.push({ subject: `conversation ${id}`, ...parseFault });
      await logged([`conversation ${id}`, parseFault.kind, ...parseFault.markers], 'the observer\'s fault in the plugin log');
      // Reopening publishes a new launch, since the old one's request cannot be read,
      // and reports that once too. Paseo starts the new launch when it next opens the
      // session: at once on 0.16.2, at the conversation's next message on later versions.
      await f.client.refreshAgent(id);
      expectedReports.push({ subject: `conversation ${id}`, kind: 'ObserverFileFault',
        markers: ['request could not be read', launchId] });
      await logged([`conversation ${id}`, 'ObserverFileFault', 'request could not be read'],
        'the reuse fault in the plugin log');
      // The old launch's request is put back as it was retired, so the startup recovery
      // the plugin reload below runs, which reads it, finds nothing to retire.
      await writeFile(request.path, retired);
      // An ordinary reply, which runs in the new launch, then Compact now compacts normally.
      await f.turn(id, 'UNREADABLE_REOPENED: reply without tools.');
      // Claude showed the user the instruction as the blocked command's output, which its
      // next request to the model carries.
      const next = model.requests.find(request => request.texts.some(text => text.includes('UNREADABLE_REOPENED')));
      assert.ok(next, 'the model request of the reply after the blocked /compact');
      assert.ok(next.texts.some(text => /^<local-command-stdout>[^<]*: (.*)<\/local-command-stdout>\s*$/.exec(text)?.[1] === REOPEN),
        `the blocked /compact gave the fixed instruction: ${JSON.stringify(next.texts)}`);
      const reopened = await waitFor(async () => {
        const current = await files.current();
        if (current.launchId === launchId) return null;
        const ledger = await f.ledger(id);
        return ledger.launchId === current.launchId ? current : null;
      }, 'a new launch written by the reopened session', STEP_MS, { ...f.waits, retry: notYetWritten });
      const second = await compactNow('Compact now in the new launch');
      assert.equal(second.receipt.launchId, reopened.launchId);
      // The old launch ends; the next plugin instance reads it once more while
      // pruning it, and removes it. That instance reports under the
      // conversation if it has already opened or observed it (Paseo 0.16.2
      // reopens every session after a reload), else under the observer folder.
      await waitFor(async () => (await files.ledgerOf(launchId)).closed === true,
        'the old launch closed', STEP_MS, { ...f.waits, retry: torn });
      await turnClosed(f, id);
      // The report must come from the next instance: Paseo logs that the old one stopped
      // once its process has closed, so only what follows that entry is the new one's.
      const reloadedAfter = (await f.client.getPluginLogs(PLUGIN)).at(-1).sequence;
      const again = { subject: [`conversation ${id}`, `observer folder ${files.folderKey}`], ...parseFault };
      expectedReports.push(again);
      assert.equal((await f.client.reloadPlugin('auto-compact-for-claude')).status, 'running');
      await waitFor(async () => !(await files.entries()).includes(launchId), 'the old launch pruned', STEP_MS, f.waits);
      await waitFor(async () => {
        const entries = (await f.client.getPluginLogs(PLUGIN)).filter(entry => entry.sequence > reloadedAfter);
        const stopped = entries.findIndex(entry => entry.message === '[paseo] Plugin stopped');
        if (stopped < 0) return false;
        return matchPluginReports(stderrOf(entries.slice(stopped + 1)), { expected: [again] }).unmatched.length === 0;
      }, 'the next plugin instance reported the stored fault again', STEP_MS, f.waits);
    },
  },
  {
    name: 'plugin reload preserves settings, conversation OFF and existing session without replay',
    async run({ fixture: f, model, id, sessionId }) {
      useConversations(id);
      await f.rpc('toggle', { agentId: id, enabled: false });
      const settings = await f.settings(), requests = model.count;
      assert.equal((await f.client.reloadPlugin('auto-compact-for-claude')).status, 'running');
      assert.deepEqual(await f.settings(), settings);
      assert.equal((await f.row(id)).enabled, false);
      assert.equal((await f.refresh(id)).persistence.sessionId, sessionId);
      assert.equal(model.count, requests);
    },
  },
  {
    name: 'a plugin restart keeps observing a live Claude session, and its next reply is scheduled',
    async run({ fixture: f }, { scope }) {
      const id = await f.agent();
      const files = f.observerFiles(id);
      scope.add('compaction off', () => f.rpc('toggle', { agentId: id, enabled: false }));
      await f.turn(id, 'RESTART_T1: reply without tools.');
      const first = await scheduled(f, id);
      const before = await f.ledger(id), launchId = (await files.current()).launchId;
      await f.client.disablePlugin('auto-compact-for-claude');
      assert.equal((await f.client.enablePlugin('auto-compact-for-claude')).status, 'running');
      await f.turn(id, 'RESTART_T2: reply without tools.');
      const next = await waitFor(async () => {
        const row = await f.row(id);
        return row.status === 'scheduled' && row.dueAt && row.revision !== first.revision ? row : null;
      }, 'a reservation for the reply after the restart', STEP_MS, f.waits);
      const after = await f.ledger(id);
      assert.equal((await files.current()).launchId, launchId, 'the session keeps its observer folder');
      assert.equal(after.launchId, before.launchId);
      assert(next.dueAt > first.dueAt);
      // Paseo 0.16.2 reopens every session after a plugin restart, which starts
      // a new observer generation in the same folder; later hosts keep it.
      return { reopened: after.generation !== before.generation };
    },
  },
  {
    name: 'an overdue reservation is expired after plugin downtime instead of replayed',
    async run({ fixture: f, model, id, fallbackId, settingsId, envId }) {
      const conversations = [id, fallbackId, settingsId, envId];
      useConversations(...conversations);
      for (const other of conversations)
        await f.rpc('toggle', { agentId: other, enabled: false });
      await f.settings({ idleMinutes: 1 });
      await f.turn(id, 'MISSED_WINDOW: reply without tools.');
      await f.rpc('toggle', { agentId: id, enabled: true });
      const row = await scheduled(f, id);
      await f.client.disablePlugin('auto-compact-for-claude');
      const requests = model.count;
      console.log('Waiting for the real reservation deadline while Auto Compact is stopped...');
      await pause(Math.max(0, row.dueAt + PAST_DEADLINE_MS - f.clock.wallNow()), f.waits);
      assert.equal((await f.client.enablePlugin('auto-compact-for-claude')).status, 'running');
      const expired = await f.row(id);
      assert.equal(expired.status, 'expired'); assert.equal(expired.dueAt, null);
      assert.equal(model.count, requests);
      await f.settings({ idleMinutes: 50 });
      await f.rpc('toggle', { agentId: id, enabled: false });
    },
  },
  {
    name: 'Compact now right after a pending thinking-level change fails promptly as a query restart without compacting',
    async run({ fixture: f, model }) {
      await f.settings({ idleMinutes: 50 });
      const id = await f.agent();
      await f.client.setAgentThinkingOption(id, 'low');
      await f.turn(id, 'EFFORT_COMPACT_NOW: reply without tools.');
      const row = await scheduled(f, id);
      const before = await f.ledger(id);
      // Paseo 0.18+ applies effort-to-effort moves (low -> high) live via
      // applyFlagSettings; returning to default clears thinkingOptionId and
      // restarts Claude's query across all tested Paseo versions.
      await f.client.setAgentThinkingOption(id, 'default');
      const requestsBefore = model.count;
      const operationId = randomUUID();
      const accepted = await f.rpc('now', { agentId: id, revision: row.revision, target: row.target, operationId });
      assert.equal(accepted.status, 'running');
      assert.equal(accepted.operationId, operationId);
      const operation = await waitFor(async () => {
        const current = (await f.rpc('operation', { operationId })).operation;
        return current && ['succeeded', 'failed', 'unknown'].includes(current.state) ? current : null;
      }, 'prompt query-restart refusal for Compact now', STEP_MS, f.waits);
      assert.equal(operation.state, 'failed', JSON.stringify(operation));
      assert.equal(operation.result?.code, 'failed_after_dispatch', JSON.stringify(operation));
      assert.equal(operation.result?.reason, 'query_restarted', JSON.stringify(operation));
      const after = await f.ledger(id);
      assert.equal(after.launchId, before.launchId);
      assert.notEqual(after.generation, before.generation);
      const receipt = await f.receipt(id, operationId);
      assert.equal(receipt.id, operationId);
      assert.equal(receipt.status, 'failed');
      assert.equal(receipt.refusal, 'query_restarted');
      assert.equal(model.count, requestsBefore, 'a refused restart must send zero compaction model requests');
      const rows = await f.timeline(id);
      assert.equal(rows.filter(entry => entry.item.type === 'user_message' && entry.item.clientMessageId === operationId).length, 1,
        'exactly one /compact command must be sent');
      assert.equal(boundaries(rows).length, 0, 'no completed compaction boundary may exist');
      // Verify the same durable refusal receipt finishes the operation on restart reconciliation without resending.
      const statePath = join(f.home, 'plugin-data/auto-compact-for-claude/state.json');
      await turnClosed(f, id);
      await f.client.disablePlugin('auto-compact-for-claude');
      const state = JSON.parse(await readFile(statePath, 'utf8'));
      const stored = state.operations.find(entry => entry.id === operationId);
      assert(stored?.evidence?.dispatchStartedAt, 'dispatch marker must be persisted');
      stored.state = 'observing';
      stored.result = null;
      await writeFile(statePath, JSON.stringify(state));
      assert.equal((await f.client.enablePlugin('auto-compact-for-claude')).status, 'running');
      const recovered = await waitFor(async () => {
        const current = (await f.rpc('operation', { operationId })).operation;
        return current && ['succeeded', 'failed', 'unknown'].includes(current.state) ? current : null;
      }, 'reconciled query-restart refusal after plugin restart', STEP_MS, f.waits);
      assert.equal(recovered.state, 'failed', JSON.stringify(recovered));
      assert.equal(recovered.result?.code, 'failed_after_dispatch', JSON.stringify(recovered));
      assert.equal(recovered.result?.reason, 'query_restarted', JSON.stringify(recovered));
      assert.equal(model.count, requestsBefore, 'reconciliation must not send compaction requests');
      assert.equal((await f.timeline(id)).filter(entry => entry.item.type === 'user_message' && entry.item.clientMessageId === operationId).length, 1,
        'reconciliation must not resend /compact');
      await f.rpc('toggle', { agentId: id, enabled: false });
    },
  },
  {
    name: 'an automatic reservation right after a pending thinking-level change fails promptly as a query restart',
    async run({ fixture: f, model }, { scope }) {
      await f.settings({ idleMinutes: 1 });
      const id = await f.agent();
      scope.add('idle setting', () => f.settings({ idleMinutes: 50 }));
      scope.add('compaction off', () => f.rpc('toggle', { agentId: id, enabled: false }));
      await f.client.setAgentThinkingOption(id, 'low');
      await f.turn(id, 'EFFORT_AUTOMATIC: reply without tools.');
      await scheduled(f, id);
      const before = await f.ledger(id);
      await f.client.setAgentThinkingOption(id, 'default');
      const requestsBefore = model.count;
      const settled = await waitFor(async () => {
        const current = await f.row(id);
        const op = current.latestOperation;
        // The observer can record the refusal before Paseo finishes closing the /compact turn.
        return op?.kind === 'automatic' && ['succeeded', 'failed', 'unknown'].includes(op.state) && current.status !== 'busy'
          ? { row: current, op } : null;
      }, 'prompt query-restart refusal for automatic reservation', AUTOMATIC_MS, f.waits);
      assert.equal(settled.row.status, 'failed', JSON.stringify(settled));
      assert.equal(settled.op.state, 'failed', JSON.stringify(settled));
      assert.equal(settled.op.result?.code, 'failed_after_dispatch', JSON.stringify(settled));
      assert.equal(settled.op.result?.reason, 'query_restarted', JSON.stringify(settled));
      const after = await f.ledger(id);
      assert.equal(after.launchId, before.launchId);
      assert.notEqual(after.generation, before.generation);
      const receipt = await f.receipt(id, settled.op.id);
      assert.equal(receipt.id, settled.op.id);
      assert.equal(receipt.status, 'failed');
      assert.equal(receipt.refusal, 'query_restarted');
      assert.equal(model.count, requestsBefore, 'a refused restart must send zero compaction model requests');
      const rows = await f.timeline(id);
      assert.equal(rows.filter(entry => entry.item.type === 'user_message' && entry.item.clientMessageId === settled.op.id).length, 1,
        'exactly one /compact command must be sent');
      assert.equal(boundaries(rows).length, 0, 'no completed compaction boundary may exist');
    },
  },
  {
    name: 'daemon restart preserves OFF; reopening the same conversation permits a fresh reservation',
    async run({ fixture: f, model, id, sessionId }) {
      useConversations(id);
      const settings = await f.settings(), requests = model.count;
      await f.restart();
      assert.deepEqual(await f.settings(), settings);
      assert.equal(model.count, requests, 'daemon restart must not send historical work');
      await f.client.refreshAgent(id);
      const recovered = await waitFor(() => f.row(id), 'reopened conversation metadata', STEP_MS, f.waits);
      assert.equal(recovered.enabled, false);
      assert.equal(model.count, requests, 'reopening without a prompt must not call the model');
      await f.rpc('toggle', { agentId: id, enabled: true });
      await f.turn(id, 'AFTER_RESTART: reply without tools.');
      await scheduled(f, id, 'transcript');
      assert.equal((await f.refresh(id)).persistence.sessionId, sessionId);
      const { config } = await f.client.getDaemonConfig();
      assert.deepEqual((config.agents?.providers ?? config.providers).claude.command, [f.binary]);
    },
  },
  {
    name: 'a client defect report reaches the plugin log through Paseo, and a malformed one is refused',
    async run({ fixture: f, expectedReports }) {
      // Plugin output and the RPC's reply travel apart, so each report carries
      // its own marker and is waited for in the plugin's log.
      const marker = () => `simulation-defect-${randomUUID()}`;
      const record = markers => expectedReports.push({ subject: 'client simulation', kind: 'ClientDefect', markers });
      const lines = async () => stderrOf(await f.client.getPluginLogs(PLUGIN));
      const logged = (text, label) => waitFor(async () => (await lines()).some(line => line.includes(text)), label, STEP_MS, f.waits);
      const report = (subject, entry) => f.rpc('client-defect', { subject, chain: [entry] });

      const defect = marker();
      assert.deepEqual(await report('simulation', { kind: 'error', name: 'TypeError', message: defect,
        stack: `TypeError: ${defect}\n    at simulation (client/simulation.ts:1:1)` }), {});
      record([defect]);
      await logged(defect, 'client defect in the plugin log');
      assert((await lines()).some(line => line.includes('client simulation') && line.includes(defect)),
        'logged under the client and the work it came from');
      // A client error that reads like the host going away is still a defect, logged at once.
      const lost = marker();
      await report('simulation', { kind: 'error', name: 'DaemonConnectionError', message: lost, code: 'DAEMON_CONNECTION_LOST' });
      record([lost]);
      await logged(lost, 'client defect with a host connection code logged at once');
      // The deepest cause a report carries, and a message whose stack lists only frames, as some engines send it.
      const causes = Array.from({ length: 6 }, () => marker());
      await f.rpc('client-defect', { subject: 'simulation',
        chain: causes.map(message => ({ kind: 'error', name: 'Error', message })) });
      record(causes);
      await logged(causes.at(-1), 'the deepest cause of a client defect in the plugin log');
      const framesOnly = marker();
      await report('simulation', { kind: 'error', name: 'TypeError', message: framesOnly,
        stack: 'reconcile@http://localhost/client.js:10:5' });
      record([framesOnly]);
      await logged(framesOnly, 'the message of a client defect whose stack lists only frames');

      // Paseo refuses a report its input contract rejects before the plugin's handler runs.
      const refusedByContract = error => error.requestType === 'plugin.rpc.invoke.request' && error.code === 'handler_error';
      const oversized = marker(), misordered = marker();
      await assert.rejects(report('x'.repeat(201), { kind: 'error', name: 'Error', message: oversized }), refusedByContract);
      await assert.rejects(f.rpc('client-defect', { subject: 'simulation', chain: [
        { kind: 'value', description: misordered }, { kind: 'error', name: 'Error', message: misordered }] }), refusedByContract);
      // A report sent after the refused ones is in the log only once they would be too.
      const after = marker();
      await report('simulation', { kind: 'error', name: 'Error', message: after });
      record([after]);
      await logged(after, 'report sent after the refused ones');
      const all = await lines();
      assert(!all.some(line => line.includes(oversized) || line.includes(misordered)), 'refused reports are not logged');
    },
  },
  {
    name: 'timeline rewind retires a compacted turn and recovery reports its session change without resending',
    capability: timelineRewind,
    async run({ fixture: f, model }, { scope }) {
      const id = await f.agent();
      scope.add('compaction off', () => f.rpc('toggle', { agentId: id, enabled: false }));
      await f.settings({ idleMinutes: 50 });
      await f.turn(id, 'REWIND_T1: reply without tools.');
      const probe = await f.client.fetchAgentTimeline(id, { limit: 1 });
      // Paseo 0.19+ negotiates timeline_rewind_operations and always returns
      // `retirements` (even empty); 0.16.2-0.18.2 omit it.
      if (!Array.isArray(probe.retirements))
        return { skipped: 'host does not negotiate timelineRewindOperations' };

      await f.turn(id, 'REWIND_T2: reply without tools.');
      const row = await scheduled(f, id);
      const before = await f.timeline(id);
      const targetMessageId = before.find(entry => entry.item.type === 'user_message' &&
        entry.item.text?.includes('REWIND_T2'))?.item.messageId;
      assert(targetMessageId, 'REWIND_T2 user message must have a messageId for rewind');

      const operationId = randomUUID();
      let rewind;
      const commands = [];
      const subscription = f.client.subscribeAgentTimeline(id, message => {
        if (message.type === 'agent.timeline.rewind') rewind = message.payload;
        if (message.type !== 'agent_stream') return;
        const { event } = message.payload;
        if (event.type === 'timeline' && event.item.type === 'user_message' &&
            (event.item.clientMessageId === operationId || event.item.text === '/compact')) commands.push(event.item);
      });
      scope.add('timeline subscription', () => subscription.release());
      await subscription.ready;
      const accepted = await f.rpc('now', { agentId: id, revision: row.revision, target: row.target, operationId });
      assert.equal(accepted.status, 'running');
      const settled = await settledAgainstEvidence(f, id, operationId);
      assert.equal(settled.outcome, 'succeeded', JSON.stringify(settled));
      await waitFor(() => commands.length > 0, 'live delivery of the original /compact', STEP_MS, f.waits);
      assert.equal(commands[0].clientMessageId, operationId);
      const previousSession = settled.receipt.sessionId;
      assert(previousSession, 'the completion receipt names the prepared Claude session');
      // Rewind past REWIND_T2 and /compact, observing both live delivery and retired history.
      await f.client.rewindAgent(id, targetMessageId, 'conversation');
      await waitFor(() => rewind, 'live Paseo timeline rewind', STEP_MS, f.waits);
      const rewound = await f.client.fetchAgentTimeline(id, { limit: 200 });
      assert(Array.isArray(rewound.retirements) && rewound.retirements.length > 0,
        `expected retirements after rewind: ${JSON.stringify(rewound.retirements)}`);
      assert(rewound.retirements.some(entry => entry.seq === rewind.seq && entry.retireFromSeq === rewind.retireFromSeq),
        'the live rewind agrees with history');
      assert(!rewound.entries.some(entry => entry.item.type === 'user_message' &&
        (entry.item.clientMessageId === operationId || entry.item.text?.includes('REWIND_T2'))),
        'rewound turns must leave active timeline entries');
      assert.equal(boundaries(rewound.entries).length, 0, 'rewound compaction boundary must leave active timeline');

      const nextSession = rewound.agent?.persistence?.sessionId;
      assert(nextSession, 'rewound timeline names the current Claude session');
      assert.notEqual(nextSession, previousSession, 'conversation rewind forks the Claude session');

      // A previous checkpoint can survive a restart. Keep the original deadline
      // so the attached host must establish the failure before expiry.
      const requestsBefore = model.count;
      const statePath = join(f.home, 'plugin-data/auto-compact-for-claude/state.json');
      await turnClosed(f, id);
      await f.client.disablePlugin('auto-compact-for-claude');
      const state = JSON.parse(await readFile(statePath, 'utf8'));
      const stored = state.operations.find(entry => entry.id === operationId);
      assert(stored?.evidence?.boundary && stored.evidence.turnId, 'stored completion boundary must exist');
      assert.equal(stored.evidence.native.sessionId, previousSession, 'the stored evidence agrees with the completion receipt');
      stored.state = 'observing';
      stored.result = null;
      await writeFile(statePath, JSON.stringify(state));
      assert.equal((await f.client.enablePlugin('auto-compact-for-claude')).status, 'running');

      const recovered = await waitFor(async () => {
        const current = (await f.rpc('operation', { operationId })).operation;
        return current && ['succeeded', 'failed', 'unknown'].includes(current.state) ? current : null;
      }, 'rewind-aware recovery after plugin restart', STEP_MS, f.waits);
      assert.equal(recovered.state, 'failed', JSON.stringify(recovered));
      assert.equal(recovered.result?.code, 'failed_after_dispatch', JSON.stringify(recovered));
      assert.equal(recovered.result?.reason, 'session_changed', JSON.stringify(recovered));
      assert.equal(model.count, requestsBefore, 'recovery must not request another summary');
      assert.equal(commands.length, 1, 'recovery must not deliver /compact again');

      // Follow-up activity on the rewound conversation schedules normally.
      await f.turn(id, 'REWIND_T3: reply without tools.');
      await scheduled(f, id);
      return { retirements: rewound.retirements.length };
    },
  },
  {
    name: 'switching Claude -> non-Claude -> Claude invalidates old reservations, blocks compaction on the other provider, and resumes fresh scheduling on return',
    capability: providerSwitching,
    async run({ fixture: f }, { scope }) {
      if (typeof f.client.switchAgentProvider !== 'function')
        return { skipped: 'host does not support provider switching' };

      const pluginId = 'sim-switch-provider';
      const providerId = 'sim-other';
      const providerDir = join(f.root, 'sim-switch-provider');
      const promptLog = join(providerDir, 'prompts.jsonl');
      scope.add('provider folder', () => rm(providerDir, { recursive: true, force: true }));
      await mkdir(providerDir, { recursive: true });
      await writeFile(join(providerDir, 'paseo-plugin.json'), JSON.stringify({
        id: pluginId,
        requirements: { paseo: '>=0.19.0' },
      }));
      await writeFile(join(providerDir, 'index.server.ts'), `import { appendFile } from "node:fs/promises";
import type { ProviderEvent, ProviderInput, ProviderRegistration } from "@getpaseo/plugin/server/provider";

const CAPABILITIES = ["prompt.message", "session.persistence"];
const LOG_PATH = ${JSON.stringify(promptLog)};

const provider: ProviderRegistration = {
id: ${JSON.stringify(providerId)},
label: "Simulation non-Claude provider",
async connect() {
  let listener: ((event: ProviderEvent) => void) | null = null;
  const emit = (event: ProviderEvent) => listener?.(event);
  let turn = 0;
  return {
    version: 1,
    capabilities: CAPABILITIES,
    async send(input: ProviderInput) {
      if (input.type === "catalog") {
        emit({
          type: "catalog",
          requestId: input.requestId,
          catalog: {
            models: [{ id: "sim-other-model", label: "Sim other model" }],
            modes: [],
            thinkingOptions: [],
            defaultModel: "sim-other-model",
          },
        });
        return;
      }
      if (input.type === "session.open") {
        emit({
          type: "session.opened",
          requestId: input.requestId,
          sessionId: input.sessionId,
          capabilities: CAPABILITIES,
          restoration: "core",
          persistence: { version: 1, data: { token: input.sessionId } },
          cwd: input.config.cwd,
        });
        emit({ type: "session.ready", requestId: input.requestId, sessionId: input.sessionId });
        return;
      }
      if (input.type === "session.prompt") {
        turn += 1;
        const text = typeof input.prompt.text === "string" ? input.prompt.text : JSON.stringify(input.prompt);
        await appendFile(LOG_PATH, JSON.stringify({ turn, text }) + "\\n");
        const turnId = "sim-other-turn-" + turn;
        emit({
          type: "session.prompt_result",
          sessionId: input.sessionId,
          clientMessageId: input.prompt.clientMessageId,
          result: { type: "turn", turnId },
        });
        emit({ type: "session.turn", sessionId: input.sessionId, turnId, state: "started" });
        emit({
          type: "timeline.item",
          sessionId: input.sessionId,
          item: { type: "assistant_message", id: "sim-other-answer-" + turn, text: "SIM_OTHER_REPLY_" + turn },
        });
        emit({ type: "session.turn", sessionId: input.sessionId, turnId, state: "completed" });
        return;
      }
      if (input.type === "session.close") {
        emit({ type: "session.closed", sessionId: input.sessionId });
      }
      if ("requestId" in input) {
        emit({ type: "request.completed", requestId: input.requestId });
      }
    },
    onEvent(next: (event: ProviderEvent) => void) {
      listener = next;
      return () => { if (listener === next) listener = null; };
    },
    async close() {},
  };
},
};

export default function contribute(server: { registerProvider(p: ProviderRegistration): void }) {
server.registerProvider(provider);
return () => undefined;
}
`);
      assert.equal((await f.client.installDirectoryPlugin(providerDir)).status, 'running');
      scope.add('provider plugin', () => f.client.removePlugin(pluginId));

      await f.settings({ idleMinutes: 50 });
      const id = await f.agent('claude');
      scope.add('compaction off', () => f.rpc('toggle', { agentId: id, enabled: false }));
      await f.turn(id, 'SWITCH_CLAUDE_1: reply without tools.');
      await scheduled(f, id);
      const sessionBefore = (await f.refresh(id)).persistence.sessionId;
      const observerBefore = await f.ledger(id);

      // Moves the conversation to `target` and sends it `text`. Where the host
      // switches without a prompt, `switched` runs between the two.
      const switchProvider = async (target, text, switched = async () => {}) => {
        // COMPAT(imperativeProviderSwitch): added in Paseo v0.23.0, whose client ignores a prompt given
        // with the switch; remove the combined request once the minimum is 0.23.0 or later.
        if (f.client.getLastServerInfoMessage()?.features?.imperativeProviderSwitch !== true) {
          await f.client.switchAgentProvider(id, { ...target, text });
          return;
        }
        await f.client.switchAgentProvider(id, target);
        await switched();
        await f.send(id, text);
      };
      // Switch Claude -> non-Claude on the same conversation ID.
      const statePath = join(f.home, 'plugin-data/auto-compact-for-claude/state.json');
      const reservationInvalidated = when => waitFor(async () => {
        const state = JSON.parse(await readFile(statePath, 'utf8'));
        const job = state.jobs.find(entry => entry.agentId === id);
        return job?.status === 'skipped' ? job : null;
      }, `invalidated reservation in state.json after ${when}`, STEP_MS, f.waits);
      await switchProvider({ provider: providerId, model: 'sim-other-model' }, 'SWITCH_OTHER_1: reply on non-claude.', async () => {
        // The switch alone ends the reservation, before the other provider is sent anything.
        assert.equal(await f.row(id), null, 'a switched conversation must not return an eligible Auto Compact row');
        await reservationInvalidated('a switch without a prompt');
      });
      const other = await waitFor(async () => {
        const agent = await f.refresh(id);
        const rows = await f.timeline(id);
        return agent.provider === providerId &&
          agent.status === 'idle' && !agent.activeTurn &&
          rows.some(entry => entry.item.type === 'assistant_message' && entry.item.text.includes('SIM_OTHER_REPLY_1'))
          ? agent : null;
      }, 'non-Claude reply after provider switch', STEP_MS, f.waits);

      // Old Claude reservation must be invalidated, session RPC must return null
      // for the ineligible provider, and Compact now must be refused on non-Claude.
      assert.equal(await f.row(id), null, 'non-Claude conversation must not return an eligible Auto Compact row');
      const stateAfterSwitch = await reservationInvalidated('switch to non-Claude');
      assert.equal(stateAfterSwitch.status, 'skipped', JSON.stringify(stateAfterSwitch));
      // Use the current identity so the request reaches provider eligibility.
      const refusedId = randomUUID();
      const refused = await f.rpc('now', {
        agentId: id, revision: other.lastUserMessageAt, operationId: refusedId,
        target: { sessionId: other.persistence?.sessionId ?? null, activityKey: null },
      });
      assert.equal(refused.code, 'blocked', JSON.stringify(refused));
      assert.equal(refused.reason, 'conversation_unavailable', JSON.stringify(refused));
      assert.equal(refused.operation, null);
      assert.equal((await f.rpc('operation', { operationId: refusedId })).operation, null);

      // Switch non-Claude -> Claude on the same conversation ID.
      const repliesBeforeReturn = new Set(
        (await f.timeline(id)).filter(e => e.item.type === 'assistant_message').map(e => e.item.text),
      );
      await switchProvider({ provider: 'claude', model: 'claude-sonnet-4-6[1m]', modeId: 'default' },
        'SWITCH_CLAUDE_2: reply without tools.');
      await waitFor(async () => {
        const agent = await f.refresh(id);
        const rows = await f.timeline(id);
        const own = rows.findLast(e => e.item.type === 'assistant_message' && !repliesBeforeReturn.has(e.item.text));
        return agent.provider === 'claude' && own ? own : null;
      }, 'Claude reply after switching back from non-Claude', STEP_MS, f.waits);

      const row2 = await scheduled(f, id);
      const sessionAfter = (await f.refresh(id)).persistence.sessionId;
      const observerAfter = await f.ledger(id);
      assert.notEqual(sessionAfter, sessionBefore, 'returning to Claude must use a fresh Claude session');
      // The unchanged observer keeps the conversation's folder, and the new
      // Claude process writes there as a new generation of its own session.
      assert.equal(observerAfter.launchId, observerBefore.launchId, 'returning to Claude keeps the observer folder');
      assert.notEqual(observerAfter.generation, observerBefore.generation, 'returning to Claude starts a fresh observer');
      assert.equal(observerAfter.sessionId, sessionAfter, 'the fresh observer records the fresh Claude session');

      // Compact now must succeed cleanly on the returned Claude session.
      const operationId = randomUUID();
      const accepted = await f.rpc('now', { agentId: id, revision: row2.revision, target: row2.target, operationId });
      assert.equal(accepted.status, 'running', JSON.stringify(accepted));
      const settled = await settledAgainstEvidence(f, id, operationId);
      assert.equal(settled.outcome, 'succeeded', JSON.stringify(settled));

      // Confirm zero /compact commands ever reached the non-Claude provider.
      const loggedPrompts = (await readFile(promptLog, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
      assert(loggedPrompts.some(entry => entry.text.includes('SWITCH_OTHER_1')), JSON.stringify(loggedPrompts));
      assert(!loggedPrompts.some(entry => entry.text.includes('/compact')),
        `non-Claude provider must never receive /compact: ${JSON.stringify(loggedPrompts)}`);
      return { otherPrompts: loggedPrompts.length };
    },
  },
  {
    name: 'two Claude accounts keep separate transcripts and only the enabled provider compacts',
    async run({ fixture: f, model }, { scope }) {
      const accounts = await f.installClaudeAccounts();
      if (!accounts)
        return { skipped: 'Claude account directories require stable Paseo 0.23 or later' };

      const original = await f.settings();
      scope.add('restore automation', () => f.settings(original));
      const a = await openAccount(f, scope, accounts.a);
      const b = await openAccount(f, scope, accounts.b);
      // Keep earlier conversations out of this window.
      const disabledProviders = [...new Set([...original.disabledProviders, 'claude', 'claude-env'])];
      // Keep the long delay until both native turns have closed and B is disabled.
      const setupMinutes = 50;
      await f.settings({ enabled: true, idleMinutes: setupMinutes, disabledProviders });
      const start = model.requests.length;
      // B must have had a chance to compact by the time we check A's result.
      const held = await reserveAccount(f, b);
      const active = await reserveAccount(f, a);
      assert.notEqual(active.sessionId, held.sessionId);
      assert(held.dueAt <= active.dueAt);
      await checkAccount(f, active, held, 0);
      await checkAccount(f, held, active, 0);
      // An unrecognized request (including the default account) must fail the comparison.
      const requests = () => model.requests.slice(start).map(r => [r.account, r.compaction]);
      const replies = [['b', false], ['a', false]];
      assert.deepEqual(requests(), replies);

      const disabled = [...disabledProviders, b.provider];
      await f.settings({ disabledProviders: disabled });
      assert(f.clock.wallNow() < held.dueAt, 'disabled B before either reservation matured');
      assert.deepEqual(new Set((await f.settings()).disabledProviders), new Set(disabled));
      const off = await f.row(held.id);
      assert.equal(off.enabled, true);
      assert.equal(off.status, 'disabled');
      assert.equal((await scheduled(f, active.id)).dueAt, active.dueAt);

      // Idle time starts at turn end. Leave at least a minute for A from
      // here, even if reading the transcripts took most of the first minute.
      const endedAt = active.dueAt - setupMinutes * MINUTE_MS;
      const idleMinutes = 1 + Math.ceil((f.clock.wallNow() - endedAt) / MINUTE_MS);
      assert(idleMinutes < setupMinutes);
      await f.settings({ idleMinutes });
      const dueAt = (await scheduled(f, active.id)).dueAt;
      assert.equal(dueAt, endedAt + idleMinutes * MINUTE_MS);
      const result = await waitFor(async () => {
        const row = await f.row(active.id);
        return row.status === 'completed' && row.operationId ? row : null;
      }, 'automatic compaction on account A', MINUTE_MS + AUTOMATIC_MS, f.waits);
      // Both deadlines shifted by the same amount. B's opportunity has passed.
      assert(f.clock.wallNow() >= held.dueAt - (setupMinutes - idleMinutes) * MINUTE_MS);
      const outcome = await settledAgainstEvidence(f, active.id, result.operationId);
      assert.equal(outcome.outcome, 'succeeded');
      const { operation } = await f.rpc('operation', { operationId: result.operationId });
      assert.equal(operation.kind, 'automatic');
      assert.equal(operation.agentId, active.id);
      assert(operation.createdAt >= dueAt, 'the automatic request began when A was due');
      await checkAccount(f, active, held, 1);
      await checkAccount(f, held, active, 0);
      assert.equal((await f.row(held.id)).status, 'disabled');
      assert.deepEqual(requests(), [...replies, ['a', true]]);
      const summary = model.requests[start + 2];
      assert(summary.at >= operation.createdAt);
    },
  },
];
