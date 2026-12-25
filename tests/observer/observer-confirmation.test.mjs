import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  CONFIRMATION_READ_INTERVAL_MS, CONFIRMATION_WINDOW_MS, HEARTBEAT_MS, LEDGER, TEXT, observerFixture,
} from '../support/observer.mjs';

// The settlement of the current record (design record §2.3 table C) and the
// confirmation window a returning /compact opens when Claude's classic hooks
// were skipped (table E, with D13 and D14). Each test is named by its rows.

async function ready(t) {
  const f = observerFixture(t);
  await f.start();
  await f.ordinary();
  f.request();
  return f;
}
const outcome = record => record && { id: record.id, status: record.status, reason: record.reason };
// Runs /compact with the classic hooks skipped, as an organization policy
// does, and returns the elapsed time it returned at.
async function confirming(f, inner) {
  await f.compact(inner);
  assert.equal(f.ledger().compact.status, 'running', 'C5: a returning command opens the window');
  return f.clock.timers.now();
}
const readingsSince = (f, at) => f.mod.startsOf('session.usage').filter(start => start >= at);
// The heartbeat, plus the poll and cutoff while a window is open.
const HEARTBEAT_ONLY = 1;

test('C1: PostCompact completes the record whose compaction ran', async (t) => {
  const f = await ready(t);
  await f.compact(async () => {
    await f.event('classic.PreCompact', { trigger: 'manual' });
    await f.event('classic.PostCompact', { trigger: 'manual' });
  });
  assert.deepEqual(outcome(f.ledger().compact), { id: 'operation-1', status: 'completed', reason: null });
});

test('C2: a baseline reading that fails or has an unexpected shape leaves the result unknown, even after a nested PreCompact', async (t) => {
  for (const [name, fail, fault] of [
    ['rejected', f => f.failUsage(), 'command.usage/rejected'],
    ['no context', f => f.mod.reading({}), 'command.usage/invalid'],
  ]) {
    const f = await ready(t);
    fail(f);
    await f.compact(async () => f.event('classic.PreCompact', { trigger: 'manual' }));
    assert.deepEqual(outcome(f.ledger().compact), {
      id: 'operation-1', status: 'unknown', reason: TEXT.NOT_OBSERVED,
    }, name);
    assert.deepEqual(f.faults(), [fault], name);
  }
});

test('C4: a context with no fill when /compact starts gives no evidence, so the result is unknown', async (t) => {
  const f = await ready(t);
  f.context(undefined);
  await f.compact();
  assert.deepEqual(outcome(f.ledger().compact), { id: 'operation-1', status: 'unknown', reason: TEXT.NOT_OBSERVED });
  assert.equal(f.clock.timers.pending, HEARTBEAT_ONLY, 'no window opens');
});

test('E1 and E2: the window reads as the command returns, then once per interval, not before', async (t) => {
  const f = await ready(t);
  const returned = await confirming(f);
  assert.deepEqual(readingsSince(f, returned), [returned, returned], 'the baseline and the first reading');
  await f.clock.to(returned + CONFIRMATION_READ_INTERVAL_MS - 1);
  assert.equal(readingsSince(f, returned).length, 2);
  await f.clock.to(returned + CONFIRMATION_READ_INTERVAL_MS);
  assert.deepEqual(readingsSince(f, returned + 1), [returned + CONFIRMATION_READ_INTERVAL_MS]);
});

test('E3: a reading still in flight is not joined by another at the next tick', async (t) => {
  const f = await ready(t);
  let reading;
  const returned = await confirming(f, async () => { reading = f.holdUsage(); });
  await reading.reached;
  await f.clock.to(returned + 3 * CONFIRMATION_READ_INTERVAL_MS);
  assert.deepEqual(readingsSince(f, returned + 1), [], 'no reading starts while one is in flight');
  reading.release();
  await f.clock.drained();
  await f.clock.to(returned + 4 * CONFIRMATION_READ_INTERVAL_MS);
  assert.deepEqual(readingsSince(f, returned + 1), [returned + 4 * CONFIRMATION_READ_INTERVAL_MS]);
});

test('E4, E6, E9 and C10: after a fill reading the cutoff fails the record at exactly the window, and starts no reading', async (t) => {
  const f = await ready(t);
  const returned = await confirming(f);
  await f.clock.to(returned + CONFIRMATION_WINDOW_MS - 1);
  assert.equal(f.ledger().compact.status, 'running', 'still open a millisecond before the cutoff');
  const before = readingsSince(f, returned).length;
  await f.clock.to(returned + CONFIRMATION_WINDOW_MS);
  assert.deepEqual(outcome(f.ledger().compact), { id: 'operation-1', status: 'failed', reason: TEXT.NOT_COMPLETED });
  assert.equal(readingsSince(f, returned).length, before, 'E4: no reading starts at the cutoff');
  assert.equal(f.clock.timers.pending, HEARTBEAT_ONLY, 'E9: the poll is cancelled');
});

