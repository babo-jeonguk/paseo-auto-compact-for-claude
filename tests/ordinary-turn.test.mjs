import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createOrdinaryTurn } from '../shared/ordinary-turn.ts';

const POLICY = { ttl: '1h', source: 'settings' };
const EVIDENCE = { startedAt: 1, model: 'earlier', policy: POLICY };
const ledgerOf = (changes = {}) => ({ revision: 0, activeTurns: [], pendingInputs: 0, ordinaryEndedAt: null,
  ordinaryRevision: null, cacheRequest: null, clockEpoch: 0, ...changes });
const accounting = (changes) => {
  const ledger = ledgerOf(changes);
  return { ledger, turns: createOrdinaryTurn(ledger) };
};
// A user's follow-up while turn `turnId` runs.
const followUp = turnId => ({ text: 'follow-up', turnId, wait: true, origin: { kind: 'sdk' } });
const answered = turnId => ({ turnId, isAborted: false, reason: 'answer' });
// A whole model request of a step, as the hook orders it.
function modelStep(turns, e, { startedAt = 100, policy = POLICY, model = 'model' } = {}) {
  const step = turns.step(e);
  step.requested(startedAt, policy);
  step.sending();
  step.returned({ usage: { model } });
}

test('only a typed /compact is no activity; every other input ends the evidence of an idle conversation', () => {
  const idle = { ordinaryEndedAt: 5, ordinaryRevision: 0, cacheRequest: EVIDENCE };
  for (const text of ['/compact', '  /compact  ', '/compact keep the plan', '/compact\nkeep']) {
    const { ledger, turns } = accounting(idle);
    assert.equal(turns.submitted({ text }), false, JSON.stringify(text));
    assert.deepEqual(ledger, ledgerOf(idle), JSON.stringify(text));
  }
  for (const [text, pendingInputs] of [['/compact-more', 0], ['/help', 0], ['  /help', 0], ['hello', 1], ['', 1], ['/Compact', 0]]) {
    const { ledger, turns } = accounting(idle);
    assert.equal(turns.submitted({ text }), true, JSON.stringify(text));
    assert.deepEqual(ledger, ledgerOf({ revision: 1, pendingInputs }), JSON.stringify(text));
  }
});

test('a turn started takes the whole batch of waiting inputs, except a child turn and /compact', () => {
  const { ledger, turns } = accounting({ pendingInputs: 2, revision: 7 });
  turns.started({ turnId: 'child', agentId: 'agent', text: 'work' });
  // An agent ID that is empty is still an agent's.
  turns.started({ turnId: 'child-2', agentId: '', text: 'work' });
  turns.started({ turnId: 'compact', text: ' /compact now' });
  assert.deepEqual(ledger, ledgerOf({ pendingInputs: 2, revision: 7, activeTurns: ['child', 'child-2', 'compact'] }));
  turns.started({ turnId: 'main', text: 'hello' });
  assert.equal(ledger.pendingInputs, 0);
  assert.equal(ledger.revision, 7, 'the inputs it took already moved the revision');
  turns.started({ turnId: 'next', text: '/help' });
  assert.equal(ledger.revision, 8, 'a turn no input announced is activity of its own');
});

test('a turn is active once however often it is seen, and any end of it removes it', () => {
  const { ledger, turns } = accounting();
  turns.started({ turnId: 'main', text: 'hello' });
  turns.step({ turnId: 'main' });
  turns.step({ turnId: 'child', agentId: 'agent' });
  turns.step({ turnId: 'main' });
  turns.started({ turnId: 'child', agentId: 'agent', text: 'work' });
  assert.deepEqual(ledger.activeTurns, ['main', 'child']);
  assert.equal(turns.completed({ turnId: 'child', agentId: 'agent', reason: 'answer' }), null, 'a child has no idle start');
  assert.deepEqual(ledger.activeTurns, ['main']);
  assert.equal(turns.completed({ turnId: 'main', isAborted: true, reason: 'answer' }), null);
  assert.deepEqual(ledger.activeTurns, []);
});

test('a follow-up stays waiting until a turn whose later step took it answers', () => {
  const { ledger, turns } = accounting();
  turns.started({ turnId: 'main', text: 'hello' });
  modelStep(turns, { turnId: 'main' });
  for (const waiting of [1, 2]) {
    turns.submitted(followUp('main'));
    turns.step({ turnId: 'main' });
    assert.equal(ledger.pendingInputs, waiting, 'taken, not yet answered');
  }
  // After its last step, so the turn cannot have taken it; a child's step takes nothing.
  turns.submitted(followUp('main'));
  modelStep(turns, { turnId: 'child', agentId: 'agent' });
  const finish = turns.completed(answered('main'));
  assert.equal(ledger.pendingInputs, 1, 'before the end time is read');
  assert.equal(typeof finish, 'function');
});

