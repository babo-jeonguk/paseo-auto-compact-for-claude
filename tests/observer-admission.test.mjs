import assert from 'node:assert/strict';
import { test } from 'node:test';
import { OBSERVER_FILE_MAX_BYTES } from '../shared/observer.ts';
import { LEDGER, REQUEST, TEXT, observerFixture } from './support/observer.mjs';

// The observer's admission of /compact (design record §2.3 table A), its
// guarded invocations (tables B, F and N) and supersession (C15). Each test
// is named by the row it pins.

// An observer that has started and answered one ordinary turn, so a request
// prepared now passes every guard.
async function ready(t, options) {
  const f = observerFixture(t, options);
  await f.start();
  await f.ordinary();
  return f;
}
// An observer whose restore could not read the ledger, so its checked state is unknown (R1).
async function checkedUnknown(t) {
  const f = observerFixture(t);
  f.mod.fail(`fs.read ${LEDGER}`, 'EACCES: permission denied');
  await f.start();
  await f.ordinary();
  assert.equal(f.ledger().checkedUnknown, true);
  return f;
}
const outcome = record => record && { id: record.id, status: record.status, reason: record.reason };
const command = { command: 'compact', args: '' };
const ledgerWrites = f => f.mod.writes.filter(write => write.path === LEDGER).length;
// A compaction the test lets finish when it chooses.
const compaction = f => {
  const held = f.gate();
  return { held, downstream: async () => { await held.pass(); return { compacted: true }; } };
};

test('A1: an unreadable request lets an automatic compaction run unattributed, and records the cause', async (t) => {
  const f = await ready(t);
  f.writeRequest('{"id":');
  const run = f.invoke('classic.PreCompact', { trigger: 'auto' }, async () => ({ compacted: true }));
  assert.deepEqual(await run.answer, { compacted: true });
  await f.clock.drained();
  assert.equal(run.executions, 1);
  assert.deepEqual(outcome(f.ledger().compact), { id: null, status: 'running', reason: null });
  assert.deepEqual(f.faults(), ['request.parse/unreadable']);
  assert.equal(f.ledger().cacheRequest, null, 'every row but A5 clears the cache clock');
});

test('A2: an unreadable request blocks a manual-looking /compact with the reopen instruction, naming each cause', async (t) => {
  const causes = [
    ['bad JSON', f => f.writeRequest('{"id":'), 'request.parse/unreadable'],
    ['a failed field', f => f.request({ revision: -1 }), 'request.validate/unreadable'],
    ['a read that rejects', f => f.mod.fail(`fs.read ${REQUEST}`, 'EACCES: permission denied'), 'request.read/rejected'],
    ['a text over the file limit', f => f.writeRequest(JSON.stringify({ pad: 'x'.repeat(40_000) })), 'request.size/too_large'],
  ];
  for (const [name, unreadable, fault] of causes) {
    const f = await ready(t);
    unreadable(f);
    const run = f.invoke('command.run', command, async () => ({ compacted: true }));
    assert.deepEqual(await run.answer, { text: TEXT.REOPEN }, name);
    await f.clock.drained();
    assert.equal(run.executions, 0, `${name}: nothing compacts`);
    assert.deepEqual(outcome(f.ledger().compact), { id: null, status: 'failed', reason: TEXT.REOPEN }, name);
    assert.deepEqual(f.faults(), [fault], name);
    assert.equal(f.receipt(), undefined, `${name}: an unattributed refusal has no receipt`);
  }
  const classic = await ready(t);
  classic.writeRequest('{"id":');
  assert.deepEqual(await classic.event('classic.PreCompact', { trigger: 'manual' }), { block: TEXT.REOPEN });
});

test('A3: a placeholder, settled or other request passes unattributed and clears the unknown checked state', async (t) => {
  for (const request of [{}, { id: 'operation-1', status: 'settled' }, { status: 'future-state' }]) {
    const f = await checkedUnknown(t);
    f.writeRequest(request);
    const run = f.invoke('command.run', command, async () => ({ compacted: true }));
    assert.deepEqual(await run.answer, { compacted: true }, JSON.stringify(request));
    await f.clock.drained();
    assert.equal(f.ledger().checkedUnknown, false, JSON.stringify(request));
    assert.equal(f.ledger().compact.id, null);
  }
});