test('E9: the cutoff saves its own result at the cutoff, between heartbeats, on elapsed time whatever the wall clock does', async (t) => {
  for (const [name, wallStep] of [['no wall step', 0], ['the wall clock stepped back', -60_000],
    ['the wall clock stepped forward', 60_000]]) {
    const f = await ready(t);
    // Off the heartbeat's phase, so no heartbeat save lands at the cutoff.
    await f.clock.to(f.clock.timers.now() + HEARTBEAT_MS / 5);
    await f.clock.drained();
    const returned = await confirming(f);
    const cutoff = returned + CONFIRMATION_WINDOW_MS;
    f.advance(wallStep);
    await f.clock.to(cutoff - 1);
    await f.clock.drained();
    assert.equal(f.ledger().compact.status, 'running', `${name}: still open a millisecond before the cutoff`);
    await f.clock.to(cutoff);
    await f.clock.drained();
    const settled = f.mod.writes.filter(write => write.path === LEDGER && JSON.parse(write.text).compact?.status === 'failed');
    assert.equal(settled[0]?.at, cutoff, `${name}: the cutoff's own save writes the result at the cutoff`);
    assert.deepEqual(outcome(f.ledger().compact), { id: 'operation-1', status: 'failed', reason: TEXT.NOT_COMPLETED }, name);
  }
});

test('C10: without one reading back, the cutoff leaves the result unknown', async (t) => {
  const f = await ready(t);
  let reading;
  const returned = await confirming(f, async () => { reading = f.holdUsage(); });
  await f.clock.to(returned + CONFIRMATION_WINDOW_MS);
  assert.deepEqual(outcome(f.ledger().compact), { id: 'operation-1', status: 'unknown', reason: TEXT.NOT_OBSERVED });
  f.context(undefined);
  reading.release();
  await f.clock.drained();
  assert.equal(f.ledger().compact.status, 'unknown', 'E7: a reading after the cutoff changes nothing');
});

test('E5 and C9: a reading with no fill completes the record and closes the window', async (t) => {
  const f = await ready(t);
  const returned = await confirming(f);
  f.context(undefined);
  await f.clock.to(returned + CONFIRMATION_READ_INTERVAL_MS);
  assert.deepEqual(outcome(f.ledger().compact), { id: 'operation-1', status: 'completed', reason: null });
  assert.equal(f.clock.timers.pending, HEARTBEAT_ONLY, 'both timers are cancelled');
  assert.equal(f.receipt().status, 'completed');
});

test('E5: a reset read just before the cutoff runs is inside the window', async (t) => {
  const f = await ready(t);
  const returned = await confirming(f);
  await f.clock.to(returned + CONFIRMATION_WINDOW_MS - CONFIRMATION_READ_INTERVAL_MS - 1);
  const reading = f.holdUsage();
  await f.clock.to(returned + CONFIRMATION_WINDOW_MS - CONFIRMATION_READ_INTERVAL_MS);
  await reading.reached;
  f.context(undefined);
  reading.release();
  await f.clock.drained();
  assert.equal(f.ledger().compact.status, 'completed');
  await f.clock.to(returned + CONFIRMATION_WINDOW_MS);
  assert.equal(f.ledger().compact.status, 'completed', 'E11: the cutoff no longer runs');
});

test('E8: a reading that fails or has no context records its fault, and the window goes on', async (t) => {
  for (const [name, fail, fault] of [
    ['rejected', f => f.failUsage(), 'confirm.usage/rejected'],
    ['no context', f => f.mod.reading({ context: null }), 'confirm.usage/invalid'],
  ]) {
    const f = await ready(t);
    const returned = await confirming(f, async () => fail(f));
    assert.deepEqual(f.faults(), [fault], `${name}: recorded and saved`);
    f.context(undefined);
    await f.clock.to(returned + CONFIRMATION_READ_INTERVAL_MS);
    assert.equal(f.ledger().compact.status, 'completed', name);
  }
});

