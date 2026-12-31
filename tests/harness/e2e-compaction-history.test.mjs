// What the upgrade run believes of a compaction an earlier release was asked
// for (tests/e2e/compaction-history.mjs), and whether a later release still
// says the same. The conversation is a fake: its state file, RPC answers,
// timeline and model count are given as the releases and Paseo record them.
import assert, { AssertionError } from 'node:assert/strict';
import { test } from 'node:test';
import { UnexpectedOutcome, compactionHistory } from '../e2e/compaction-history.mjs';
import { WaitTimedOut } from '../simulation/scope.mjs';
import { anInstanceOf, assertSame, sameAs } from '../support/same.ts';
import { fakeTimers } from '../support/timers.ts';
import { trackedWorks } from '../support/tracked.ts';

const WAIT_MS = 45_000;
// v1.3.2 as its tag names it, on the Paseo its expiry was measured on.
const MEASURED = { revision: '778b088b7974d36e4a8fe01249eec71a21fcd09f', status: 'verified', paseo: '0.23.0' };
const ORDINARY = { revision: 'a'.repeat(40), status: 'verified', paseo: '0.23.0' };
const rejected = sameAs(anInstanceOf(AssertionError));
const op = (more = {}) => ({ id: 'op', agentId: 'a', revision: 'r1', target: { sessionId: 's1', activityKey: 'k1' }, kind: 'manual',
  state: 'succeeded', createdAt: 1, updatedAt: 2, result: { code: 'completed', message: 'done', reason: 'completed' },
  evidence: { dispatchStartedAt: 1 }, ...more });
const expired = (more = {}) => op({ state: 'expired', evidence: undefined,
  result: { code: 'expired_before_dispatch', message: 'late', reason: 'expired' }, ...more });
const message = (id, text) => ({ turnId: `turn ${id}`, item: { type: 'user_message', clientMessageId: id, text } });
const command = id => message(id, '/compact');
const PROMPT = message('hello', 'LEGACY: reply without tools.');
// The scheduled row the request was made from.
const ROW = { revision: 'r1', target: { sessionId: 's1', activityKey: 'k1' } };
const boundary = id => ({ turnId: `turn ${id}`, item: { type: 'compaction', status: 'completed', trigger: 'manual' } });
const shown = ({ evidence: _evidence, requestId, ...record }) => ({ ...record, id: requestId ?? record.id });
const ACCEPTED = { status: 'running', code: 'accepted', operationId: 'op' };

// Conversation `a`, not compacted yet. `compacts(record)` is a compaction that
// was sent; the row and the operation RPC answer from the state, as a release does.
function setup() {
  const timers = fakeTimers();
  const owner = trackedWorks({ note: failure => assert.fail(failure.error), clock: timers });
  const world = { requests: 3, session: 's1', timeline: [PROMPT], state: { version: 1, jobs: [], operations: [] }, rowStatus: undefined };
  const own = () => world.state.operations?.filter(entry => entry.agentId === 'a') ?? [];
  const fixture = {
    waits: { clock: timers, owner },
    refresh: async () => ({ persistence: { sessionId: world.session } }),
    timeline: async () => world.timeline,
    row: async () => ({ status: world.rowStatus ?? { succeeded: 'completed' }[own().at(-1)?.state] ?? own().at(-1)?.state,
      latestOperation: own().length ? shown(own().at(-1)) : null }),
    rpc: async (name, { operationId }) => {
      assert.equal(name, 'operation');
      const found = world.state.operations.find(entry => shown(entry).id === operationId);
      return { operation: found ? shown(found) : null };
    },
  };
  const history = compactionHistory({ fixture, requests: () => world.requests, readState: async () => structuredClone(world.state), waitMs: WAIT_MS });
  const compacts = (record = op()) => {
    world.requests++;
    world.timeline = [...world.timeline, command(record.id), boundary(record.id)];
    world.state.operations?.push(record);
  };
  return { timers, world, history, compacts };
}
// The witness of what `change` did once Compact now was asked for.
async function captured(change, { release = ORDINARY, answer = ACCEPTED, row = ROW } = {}) {
  const f = setup();
  const before = await f.history.baseline('a', row);
  change(f);
  return { ...f, witness: await f.history.capture(before, answer, release) };
}

test('a completed request is witnessed by its own operation, one model request and one manual boundary', async () => {
  const { witness, history } = await captured(f => f.compacts());
  assertSame([witness.outcome, witness.limitation, witness.operation], ['completed', null, shown(op())]);
  await history.retained(witness, 'operation');
});

test('another operation\'s success is not the accepted one\'s', async () => {
  const f = setup();
  const before = await f.history.baseline('a', ROW);
  f.compacts(op({ id: 'other' }));
  const outcome = f.history.capture(before, ACCEPTED, ORDINARY);
  const failed = assert.rejects(outcome, sameAs(anInstanceOf(WaitTimedOut, { timeout: WAIT_MS })));
  await f.timers.jump(WAIT_MS);
  await failed;
});