test('A4: a cancelled request lets an automatic compaction run and clears the unknown checked state', async (t) => {
  const f = await checkedUnknown(t);
  f.writeRequest({ id: 'operation-1', preparation: 'preparation-1', status: 'cancelled' });
  const run = f.invoke('classic.PreCompact', { trigger: 'auto' }, async () => ({ compacted: true }));
  assert.deepEqual(await run.answer, { compacted: true });
  await f.clock.drained();
  assert.equal(f.ledger().checkedUnknown, false);
  assert.equal(f.ledger().checkedPreparation, null, 'an automatic compaction checks no preparation');
  assert.deepEqual(outcome(f.ledger().compact), { id: null, status: 'running', reason: null });
});

test('A5 and A6: a cancelled request refuses one manual /compact, keeps the cache clock, and then lets the user compact', async (t) => {
  const f = await ready(t);
  const cacheRequest = f.ledger().cacheRequest;
  f.writeRequest({ id: 'operation-1', preparation: 'preparation-1', status: 'cancelled' });
  const refused = f.invoke('command.run', command, async () => ({ compacted: true }));
  assert.deepEqual(await refused.answer, { text: TEXT.CANCELLED });
  await f.clock.drained();
  assert.equal(refused.executions, 0);
  assert.deepEqual(outcome(f.ledger().compact), { id: 'operation-1', status: 'failed', reason: 'Reservation cancelled' });
  assert.equal(f.ledger().checkedPreparation, 'preparation-1');
  assert.deepEqual(f.ledger().cacheRequest, cacheRequest, 'A5 leaves the cache clock as it was');
  assert.equal(f.receipt().status, 'failed');
  const allowed = f.invoke('command.run', command, async () => ({ compacted: true }));
  assert.deepEqual(await allowed.answer, { compacted: true }, 'A6: the next /compact is the user\'s own');
  await f.clock.drained();
  assert.equal(f.ledger().compact.id, null);
  assert.equal(f.ledger().cacheRequest, null, 'A6 clears the cache clock');
});

test('A7: a prepared request never blocks an automatic compaction and is not checked by it', async (t) => {
  const f = await ready(t);
  f.request({ expiresAt: 0 });
  const run = f.invoke('classic.PreCompact', { trigger: 'auto' }, async () => ({ compacted: true }));
  assert.deepEqual(await run.answer, { compacted: true });
  await f.clock.drained();
  assert.deepEqual(outcome(f.ledger().compact), { id: null, status: 'running', reason: null });
  assert.equal(f.ledger().checkedPreparation, null);
});

test('A8: a prepared request under an unknown checked state blocks a manual /compact with the reopen instruction', async (t) => {
  const f = await checkedUnknown(t);
  f.request();
  const run = f.invoke('command.run', command, async () => ({ compacted: true }));
  assert.deepEqual(await run.answer, { text: TEXT.REOPEN });
  await f.clock.drained();
  assert.equal(run.executions, 0);
  assert.deepEqual(outcome(f.ledger().compact), { id: null, status: 'failed', reason: TEXT.REOPEN });
  assert.deepEqual(f.faults(), ['restore.read/rejected', 'request.admit/checked_unknown']);
  assert.equal(f.ledger().checkedPreparation, null);
  assert.equal(f.receipt(), undefined);
});

test('A9: a preparation already checked passes as the user\'s own /compact', async (t) => {
  const f = await ready(t);
  f.request({ expiresAt: 0 });
  assert.match((await f.compact()).text, /Reservation expired/);
  const run = f.invoke('command.run', command, async () => ({ compacted: true }));
  assert.deepEqual(await run.answer, { compacted: true });
  await f.clock.drained();
  assert.deepEqual(outcome(f.ledger().compact), { id: null, status: 'running', reason: null });
});

test('A10: a prepared request that needs a clock reading it cannot get is refused, unattributed and unchecked', async (t) => {
  const f = await ready(t);
  f.request();
  f.mod.fail('clock.now', 'clock unavailable');
  const run = f.invoke('command.run', command, async () => ({ compacted: true }));
  assert.deepEqual(await run.answer, { text: TEXT.VERIFY });
  await f.clock.drained();
  assert.equal(run.executions, 0);
  assert.deepEqual(outcome(f.ledger().compact), { id: null, status: 'failed', reason: TEXT.VERIFY });
  assert.deepEqual(f.faults(), ['request.clock/rejected']);
  assert.equal(f.ledger().checkedPreparation, null, 'the preparation was not checked');
  assert.equal(f.receipt(), undefined, 'no receipt: the server ends the operation conservatively');
});

