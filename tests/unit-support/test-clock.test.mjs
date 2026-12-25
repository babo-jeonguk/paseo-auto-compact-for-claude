import assert from 'node:assert/strict';
import { test } from 'node:test';
import { recorder, testClock } from '../support/test-clock.ts';

// A work that settles when the clock's timers reach `ms`, as a bounded wait does.
const settlesAfter = (clock, ms) => new Promise(resolve => clock.timers.setTimeout(resolve, ms));

test('the wall clock reads the start plus the elapsed time, and a wall step moves it alone', async () => {
  const clock = testClock(5_000);
  assert.equal(clock.now(), 5_000);
  await clock.to(300);
  assert.deepEqual([clock.now(), clock.timers.now()], [5_300, 300]);
  clock.stepWall(-1_000);
  assert.deepEqual([clock.now(), clock.timers.now()], [4_300, 300], 'a clock stepping back leaves the elapsed time');
  assert.equal(clock.elapsedAt(4_300), 300, 'a wall time maps to the elapsed time at which the clock reads it');
  const ran = [];
  clock.timers.setTimeout(() => ran.push(clock.timers.now()), 100);
  clock.stepWall(10_000);
  await clock.to(399);
  assert.deepEqual(ran, [], 'a wall step forward brings no timer due');
  await clock.to(400);
  assert.deepEqual(ran, [400]);
});

test('moving to a time runs each timer due on the way at its own time, and never moves back', async () => {
  const clock = testClock();
  const ran = [];
  clock.timers.setTimeout(() => {
    ran.push(clock.timers.now());
    clock.timers.setTimeout(() => ran.push(clock.timers.now()), 50);
  }, 100);
  await clock.to(200);
  assert.deepEqual(ran, [100, 150], 'a timer a callback armed runs too when due before the move ends');
  await assert.rejects(clock.to(199), assert.AssertionError);
});

test('a watched work keeps the time it settled at, and wakes the waits on the clock', async () => {
  const clock = testClock();
  const work = clock.watch(settlesAfter(clock, 30));
  const woken = clock.until(() => work.settled);
  assert.deepEqual([work.settled, work.at], [false, null]);
  await clock.to(30);
  await woken;
  assert.equal(work.at, 30);
});

test('a time limit passes on a work settling at it, and fails on one a millisecond early or late', async () => {
  const exact = testClock();
  await exact.endsAt(exact.watch(settlesAfter(exact, 100)), 100, 'settles at the limit');
  for (const at of [99, 101]) {
    const clock = testClock();
    await assert.rejects(clock.endsAt(clock.watch(settlesAfter(clock, at)), 100, `settles at ${at}`), assert.AssertionError,
      `a work settling at ${at} fails a 100 ms limit`);
  }
});

test('a time limit checks what else must hold a millisecond before it', async () => {
  const clock = testClock();
  const seen = [];
  await clock.endsAt(clock.watch(settlesAfter(clock, 20)), 20, 'settles', () => seen.push(clock.timers.now()));
  assert.deepEqual(seen, [19]);
});

test('finishing a work passes once it settled within the time given, and fails on one still pending', async () => {
  const clock = testClock();
  assert.equal(await clock.finish(settlesAfter(clock, 40).then(() => 'done'), 50), 'done');
  await assert.rejects(clock.finish(settlesAfter(clock, 60), 50), assert.AssertionError);
});

test('the recorder keeps when each call started and ended, and wakes the waits at both', async () => {
  const clock = testClock();
  const calls = [];
  const record = recorder(clock, calls);
  const failure = new Error('refused');
  const read = record('read', () => settlesAfter(clock, 10).then(() => 'value'));
  const refused = record('refused', () => settlesAfter(clock, 5).then(() => { throw failure; }));
  // Each wait is registered before its event, so only the recorder's own
  // signal can end it.
  const started = clock.watch(clock.until(() => calls.length === 1));
  const reading = read();
  await clock.drained();
  assert.equal(started.settled, true, 'woken as the call starts');
  assert.deepEqual(calls, [{ name: 'read', startedAt: 0, endedAt: null }]);
  const ended = clock.watch(clock.until(() => calls[0].endedAt !== null));
  await clock.to(9);
  assert.equal(ended.settled, false);
  await clock.to(10);
  assert.equal(ended.at, 10, 'woken as the call ends');
  assert.equal(await reading, 'value');
  const rejectedEnd = clock.watch(clock.until(() => calls[1]?.endedAt != null));
  const refusing = assert.rejects(refused(), error => error === failure);
  await clock.to(15);
  assert.equal(rejectedEnd.at, 15, 'woken as a rejected call ends');
  await refusing;
  const handed = clock.watch(clock.until(() => calls.length === 3));
  record.event('handover a');
  await clock.drained();
  assert.equal(handed.settled, true, 'woken by an event');
  assert.deepEqual(calls, [{ name: 'read', startedAt: 0, endedAt: 10 }, { name: 'refused', startedAt: 10, endedAt: 15 },
    { name: 'handover a', startedAt: 15, endedAt: 15 }]);
});

test("the recorder's queries read the calls of one name: their starts, the nth start once it happens, the next start as a work", async () => {
  const clock = testClock();
  const record = recorder(clock, []);
  const send = record('send', async () => {});
  await send();
  assert.deepEqual(record.startsOf('send'), [0]);
  assert.deepEqual(record.startsOf('read'), []);
  const second = record.started('send', 1);
  const next = record.nextStart('send');
  await clock.to(20);
  assert.equal(next.settled, false, 'the next start is pending until a call starts');
  await send();
  assert.equal(await second, 20);
  await clock.drained();
  assert.equal(next.at, 20);
  assert.deepEqual(record.startsOf('send'), [0, 20]);
});