test('a report delivered into the running turn is not waiting, and one that asks to wait is', () => {
  for (const kind of ['task-notification', 'peer', 'peer-send-message'])
    for (const [wait, pendingInputs] of [[false, 0], [undefined, 0], [true, 1]]) {
      const { ledger, turns } = accounting();
      turns.started({ turnId: 'main', text: 'hello' });
      turns.submitted({ text: 'report', turnId: 'main', wait, origin: { kind } });
      assert.equal(ledger.pendingInputs, pendingInputs, `${kind}, wait: ${wait}`);
      assert.equal(ledger.revision, 2, 'activity either way');
    }
});

test('an input that arrives while the end time is read still waits, and is part of the revision that is idle', () => {
  for (const endedAt of [900, null]) {
    const { ledger, turns } = accounting();
    turns.started({ turnId: 'main', text: 'hello' });
    modelStep(turns, { turnId: 'main' });
    turns.submitted(followUp('main'));
    modelStep(turns, { turnId: 'main' });
    const finish = turns.completed(answered('main'));
    assert.equal(ledger.ordinaryEndedAt, null);
    // The turn is no longer active, so these belong to the next one, a report too.
    turns.submitted(followUp('main'));
    turns.submitted({ text: 'report', turnId: 'main', wait: false, origin: { kind: 'peer' } });
    finish(endedAt);
    assert.equal(ledger.pendingInputs, 2);
    assert.equal(ledger.revision, 4);
    assert.equal(ledger.ordinaryEndedAt, endedAt);
    assert.equal(ledger.ordinaryRevision, endedAt === null ? null : 4);
  }
});

test('an answer without a known request time is idle, and carries no cache evidence', () => {
  for (const step of [null, { startedAt: null }]) {
    const { ledger, turns } = accounting();
    turns.started({ turnId: 'main', text: 'hello' });
    ledger.cacheRequest = EVIDENCE;
    if (step) modelStep(turns, { turnId: 'main' }, step);
    turns.completed(answered('main'))(900);
    assert.equal(ledger.cacheRequest, null);
    assert.equal(ledger.ordinaryEndedAt, 900);
    assert.equal(ledger.ordinaryRevision, 1);
  }
});

test('a turn that ends without an answer keeps its inputs waiting and drops the evidence', () => {
  for (const end of [{ turnId: 'main', isAborted: true, reason: 'answer' }, { turnId: 'main', isAborted: false, reason: 'error' }]) {
    const { ledger, turns } = accounting();
    turns.started({ turnId: 'main', text: 'hello' });
    turns.submitted(followUp('main'));
    modelStep(turns, { turnId: 'main' });
    assert.equal(turns.completed(end), null);
    assert.equal(ledger.pendingInputs, 1);
    assert.equal(ledger.cacheRequest, null);
    // The same turn seen again answers for nothing it took before that end.
    modelStep(turns, { turnId: 'main' });
    turns.completed(answered('main'))(900);
    assert.equal(ledger.pendingInputs, 1);
    assert.equal(ledger.ordinaryEndedAt, 900, 'it is still the ordinary turn');
  }
});

test('the end of a main turn that is not the ordinary one leaves the idle start and the evidence of the last request', () => {
  const { ledger, turns } = accounting();
  turns.started({ turnId: 'main', text: 'hello' });
  modelStep(turns, { turnId: 'main' });
  turns.completed(answered('main'))(900);
  const evidence = ledger.cacheRequest;
  assert.equal(turns.completed(answered('other')), null);
  assert.equal(turns.completed(answered('main')), null, 'an answered turn is no longer the ordinary one');
  assert.deepEqual([ledger.cacheRequest, ledger.ordinaryEndedAt], [evidence, 900]);
});

test('a step publishes its own request once the answer is in, and only then', () => {
  const { ledger, turns } = accounting({ cacheRequest: EVIDENCE });
  const step = turns.step({ turnId: 'main' });
  assert.deepEqual(ledger.cacheRequest, EVIDENCE, 'until its request time is known');
  step.requested(100, POLICY);
  assert.equal(ledger.cacheRequest, null);
  step.sending();
  step.returned({ usage: { model: 'opus' } });
  assert.deepEqual(ledger.cacheRequest, { startedAt: 100, model: 'opus', policy: POLICY });
  for (const result of [undefined, null, {}, { usage: null }, { usage: {} }]) {
    const next = turns.step({ turnId: 'main' });
    next.requested(200, null);
    next.sending();
    next.returned(result);
    assert.deepEqual(ledger.cacheRequest, { startedAt: 200, model: null, policy: null });
  }
});