test('A11: a request a previous generation of this launch and session prepared is refused as a query restart', async (t) => {
  const f = await ready(t);
  f.request({ generation: 'prior-generation' });
  assert.match((await f.compact()).text, /query restarted/i);
  assert.equal(f.ledger().cacheRequest, null, 'every row but A5 clears the cache clock');
  const record = f.ledger().compact;
  assert.deepEqual(outcome(record), { id: 'operation-1', status: 'failed', reason: TEXT.QUERY_RESTARTED });
  assert.equal(record.refusal, 'query_restarted');
  assert.equal(f.ledger().checkedPreparation, 'preparation-1');
  assert.equal(f.receipt().refusal, 'query_restarted');
});

test('A12: each guard that fails refuses with its reason, attributed, and checks the preparation', async (t) => {
  const guards = [
    ['session change', f => f.request({ sessionId: 'other-session' }), 'Claude session changed'],
    ['new activity', f => f.request({ revision: 0 }), 'New conversation activity'],
    ['expiry', f => f.request({ expiresAt: 0 }), 'Reservation expired'],
    ['cache margin', f => f.request({ cacheDeadline: f.clock.now() + 29_999 }), 'Cache window passed'],
  ];
  for (const [name, prepare, reason] of guards) {
    const f = await ready(t);
    prepare(f);
    const run = f.invoke('command.run', command, async () => ({ compacted: true }));
    assert.deepEqual(await run.answer, { text: reason }, name);
    await f.clock.drained();
    assert.equal(run.executions, 0, name);
    assert.deepEqual(outcome(f.ledger().compact), { id: 'operation-1', status: 'failed', reason }, name);
    assert.equal(f.ledger().checkedPreparation, 'preparation-1', name);
    assert.equal(f.receipt().reason, reason, name);
  }
});

test('A2 and A13: a request of exactly the file limit is read; a byte more is too large', async (t) => {
  for (const [extra, answer] of [[0, { compacted: true }], [1, { text: TEXT.REOPEN }]]) {
    const f = await ready(t);
    f.request({ pad: '' });
    f.request({ pad: 'x'.repeat(OBSERVER_FILE_MAX_BYTES - Buffer.byteLength(f.mod.files.get(REQUEST)) + extra) });
    assert.equal(Buffer.byteLength(f.mod.files.get(REQUEST)), OBSERVER_FILE_MAX_BYTES + extra);
    const run = f.invoke('command.run', command, async () => ({ compacted: true }));
    assert.deepEqual(await run.answer, answer, `${extra} over`);
    await f.clock.drained();
    assert.deepEqual(f.faults(), extra ? ['request.size/too_large'] : [], `${extra} over`);
  }
});

test('A12 and A13: each time guard holds at its limit and refuses one millisecond past it', async (t) => {
  const limits = [
    ['expiry', now => ({ expiresAt: now }), now => ({ expiresAt: now - 1 }), 'Reservation expired'],
    ['clock step', now => ({ preparedAt: now + 10_000 }), now => ({ preparedAt: now + 10_001 }), 'Reservation expired'],
    ['cache margin', now => ({ cacheDeadline: now + 30_001 }), now => ({ cacheDeadline: now + 30_000 }),
      'Cache window passed'],
  ];
  for (const [name, within, past, reason] of limits) {
    for (const [side, overrides, answer] of [['at the limit', within, { compacted: true }], ['past it', past, { text: reason }]]) {
      const f = await ready(t);
      f.request(overrides(f.clock.now()));
      const run = f.invoke('command.run', command, async () => ({ compacted: true }));
      assert.deepEqual(await run.answer, answer, `${name} ${side}`);
      await f.clock.drained();
      assert.equal(f.ledger().compact.status, side === 'past it' ? 'failed' : 'running', `${name} ${side}`);
    }
  }
});

test('A13 and B2: a request whose guards pass is admitted attributed; a refusal answers in each hook\'s form', async (t) => {
  const f = await ready(t);
  f.request();
  const run = f.invoke('classic.PreCompact', { trigger: 'manual' }, async () => ({ compacted: true }));
  assert.deepEqual(await run.answer, { compacted: true }, 'B3: the downstream result is the answer');
  await f.clock.drained();
  assert.equal(run.executions, 1);
  assert.deepEqual(outcome(f.ledger().compact), { id: 'operation-1', status: 'running', reason: null });
  assert.equal(f.ledger().compact.preparation, 'preparation-1');
  assert.equal(f.ledger().checkedPreparation, 'preparation-1');
  const blocked = await ready(t);
  blocked.request({ expiresAt: 0 });
  assert.deepEqual(await blocked.event('classic.PreCompact', { trigger: 'manual' }), { block: 'Reservation expired' });
});