test('a success without exactly its native evidence is refused', async () => {
  for (const change of [
    f => { f.compacts(); f.world.requests++; },
    f => { f.compacts(); f.world.requests--; },
    f => { f.compacts(); f.world.timeline.push(boundary('op')); },
    f => { f.compacts(); f.world.timeline.push(command('op')); },
    f => { f.compacts(); f.world.timeline = [PROMPT, command('op'), boundary('hello')]; },
    f => { f.compacts(); f.world.timeline.push(command('other')); },
    f => { f.compacts(); f.world.session = 's2'; },
    f => f.compacts(op({ target: { sessionId: 's2', activityKey: 'k1' } })),
    f => f.compacts(op({ target: { sessionId: 's1', activityKey: 'k0' } })),
    f => f.compacts(op({ target: { activityKey: 'k1' } })),
    f => f.compacts(op({ target: { sessionId: 's1' } })),
    f => f.compacts(op({ revision: 'r0' })),
    f => f.compacts(op({ agentId: 'b' })),
  ]) await assert.rejects(captured(change), rejected, String(change));
});

test('an expiry is taken only from the measured release on the measured Paseo, once its revision is verified', async () => {
  const expires = f => { f.world.state.operations.push(expired()); };
  const { witness, history } = await captured(expires, { release: MEASURED });
  assert.equal(witness.outcome, 'expired-unsent');
  assert(witness.limitation);
  await history.retained(witness, 'operation');
  for (const other of [ORDINARY, { ...MEASURED, paseo: '0.23.1' }, { ...MEASURED, status: 'unverified' }])
    await assert.rejects(captured(expires, { release: other }), sameAs(anInstanceOf(UnexpectedOutcome, { state: 'expired', code: 'expired_before_dispatch', reason: 'expired' })));
});

test('the measured release gets no other failure excused', async () => {
  for (const record of [
    expired({ state: 'unknown' }), expired({ state: 'failed', result: { code: 'failed_before_dispatch', message: '', reason: 'expired' } }),
    expired({ result: { code: 'expired_before_dispatch', message: '', reason: 'unconfirmed' } }), expired({ result: null }),
  ]) await assert.rejects(captured(f => { f.world.state.operations.push(record); }, { release: MEASURED }), sameAs(anInstanceOf(UnexpectedOutcome)));
});

test('an expiry with any sign of a send is refused', async () => {
  for (const sent of [
    f => { f.world.state.operations.push(expired({ evidence: { dispatchStartedAt: 1 } })); },
    f => { f.world.state.operations.push(expired()); f.world.requests++; },
    f => { f.world.state.operations.push(expired()); f.world.timeline.push(command('op')); },
    f => { f.world.state.operations.push(expired()); f.world.timeline.push(boundary('hello')); },
    // Sent under another ID, with nothing else to show for it.
    f => { f.world.state.operations.push(expired()); f.world.timeline.push(command('other')); },
    // A timeline without the turn before the request proves nothing absent.
    f => { f.world.state.operations.push(expired()); f.world.timeline = []; },
  ]) await assert.rejects(captured(sent, { release: MEASURED }), rejected, String(sent));
});

test('a row of a release that names no target binds the request by its revision and session', async () => {
  const row = { revision: 'r1' };
  assert.equal((await captured(f => f.compacts(), { row })).witness.outcome, 'completed');
  await assert.rejects(captured(f => f.compacts(op({ revision: 'r0' })), { row }), rejected);
});

test('a scheduled row that names another session than Paseo does is refused, though its operation agrees', async () => {
  const target = { sessionId: 's2', activityKey: 'k1' };
  await assert.rejects(captured(f => { f.world.state.operations.push(expired({ target })); },
    { release: MEASURED, row: { revision: 'r1', target } }), rejected);
});

test('a request known by an ID of its own keeps the operation\'s own ID too', async () => {
  const f = await captured((f) => {
    f.compacts(op({ id: 'own', requestId: 'op' }));
  });
  // The caller knows it by one, and its command and receipt carry the other.
  assertSame([f.witness.operation.id, f.witness.ownId], ['op', 'own']);
  await f.history.retained(f.witness, 'operation');
  f.world.state.operations[0].id = 'rewritten';
  await assert.rejects(f.history.retained(f.witness, 'operation'), rejected);
});

test('history a restart did not keep on the timeline is no failure: only more of it is', async () => {
  const f = await captured(f => f.compacts());
  f.world.timeline = [message(undefined, '/compact')];
  await f.history.retained(f.witness, 'operation');
  f.world.timeline.push(message(undefined, '/compact'));
  await assert.rejects(f.history.retained(f.witness, 'operation'), rejected);
});