test('E8 in any state: a reading that ends after the window closed and fails is recorded, and the result stays', async (t) => {
  const closers = [
    ['the cutoff', (f, returned) => f.clock.to(returned + CONFIRMATION_WINDOW_MS), 'unknown', TEXT.NOT_OBSERVED],
    ['PostCompact', f => f.event('classic.PostCompact', { trigger: 'manual' }), 'completed', null],
    ['a main model request', f => f.step('user-2'), 'unknown', TEXT.NOT_OBSERVED],
    ['a model switch', f => f.event('classic.PostModelSwitch', { to_model: 'another-model' }), 'unknown', null],
    ['the session end', f => f.event('session.end'), 'unknown', null],
  ];
  const failures = [
    ['rejected', (f, reading) => reading.fail('usage unavailable'), 'confirm.usage/rejected'],
    ['no context', (f, reading) => { f.mod.reading({ context: null }); reading.release(); }, 'confirm.usage/invalid'],
  ];
  for (const [closer, close, status, reason] of closers) for (const [failure, fail, fault] of failures) {
    const label = `${failure} after ${closer}`;
    const f = await ready(t);
    let reading;
    const returned = await confirming(f, async () => { reading = f.holdUsage(); });
    await reading.reached;
    await close(f, returned);
    const settled = { id: 'operation-1', status, reason };
    assert.deepEqual(outcome(f.ledger().compact), settled, `${label}: closed`);
    fail(f, reading);
    await f.clock.drained();
    assert.deepEqual(f.faults(), [fault], `${label}: recorded and saved`);
    assert.deepEqual(outcome(f.ledger().compact), settled, `${label}: the result stays`);
  }
});

test('C11: a main model request while confirming leaves the result unknown, saved before the step reads the clock', async (t) => {
  const f = await ready(t);
  await confirming(f);
  await f.event('turn.start', { text: 'steered input', turnId: 'user-2' });
  const child = f.mod.step('turn.step', { turnId: 'child-1', agentId: 'child' }, async () => ({ usage: {} }));
  await child;
  await f.clock.drained();
  assert.equal(f.ledger().compact.status, 'running', 'a child step does not end the window');
  const clock = f.holdNextClock();
  const step = f.mod.step('turn.step', { turnId: 'user-2' }, async () => ({ usage: {} }));
  await clock.reached;
  await f.clock.drained();
  assert.deepEqual(outcome(f.ledger().compact), { id: 'operation-1', status: 'unknown', reason: TEXT.NOT_OBSERVED });
  assert.equal(f.clock.timers.pending, HEARTBEAT_ONLY, 'E10: the window is closed');
  clock.release();
  await step;
});

test('C12: a submitted prompt ends a running record that is not being confirmed as unknown', async (t) => {
  const f = await ready(t);
  await f.event('classic.PreCompact', { trigger: 'manual' });
  await f.event('prompt.submit', { text: 'new work' });
  assert.deepEqual(outcome(f.ledger().compact), { id: 'operation-1', status: 'unknown', reason: null });
});

test('C12: a prompt submitted while confirming does not end the window', async (t) => {
  const f = await ready(t);
  await confirming(f);
  await f.event('prompt.submit', { text: 'steered input', origin: { kind: 'sdk' } });
  assert.equal(f.ledger().compact.status, 'running');
});

test('C13, C14 and E10: a model switch or the session end leaves a confirming record unknown and closes the window', async (t) => {
  for (const [name, end, pending] of [
    ['model switch', f => f.event('classic.PostModelSwitch', { to_model: 'another-model' }), HEARTBEAT_ONLY],
    ['session end', f => f.event('session.end'), 0],
  ]) {
    const f = await ready(t);
    await confirming(f);
    await end(f);
    assert.deepEqual(outcome(f.ledger().compact), { id: 'operation-1', status: 'unknown', reason: null }, name);
    assert.equal(f.clock.timers.pending, pending, `${name}: the window's timers are cancelled`);
  }
});

test('E10: PostCompact during the window completes the record and closes the window', async (t) => {
  const f = await ready(t);
  await confirming(f);
  await f.event('classic.PostCompact', { trigger: 'manual' });
  assert.equal(f.ledger().compact.status, 'completed');
  assert.equal(f.clock.timers.pending, HEARTBEAT_ONLY);
});

test('D14: a window that cannot be armed cancels what it armed and leaves the result unknown at once', async (t) => {
  for (const capability of ['clock.after', 'clock.every']) {
    const f = await ready(t);
    f.mod.fail(capability, 'cannot arm');
    await f.compact();
    assert.deepEqual(outcome(f.ledger().compact), { id: 'operation-1', status: 'unknown', reason: TEXT.NOT_OBSERVED },
      capability);
    assert.deepEqual(f.faults(), ['confirm.arm/threw'], capability);
    assert.equal(f.clock.timers.pending, HEARTBEAT_ONLY, `${capability}: nothing stays armed`);
  }
});

test('D13: a heartbeat that cannot be armed is recorded and saved at once', async (t) => {
  const f = observerFixture(t);
  f.mod.fail('clock.every', 'cannot arm');
  await f.start();
  assert.deepEqual(f.faults(), ['heartbeat.arm/threw'], 'written although no later save comes');
  assert.equal(f.clock.timers.pending, 0);
  assert.equal(JSON.parse(f.mod.files.get(LEDGER)).faults.length, 1);
});