test('B4: the command reads its baseline before the compaction starts, with the active command installed', async (t) => {
  const f = await ready(t);
  f.request();
  let readsBefore = null;
  const run = f.invoke('command.run', command, async () => {
    readsBefore = f.mod.startsOf('session.usage').length;
    return { compacted: true };
  });
  assert.deepEqual(await run.answer, { compacted: true });
  await f.clock.drained();
  assert.equal(readsBefore, 1, 'one baseline reading, before the compaction');
});

test('B1 and F2: a catch before the claim refuses; the original continuation then records only its own fault', async (t) => {
  const f = await ready(t);
  f.request();
  const read = f.mod.hold(`fs.read ${REQUEST}`);
  f.mod.fail(`fs.read ${REQUEST}`, 'EACCES: permission denied');
  const run = f.invoke('command.run', command, async () => ({ compacted: true }));
  await read.reached;
  run.expire();
  assert.deepEqual(await run.answer, { text: TEXT.VERIFY }, 'F2: nothing was decided, so the refusal is VERIFY');
  assert.deepEqual(run.caught.kind, 'expired');
  await f.clock.drained();
  const before = f.ledger().compact;
  read.release();
  await f.clock.drained();
  assert.equal(run.executions, 0, 'M9: no admission and no downstream call after the answer');
  assert.deepEqual(f.ledger().compact, before);
  assert.deepEqual(f.faults(), ['hook.command.run/caught', 'request.read/rejected']);
  assert.equal(f.ledger().faults[0].called, false);
});

test('B1a: an admission save that fails after the catch records nothing more and requests no save', async (t) => {
  const f = await ready(t);
  f.request();
  const write = f.mod.hold(`fs.write ${LEDGER}`);
  f.mod.fail(`fs.write ${LEDGER}`, 'ENOSPC: no space left on device');
  const run = f.invoke('command.run', command, async () => ({ compacted: true }));
  await write.reached;
  run.expire();
  assert.deepEqual(await run.answer, { text: TEXT.VERIFY });
  write.release();
  await f.clock.drained();
  const written = ledgerWrites(f);
  await f.clock.drained();
  assert.equal(ledgerWrites(f), written, 'no save after the failed one but the catch\'s own');
  assert.equal(run.executions, 0);
  assert.deepEqual(outcome(f.ledger().compact), { id: 'operation-1', status: 'failed', reason: TEXT.VERIFY },
    'C8: the catch settled the record the admission owned');
  assert.deepEqual(f.faults(), ['hook.command.run/caught', 'save.ledger/rejected']);
});

test('B1c: an admission save that lands after the catch leaves the catch\'s settlement', async (t) => {
  const f = await ready(t);
  f.request();
  const write = f.mod.hold(`fs.write ${LEDGER}`);
  const run = f.invoke('command.run', command, async () => ({ compacted: true }));
  await write.reached;
  run.expire();
  assert.deepEqual(await run.answer, { text: TEXT.VERIFY });
  write.release();
  await f.clock.drained();
  assert.equal(run.executions, 0);
  assert.deepEqual(outcome(f.ledger().compact), { id: 'operation-1', status: 'failed', reason: TEXT.VERIFY });
  assert.equal(f.receipt().reason, TEXT.VERIFY);
});