test('a step whose request time is unknown, or whose clock was corrected meanwhile, publishes nothing', () => {
  const { ledger, turns } = accounting();
  const unknown = turns.step({ turnId: 'main' });
  unknown.requested(null, POLICY);
  unknown.sending();
  ledger.cacheRequest = EVIDENCE;
  unknown.returned({ usage: { model: 'opus' } });
  assert.deepEqual(ledger.cacheRequest, EVIDENCE);
  const corrected = turns.step({ turnId: 'main' });
  corrected.requested(100, POLICY);
  // The save before the request may correct the clock itself; only a later correction counts.
  ledger.clockEpoch++;
  corrected.sending();
  ledger.clockEpoch++;
  ledger.cacheRequest = EVIDENCE;
  corrected.returned({ usage: { model: 'opus' } });
  assert.deepEqual(ledger.cacheRequest, EVIDENCE);
  const before = turns.step({ turnId: 'main' });
  before.requested(300, POLICY);
  ledger.clockEpoch++;
  before.sending();
  before.returned({ usage: { model: 'opus' } });
  assert.equal(ledger.cacheRequest.startedAt, 300);
});

test('a child\'s step leaves the evidence and the request time of the main turn alone', () => {
  const { ledger, turns } = accounting();
  turns.started({ turnId: 'main', text: 'hello' });
  modelStep(turns, { turnId: 'main' });
  const evidence = ledger.cacheRequest;
  modelStep(turns, { turnId: 'child', agentId: 'agent' }, { startedAt: null, policy: null });
  assert.deepEqual(ledger.cacheRequest, evidence);
  turns.completed(answered('main'))(900);
  assert.deepEqual(ledger.cacheRequest, evidence, 'the main request time is still known');
});

test('steps that overlap each publish their own request', () => {
  const { ledger, turns } = accounting();
  const first = turns.step({ turnId: 'main' });
  first.requested(100, POLICY);
  first.sending();
  const second = turns.step({ turnId: 'main' });
  second.requested(200, { ttl: null, source: 'default' });
  second.sending();
  second.returned({ usage: { model: 'two' } });
  assert.deepEqual(ledger.cacheRequest, { startedAt: 200, model: 'two', policy: { ttl: null, source: 'default' } });
  first.returned({ usage: { model: 'one' } });
  assert.deepEqual(ledger.cacheRequest, { startedAt: 100, model: 'one', policy: POLICY });
});

test('a model switch is activity, a discard is not, and neither forgets the inputs a turn took', () => {
  for (const [name, moved] of [['modelSwitched', 1], ['discardEvidence', 0]]) {
    const { ledger, turns } = accounting();
    turns.started({ turnId: 'main', text: 'hello' });
    turns.submitted(followUp('main'));
    modelStep(turns, { turnId: 'main' });
    ledger.ordinaryEndedAt = 5;
    ledger.ordinaryRevision = ledger.revision;
    const { revision } = ledger;
    turns[name]();
    assert.deepEqual(ledger, ledgerOf({ revision: revision + moved, activeTurns: ['main'], pendingInputs: 1 }), name);
    turns.completed(answered('main'))(900);
    assert.equal(ledger.pendingInputs, 0, name);
  }
});

test('an end time that cannot be read ends the turn, and leaves nothing of an earlier idle start', () => {
  const { ledger, turns } = accounting();
  turns.started({ turnId: 'first', text: 'hello' });
  turns.completed(answered('first'))(900);
  // Claude starts this one itself, so no input cleared the first one's idle start.
  turns.started({ turnId: 'second', text: 'hello' });
  assert.deepEqual([ledger.ordinaryEndedAt, ledger.ordinaryRevision], [900, 1]);
  turns.completed(answered('second'))(null);
  assert.deepEqual([ledger.ordinaryEndedAt, ledger.ordinaryRevision], [null, null]);
  assert.equal(turns.completed(answered('second')), null);
});

test('work begun on one ledger ends on it, though another was made meanwhile', () => {
  for (const endedAt of [900, null]) {
    const old = accounting({ ordinaryEndedAt: 5, ordinaryRevision: 0 });
    old.turns.started({ turnId: 'main', text: 'hello' });
    const step = old.turns.step({ turnId: 'main' });
    step.requested(100, POLICY);
    step.sending();
    const finish = old.turns.completed(answered('main'));
    const idle = { ordinaryEndedAt: 7, ordinaryRevision: 7, revision: 7 };
    const current = accounting(idle);
    current.turns.started({ turnId: 'main', text: 'hello' });
    step.returned({ usage: { model: 'opus' } });
    finish(endedAt);
    assert.deepEqual(old.ledger, ledgerOf({ revision: 1, cacheRequest: { startedAt: 100, model: 'opus', policy: POLICY },
      ordinaryEndedAt: endedAt, ordinaryRevision: endedAt === null ? null : 1 }));
    assert.deepEqual(current.ledger, ledgerOf({ ...idle, revision: 8, activeTurns: ['main'] }));
    assert.equal(typeof current.turns.completed(answered('main')), 'function', 'its own turn is still the ordinary one');
  }
});