test('a later release that lost, relabelled, repeated or added to the history is refused', async () => {
  const fresh = op({ id: 'fresh', agentId: 'b' });
  for (const [start, release] of [[f => f.compacts(), ORDINARY], [f => { f.world.state.operations.push(expired()); }, MEASURED]]) {
    for (const change of [
      // The old record is gone, though a new conversation's is intact.
      f => { f.world.state.operations = [fresh]; f.world.rowStatus = 'completed'; },
      f => { f.world.state.operations[0].state = f.world.state.operations[0].state === 'expired' ? 'succeeded' : 'unknown'; },
      f => { f.world.state.operations[0].result.code = 'legacy_outcome'; },
      f => { f.world.state.operations[0].evidence = { dispatchStartedAt: 9 }; },
      f => { f.world.state.operations.push(op({ id: 'again' })); },
      f => { f.world.timeline.push(boundary('again')); },
      f => { f.world.session = 's2'; },
      f => { f.world.rowStatus = 'scheduled'; },
    ]) {
      const f = await captured(start, { release });
      f.world.state.operations.push(fresh);
      await f.history.retained(f.witness, 'operation');
      change(f);
      await assert.rejects(f.history.retained(f.witness, 'operation'), rejected, `${f.witness.outcome}: ${change}`);
    }
  }
});

test('history a release kept only as a finished job comes back as a legacy operation of that job\'s work', async () => {
  const done = { answer: { status: 'completed', detail: 'done' } };
  const finished = job => (f) => { delete f.world.state.operations; f.world.state.jobs.push({ agentId: 'a', revision: 'r1', ...job }); f.compacts(); };
  const f = await captured(finished({ sessionId: 's1', activityKey: 'k1' }), done);
  assertSame([f.witness.outcome, f.witness.operation], ['completed', null]);
  f.world.rowStatus = 'completed';
  await f.history.retained(f.witness, 'job');
  const rebuilt = op({ id: 'legacy-1', kind: 'legacy', evidence: undefined, result: { code: 'legacy_outcome', message: 'done' } });
  f.world.state.operations = [rebuilt];
  await f.history.retained(f.witness, 'legacy');
  for (const wrong of [{ kind: 'manual' }, { state: 'unknown' }, { id: 'op' }, { revision: 'r0' },
    { target: { sessionId: 's2', activityKey: 'k1' } }, { target: { sessionId: 's1', activityKey: 'k0' } },
    // What the job named is not dropped.
    { target: { sessionId: 's1' } }, { target: { sessionId: 's1', activityKey: null } }, { target: { sessionId: null, activityKey: 'k1' } }]) {
    f.world.state.operations = [{ ...rebuilt, ...wrong }];
    await assert.rejects(f.history.retained(f.witness, 'legacy'), rejected, JSON.stringify(wrong));
  }
  // A job need not name its session or activity; what it left out is not made up.
  const bare = await captured(finished({}), done);
  bare.world.state.operations = [{ ...rebuilt, target: { sessionId: null, activityKey: null } }];
  await bare.history.retained(bare.witness, 'legacy');
  for (const target of [{ sessionId: 's2', activityKey: null }, { sessionId: 's1', activityKey: null }, { sessionId: null, activityKey: 'k1' }]) {
    bare.world.state.operations = [{ ...rebuilt, target }];
    await assert.rejects(bare.history.retained(bare.witness, 'legacy'), rejected, JSON.stringify(target));
  }
  // The job itself is of the request's work.
  for (const other of [{ revision: 'r0' }, { sessionId: 's2' }, { activityKey: 'k0' }])
    await assert.rejects(captured(finished(other), done), rejected, JSON.stringify(other));
});

test('a release without operations compacted only if the new command\'s own turn has the manual boundary', async () => {
  const automatic = id => ({ turnId: `turn ${id}`, item: { type: 'compaction', status: 'completed', trigger: 'auto' } });
  const unturned = ({ item }) => ({ item });
  const compacted = rows => (f) => {
    delete f.world.state.operations;
    f.world.state.jobs.push({ agentId: 'a', revision: 'r1' });
    f.world.requests++;
    f.world.timeline = [PROMPT, ...rows];
  };
  const answer = { status: 'completed', detail: 'done' };
  assert.equal((await captured(compacted([command('sent'), boundary('sent')]), { answer })).witness.outcome, 'completed');
  for (const rows of [[command('sent'), boundary('hello')], [command('sent'), automatic('sent')],
    [unturned(command('sent')), unturned(boundary('sent'))], [message(undefined, '/compact'), boundary(undefined)]])
    await assert.rejects(captured(compacted(rows), { answer }), rejected, JSON.stringify(rows));
});