test('B5: an admission save that fails while the hook is open refuses a manual /compact and lets an automatic one run', async (t) => {
  const passing = await ready(t);
  passing.request();
  passing.mod.fail(`fs.write ${LEDGER}`, 'ENOSPC: no space left on device');
  const refused = passing.invoke('command.run', command, async () => ({ compacted: true }));
  assert.deepEqual(await refused.answer, { text: TEXT.VERIFY });
  await passing.clock.drained();
  assert.equal(refused.executions, 0);
  assert.deepEqual(outcome(passing.ledger().compact), { id: 'operation-1', status: 'failed', reason: TEXT.VERIFY },
    'C8 settles the admitted record, and a later save carries it');
  assert.deepEqual(passing.faults(), ['save.ledger/rejected']);

  const cancelled = await ready(t);
  cancelled.writeRequest({ id: 'operation-1', preparation: 'preparation-1', status: 'cancelled' });
  cancelled.mod.fail(`fs.write ${LEDGER}`, 'ENOSPC: no space left on device');
  assert.deepEqual(await cancelled.compact(), { text: TEXT.CANCELLED }, 'a decided refusal keeps its own text');

  const automatic = await ready(t);
  const written = ledgerWrites(automatic);
  automatic.mod.fail(`fs.write ${LEDGER}`, 'ENOSPC: no space left on device');
  const run = automatic.invoke('classic.PreCompact', { trigger: 'auto' }, async () => ({ compacted: true }));
  assert.deepEqual(await run.answer, { compacted: true }, 'F1: an automatic compaction is never refused');
  assert.equal(run.executions, 1);
  await automatic.clock.drained();
  assert.equal(ledgerWrites(automatic), written, 'F1 changed nothing, so the failed save requests no other (M10)');
});

test('B7 and C6: a compaction that throws is delivered as is and leaves its result unknown, whatever it throws', async (t) => {
  // A rejection's reason may be any value, a falsy one included.
  for (const failure of [new Error('compaction failed'), undefined, null, 0, '', false]) {
    const f = await ready(t);
    f.request();
    const run = f.invoke('command.run', command, async () => { throw failure; });
    await assert.rejects(run.answer, delivered => delivered === failure);
    await f.clock.drained();
    assert.deepEqual(outcome(f.ledger().compact), { id: 'operation-1', status: 'unknown', reason: TEXT.NOT_OBSERVED },
      String(failure));
    assert.equal(f.receipt().status, 'unknown', String(failure));
  }
});

test('B8, C7 and B12: a catch while the compaction runs settles unknown at once and delivers the compaction\'s own result', async (t) => {
  const f = await ready(t);
  f.request();
  const { held, downstream } = compaction(f);
  const run = f.invoke('command.run', command, downstream);
  await held.reached;
  run.expire();
  await f.clock.drained();
  assert.equal(run.delivered, false, 'the answer waits for the compaction');
  assert.deepEqual(outcome(f.ledger().compact), { id: 'operation-1', status: 'unknown', reason: TEXT.NOT_OBSERVED },
    'written before the compaction ends');
  assert.deepEqual(f.faults(), ['hook.command.run/caught']);
  assert.equal(f.ledger().faults[0].called, true);
  const requestReads = f.mod.startsOf(`fs.read ${REQUEST}`).length;
  const nested = f.invoke('classic.PreCompact', { trigger: 'manual' }, async () => ({ nested: true }));
  assert.deepEqual(await nested.answer, { nested: true }, 'the command is still active, so PreCompact is nested');
  assert.equal(f.mod.startsOf(`fs.read ${REQUEST}`).length, requestReads, 'a nested PreCompact admits nothing');
  held.release();
  assert.deepEqual(await run.answer, { compacted: true });
  assert.equal(run.executions, 1, 'M2: the compaction ran once');
  await f.clock.drained();
  const after = f.invoke('classic.PreCompact', { trigger: 'auto' }, async () => ({ compacted: true }));
  await after.answer;
  await f.clock.drained();
  assert.equal(f.mod.startsOf(`fs.read ${REQUEST}`).length, requestReads + 1,
    'B12: once the compaction settled, PreCompact is admitted again');
});

test('B12: a command after one whose compaction never settled installs its own active command', async (t) => {
  const f = await ready(t);
  const first = compaction(f);
  const stuck = f.invoke('command.run', command, first.downstream);
  await first.held.reached;
  stuck.expire();
  const second = compaction(f);
  const run = f.invoke('command.run', command, async () => {
    await f.event('classic.PreCompact', { trigger: 'manual' });
    return second.downstream();
  });
  await second.held.reached;
  first.held.release();
  assert.deepEqual(await stuck.answer, { compacted: true });
  await f.clock.drained();
  const reads = f.mod.startsOf(`fs.read ${REQUEST}`).length;
  assert.deepEqual(await f.event('classic.PreCompact', { trigger: 'manual' }, async () => ({ nested: true })), { nested: true },
    'the first command\'s late settle does not clear the second\'s');
  assert.equal(f.mod.startsOf(`fs.read ${REQUEST}`).length, reads);
  second.held.release();
  await run.answer;
  await f.clock.drained();
  assert.deepEqual(outcome(f.ledger().compact), { id: null, status: 'failed', reason: TEXT.NOT_COMPLETED },
    'C3: the second command saw a nested PreCompact and no PostCompact');
});

