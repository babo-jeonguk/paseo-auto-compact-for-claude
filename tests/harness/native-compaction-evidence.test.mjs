// What counts as proof of a native compaction (tests/simulation/
// native-compaction-evidence.mjs), on a daemon's timeline and Claude's receipt
// as the simulation and the app runs read them.
import assert, { AssertionError } from 'node:assert/strict';
import { test } from 'node:test';
import { assertSingleNativeCompaction, commandTrace, completedBoundaries, nativeOutcome } from '../simulation/native-compaction-evidence.mjs';
import { anInstanceOf, assertSame, sameAs } from '../support/same.ts';

const message = (clientMessageId, turnId) => ({ turnId, item: { type: 'user_message', clientMessageId } });
const compaction = (turnId, { status = 'completed', trigger = 'manual' } = {}) => ({ turnId, item: { type: 'compaction', status, trigger } });
const rejected = sameAs(anInstanceOf(AssertionError));

// One conversation with a compaction that succeeded for the operation 'op'.
const COMPACTED = { rows: [message('hello', 't1'), message('op', 't2'), compaction('t2')],
  receipt: { id: 'op', status: 'completed', sessionId: 's1' }, session: 's1' };
function conversation(changed = {}) {
  const { rows, receipt, session } = { ...COMPACTED, ...changed };
  const reads = [];
  return { reads, receipt: async (agentId, id) => { reads.push(['receipt', agentId, id]); return receipt; },
    timeline: async agentId => { reads.push(['timeline', agentId]); return rows; },
    refresh: async agentId => { reads.push(['refresh', agentId]); return { persistence: { sessionId: session } }; } };
}

test('a trace holds the rows of the operation\'s command, every completed compaction and those of its turn, as read', () => {
  const rows = [message('op', 't2'), compaction('t2', { status: 'started' }), compaction('t2', { trigger: 'auto' }),
    compaction('t1'), message('other', 't3'), compaction('t2'), message('op', 't3'), compaction('t3')];
  const trace = commandTrace(rows, 'op');
  assertSame(trace.commands, [rows[0], rows[6]]);
  assertSame(trace.completed, [rows[2], rows[3], rows[5], rows[7]]);
  assertSame(trace.onTurn, [rows[2], rows[5]]);
  assertSame(completedBoundaries(rows), trace.completed);
  assert.deepEqual(commandTrace(rows, 'absent').onTurn, []);
  assert.deepEqual(commandTrace([message('op', undefined), compaction(undefined)], 'op').onTurn, [], 'a command without a turn has no boundary');
});

test('an outcome is success exactly when Claude completed the request and the command\'s turn has a manual boundary', async () => {
  const { rows, receipt } = COMPACTED;
  const elsewhere = [message('op', 't2'), compaction('t1')], automatic = [message('op', 't2'), compaction('t2', { trigger: 'auto' })];
  const failed = { ...receipt, status: 'failed' }, unknown = { ...receipt, status: 'unknown' };
  const cases = [
    ['both', { rows, receipt }, true],
    ['the boundary of another turn', { rows: elsewhere, receipt }, false],
    ['an automatic boundary', { rows: automatic, receipt }, false],
    ['no boundary', { rows: rows.slice(0, 2), receipt }, false],
    ['Claude failed it', { rows, receipt: failed }, false],
    ['Claude does not know', { rows: elsewhere, receipt: unknown }, false],
  ];
  for (const [name, changed, success] of cases) {
    for (const state of ['succeeded', 'failed', 'unknown']) {
      const outcome = nativeOutcome(conversation(changed), 'a', 'op', state);
      if ((state === 'succeeded') === success) assert.equal((await outcome).outcome, state, name);
      else await assert.rejects(outcome, rejected, `${name}, ${state}`);
    }
  }
});

test('the evidence of an outcome names what was read: the receipt, every completed compaction and the triggers of the command\'s turn', async () => {
  const f = conversation({ rows: [compaction('t1'), message('op', 't2'), compaction('t2', { trigger: 'auto' }), compaction('t2')] });
  assertSame(await nativeOutcome(f, 'a', 'op', 'succeeded'), { outcome: 'succeeded', native: 'completed', boundary: true,
    boundaries: 3, turnTriggers: ['auto', 'manual'], receipt: COMPACTED.receipt });
  assert.deepEqual(f.reads, [['receipt', 'a', 'op'], ['timeline', 'a']]);
});

test('a receipt that is not Claude\'s record of the request, or a command that is not one message with a turn, proves nothing', async () => {
  const { rows, receipt } = COMPACTED;
  for (const changed of [{ receipt: { ...receipt, id: 'other' } }, { receipt: {} }, { receipt: { ...receipt, status: 'dispatching' } },
    { rows: rows.slice(2) }, { rows: [...rows, message('op', 't3')] }, { rows: [message('op', undefined), compaction(undefined)] }]) {
    for (const state of ['succeeded', 'failed', 'unknown']) {
      const f = conversation(changed);
      await assert.rejects(nativeOutcome(f, 'a', 'op', state), rejected, JSON.stringify(changed));
      assert.equal(f.reads.length, 'receipt' in changed ? 1 : 2, 'the timeline is read only for a receipt of the request');
    }
  }
  const unreadable = new SyntaxError('torn');
  await assert.rejects(nativeOutcome({ ...conversation(), receipt: async () => { throw unreadable; } }, 'a', 'op', 'failed'), sameAs(unreadable));
});

test('one compaction in the same session with one model request passes; any single difference does not', async () => {
  const { rows, receipt } = COMPACTED;
  const check = (changed = {}, { operation = {}, ...facts } = {}) => assertSingleNativeCompaction(conversation(changed), 'a',
    { id: 'op', state: 'succeeded', ...operation }, { sessionId: 's1', requestsBefore: 3, requestsNow: 4, ...facts });
  await check();
  const differences = [
    ['the boundary of another turn', { rows: [rows[1], compaction('t1')] }],
    ['a second compaction', { rows: [...rows, compaction('t3')] }],
    ['another operation\'s receipt', { receipt: { ...receipt, id: 'other' } }],
    ['another session', { session: 's2' }],
    ['a session that was never known', { session: undefined }, { sessionId: undefined }],
    ['an operation without an ID', { rows: [message(undefined, 't2'), compaction('t2')], receipt: { status: 'completed' } }, { operation: { id: undefined } }],
    ['no model request', {}, { requestsNow: 3 }],
    ['a second model request', {}, { requestsNow: 5 }],
    ['an operation that did not succeed', { receipt: { ...receipt, status: 'failed' } }, { operation: { state: 'failed' } }],
  ];
  for (const [name, changed, facts] of differences) await assert.rejects(check(changed, facts), rejected, name);
});