test('B9 and F1: an automatic compaction whose catch runs before admission supersedes the earlier record and runs', async (t) => {
  const f = await ready(t);
  f.request();
  await f.compact();
  assert.equal(f.ledger().compact.status, 'running', 'the command\'s record is being confirmed');
  const read = f.mod.hold(`fs.read ${REQUEST}`);
  const run = f.invoke('classic.PreCompact', { trigger: 'auto' }, async () => ({ compacted: true }));
  await read.reached;
  run.expire();
  assert.deepEqual(await run.answer, { compacted: true });
  assert.equal(run.executions, 1);
  await f.event('classic.PostCompact', { trigger: 'auto' });
  assert.deepEqual(outcome(f.ledger().compact), { id: null, status: 'completed', reason: null },
    'PostCompact completes the automatic record');
  assert.deepEqual({ status: f.receipt().status, reason: f.receipt().reason }, { status: 'unknown', reason: TEXT.SUPERSEDED },
    'the earlier record was superseded, not completed by this compaction');
  read.release();
  await f.clock.drained();
  assert.deepEqual(outcome(f.ledger().compact), { id: null, status: 'completed', reason: null }, 'B1: nothing more');
  assert.deepEqual(f.faults(), ['hook.classic.PreCompact/caught']);
});

test('B9: a manual PreCompact whose catch runs before admission is blocked', async (t) => {
  const f = await ready(t);
  f.request();
  const read = f.mod.hold(`fs.read ${REQUEST}`);
  const run = f.invoke('classic.PreCompact', { trigger: 'manual' }, async () => ({ compacted: true }));
  await read.reached;
  run.expire();
  assert.deepEqual(await run.answer, { block: TEXT.VERIFY });
  read.release();
  await f.clock.drained();
  assert.equal(run.executions, 0);
});

test('N1 and C3: a PreCompact inside the command admits nothing, and without PostCompact the command fails', async (t) => {
  const f = await ready(t);
  f.request();
  const run = f.invoke('command.run', command, async () => {
    assert.deepEqual(await f.event('classic.PreCompact', { trigger: 'manual' }, async () => ({ nested: true })), { nested: true });
    return { compacted: false };
  });
  assert.deepEqual(await run.answer, { compacted: false });
  await f.clock.drained();
  assert.equal(f.mod.startsOf(`fs.read ${REQUEST}`).length, 1, 'only the command read the request');
  assert.deepEqual(outcome(f.ledger().compact), { id: 'operation-1', status: 'failed', reason: TEXT.NOT_COMPLETED });
});

test('N2: a nested PreCompact\'s catch records its fault and delivers the compaction, changing nothing else', async (t) => {
  const f = await ready(t);
  f.request();
  const run = f.invoke('command.run', command, async () => {
    const nested = f.mod.run('classic.PreCompact', { trigger: 'manual' }, async () => ({ nested: true }));
    nested.expire();
    assert.deepEqual(await nested.answer, { nested: true });
    assert.equal(nested.executions, 1);
    return { compacted: true };
  });
  await run.answer;
  await f.clock.drained();
  assert.deepEqual(f.faults(), ['hook.classic.PreCompact/caught']);
});

test('C15 and M4: a new admission supersedes a record still being confirmed; its receipt alone carries it', async (t) => {
  const f = await ready(t);
  f.request();
  let reading;
  // The reading the command starts as it returns is held; the baseline before it is not.
  await f.compact(async () => { reading = f.holdUsage(); });
  await reading.reached;
  assert.equal(f.ledger().compact.status, 'running');
  await f.event('classic.PreCompact', { trigger: 'auto' }, async () => ({ compacted: true }));
  const receipt = f.receipt();
  assert.deepEqual({ status: receipt.status, reason: receipt.reason }, { status: 'unknown', reason: TEXT.SUPERSEDED });
  assert.deepEqual(outcome(f.ledger().compact), { id: null, status: 'running', reason: null },
    'the ledger carries the new automatic record');
  f.context(undefined);
  reading.release();
  await f.clock.drained();
  assert.equal(f.receipt().status, 'unknown', 'a late reading changes nothing');
});
