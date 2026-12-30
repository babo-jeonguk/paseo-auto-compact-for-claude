import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fakeTimers, modClock, reusedHandleTimers, undefinedHandleTimers } from '../support/timers.ts';
import { testClock } from '../support/test-clock.ts';

// A promise chain of many steps, which settles after all of them, as work a
// callback starts does. A later turn comes after every one; a microtask that
// stood in for that turn would come after the first few.
const chain = (steps) => Array.from({ length: steps }).reduce(step => step.then(() => {}), Promise.resolve());

test('fake timers run only when moved on, earliest first', async () => {
  const timers = fakeTimers();
  const ran = [];
  timers.setTimeout(() => ran.push('late'), 300);
  timers.setTimeout(() => ran.push('early'), 100);
  const cleared = timers.setTimeout(() => ran.push('cleared'), 100);
  timers.clearTimeout(cleared);
  assert.equal(timers.pending, 2);
  assert.deepEqual(timers.dueTimes, [100, 300]);
  await timers.tick(99);
  assert.deepEqual(ran, []);
  await timers.tick(201);
  assert.deepEqual(ran, ['early', 'late']);
  assert.equal(timers.pending, 0);
});

test('a timer armed while others run waits for the next tick', async () => {
  const timers = fakeTimers();
  const ran = [];
  timers.setTimeout(() => { ran.push('first'); timers.setTimeout(() => ran.push('second'), 0); }, 10);
  await timers.tick(10);
  assert.deepEqual(ran, ['first']);
  await timers.tick(0);
  assert.deepEqual(ran, ['first', 'second']);
});

test('a due callback runs after the code that armed it has finished', async () => {
  const timers = fakeTimers();
  const steps = [];
  const armed = (async () => {
    timers.setTimeout(() => steps.push('fired'), 0);
    await Promise.resolve();
    steps.push('armer finished');
  })();
  await timers.tick(0);
  await armed;
  assert.deepEqual(steps, ['armer finished', 'fired']);
});

test('a timer cleared after its tick started but before it ran does not run', async () => {
  const timers = fakeTimers();
  const ran = [];
  const first = timers.setTimeout(() => ran.push('first'), 10);
  timers.setTimeout(() => ran.push('second'), 10);
  const ticking = timers.tick(10);
  timers.clearTimeout(first);
  await ticking;
  assert.deepEqual(ran, ['second']);
});

// Real timers run the microtasks a callback queued before the next callback
// due at the same time, so work it started can still cancel that one.
test('microtasks a due callback queued run before the next due callback', async () => {
  const timers = fakeTimers();
  const ran = [];
  let second, clearing;
  timers.setTimeout(() => {
    ran.push('first');
    clearing = chain(20).then(() => timers.clearTimeout(second));
  }, 10);
  second = timers.setTimeout(() => ran.push('second'), 10);
  await timers.tick(10);
  await clearing;
  assert.deepEqual(ran, ['first']);
  assert.equal(timers.pending, 0);
});

test('the time moves with each tick, at once, so callbacks that run late all see where the tick ended', async () => {
  const timers = fakeTimers(5_000);
  const seen = [];
  timers.setTimeout(() => seen.push(timers.now()), 100);
  timers.setTimeout(() => seen.push(timers.now()), 300);
  assert.equal(timers.now(), 5_000);
  assert.deepEqual(timers.dueTimes, [5_100, 5_300]);
  const ticking = timers.tick(500);
  assert.equal(timers.now(), 5_500, 'the time has moved before any due callback runs');
  assert.equal(timers.pending, 2, 'and the due timers are still pending');
  await ticking;
  assert.deepEqual(seen, [5_500, 5_500]);
  assert.deepEqual(timers.dueTimes, []);
});

test('a jump runs each timer at its own due time, including those armed on the way', async () => {
  const timers = fakeTimers();
  const seen = [];
  const every = (ms) => timers.setTimeout(() => { seen.push(timers.now()); every(ms); }, ms);
  every(1_000);
  timers.setTimeout(() => seen.push(`once ${timers.now()}`), 2_500);
  await timers.jump(3_200);
  assert.deepEqual(seen, [1_000, 2_000, 'once 2500', 3_000]);
  assert.equal(timers.now(), 3_200);
  assert.deepEqual(timers.dueTimes, [4_000]);
});

test('a jump runs each callback on a later turn, so one can still clear the next', async () => {
  const timers = fakeTimers();
  const ran = [];
  let second, clearing;
  timers.setTimeout(() => {
    ran.push('first');
    clearing = chain(20).then(() => timers.clearTimeout(second));
  }, 10);
  second = timers.setTimeout(() => ran.push('second'), 20);
  const jumping = timers.jump(30);
  assert.deepEqual(ran, [], 'nothing runs within the turn that started the jump');
  await jumping;
  await clearing;
  assert.deepEqual(ran, ['first']);
});

test('a jump past no timer still ends on a later turn, at the time it moved to', async () => {
  const timers = fakeTimers();
  let ended = false;
  const jumping = timers.jump(50).then(() => { ended = true; });
  await chain(20);
  assert.equal(ended, false);
  await jumping;
  assert.equal(timers.now(), 50);
});

test('a wall clock stepped back moves what now() reads, not when a pending timer runs', async () => {
  const timers = fakeTimers();
  const ran = [];
  timers.setTimeout(() => ran.push(timers.now()), 1_000);
  await timers.tick(400);
  timers.stepClock(-300);
  assert.equal(timers.now(), 100);
  await timers.tick(599);
  assert.deepEqual(ran, [], 'the timer keeps the delay it was armed with');
  await timers.tick(1);
  assert.deepEqual(ran, [700], 'and runs then, reading the stepped clock');
  timers.setTimeout(() => ran.push(timers.now()), 50);
  await timers.jump(50);
  assert.deepEqual(ran, [700, 750], 'a jump moves both on together');
});

test('the handle fakes keep the forms a wait must clear by: no handle, and a reused number', () => {
  const none = undefinedHandleTimers();
  assert.equal(none.setTimeout(() => {}, 10), undefined);
  none.clearTimeout(undefined);
  assert.deepEqual(none.cleared, [undefined]);

  const reused = reusedHandleTimers();
  const ran = [];
  assert.equal(reused.setTimeout(() => ran.push('first'), 10), 1);
  assert.equal(reused.setTimeout(() => ran.push('second'), 10), 2);
  reused.fire(1);
  assert.equal(reused.now(), 10);
  assert.equal(reused.setTimeout(() => ran.push('third'), 10), 1, 'the lowest free number is reused');
  reused.clearTimeout(2);
  assert.equal(reused.pending, 1);
  reused.fire(1);
  assert.deepEqual(ran, ['first', 'third']);
  // Intervals take the same forms: no handle, and a number from the same pool.
  assert.equal(none.setInterval(() => {}, 10), undefined);
  none.clearInterval(undefined);
  assert.deepEqual(none.cleared, [undefined, undefined]);
  assert.equal(reused.setInterval(() => ran.push('interval'), 10), 1);
  reused.clearInterval(1);
  assert.equal(reused.pending, 0);
});

// An interval runs each time it comes due and is armed again for a whole
// interval after the time it ran, before its callback runs, as Node's does.
test('fake timers: an interval runs once per move that reaches it, and again an interval after it ran', async () => {
  const timers = fakeTimers();
  const ran = [];
  timers.setInterval(() => ran.push(timers.now()), 10);
  assert.deepEqual(timers.dueTimes, [10]);
  await timers.tick(9);
  assert.deepEqual(ran, []);
  await timers.tick(1);
  assert.deepEqual(ran, [10]);
  assert.deepEqual(timers.dueTimes, [20], 'armed again a whole interval after it ran');
  // A busy loop that finds it late runs it once, then counts from then.
  await timers.tick(25);
  assert.deepEqual(ran, [10, 35]);
  assert.deepEqual(timers.dueTimes, [45]);
});

test('fake timers: a jump runs an interval at each time it comes due on the way', async () => {
  const timers = fakeTimers();
  const ran = [];
  timers.setInterval(() => ran.push(timers.now()), 10);
  await timers.jump(35);
  assert.deepEqual(ran, [10, 20, 30]);
  assert.deepEqual(timers.dueTimes, [40]);
});

test('fake timers: a cleared interval stops, also from inside its own callback', async () => {
  const timers = fakeTimers();
  const ran = [];
  const outside = timers.setInterval(() => ran.push('outside'), 10);
  const inside = timers.setInterval(() => { ran.push('inside'); timers.clearInterval(inside); }, 10);
  await timers.tick(10);
  assert.deepEqual(ran, ['outside', 'inside']);
  timers.clearInterval(outside);
  await timers.jump(50);
  assert.deepEqual(ran, ['outside', 'inside']);
  assert.equal(timers.pending, 0);
});

test('fake timers: a timeout and an interval due together run in the order they were armed', async () => {
  const timers = fakeTimers();
  const ran = [];
  timers.setInterval(() => ran.push('interval'), 10);
  const timeout = timers.setTimeout(() => ran.push('timeout'), 10);
  await timers.tick(10);
  assert.deepEqual(ran, ['interval', 'timeout']);
  timers.setTimeout(() => ran.push('second timeout'), 10);
  timers.clearTimeout(timeout);
  await timers.tick(10);
  assert.deepEqual(ran, ['interval', 'timeout', 'interval', 'second timeout']);
});

test('fake timers: a due timer that another due timer clears does not run, whichever kind clears which', async () => {
  for (const move of ['tick', 'jump']) {
    // A timeout due first clears an interval due at the same time.
    const first = fakeTimers();
    const ranFirst = [];
    let interval;
    first.setTimeout(() => { ranFirst.push('timeout'); first.clearInterval(interval); }, 10);
    interval = first.setInterval(() => ranFirst.push('interval'), 10);
    await first[move](10);
    await first[move](10);
    assert.deepEqual(ranFirst, ['timeout'], `${move}: the cleared interval never runs`);
    assert.equal(first.pending, 0, move);
    // An interval due first clears a timeout due at the same time.
    const second = fakeTimers();
    const ranSecond = [];
    let timeout;
    const kept = second.setInterval(() => { ranSecond.push('interval'); second.clearTimeout(timeout); }, 10);
    timeout = second.setTimeout(() => ranSecond.push('timeout'), 10);
    await second[move](10);
    assert.deepEqual(ranSecond, ['interval'], `${move}: the cleared timeout never runs`);
    second.clearInterval(kept);
  }
});

// The Mod clock adapter, on the shared test clock, as observer tests drive it.
// Its methods are taken off the adapter, as the observer calls them on `$.clock`.
const modFixture = () => {
  const clock = testClock();
  const mod = modClock(clock);
  return { clock, mod, after: mod.after, every: mod.every };
};

test('Mod clock: after runs once at its delay, and its handle is synchronous and idempotent', async () => {
  const { clock, after } = modFixture();
  const ran = [];
  const handle = after(1000, () => ran.push(clock.timers.now()));
  assert.equal(typeof handle.then, 'undefined', 'the handle is not a promise');
  await clock.to(999);
  assert.deepEqual(ran, []);
  await clock.to(1000);
  assert.deepEqual(ran, [1000]);
  handle.cancel();
  handle.cancel();
  const cancelled = after(500, () => ran.push('cancelled'));
  cancelled.cancel();
  cancelled.cancel();
  await clock.to(2000);
  assert.deepEqual(ran, [1000], 'a cancelled after never runs');
  assert.equal(clock.timers.pending, 0);
});

test('Mod clock: every runs at a fixed interval from arming while its callbacks overlap', async () => {
  const { clock, every } = modFixture();
  const started = [];
  // Each callback stays pending for the whole test, as a slow reading does.
  const never = new Promise(() => {});
  await clock.to(250);
  const handle = every(500, () => { started.push(clock.timers.now()); return never; });
  await clock.to(749);
  assert.deepEqual(started, []);
  await clock.to(1750);
  assert.deepEqual(started, [750, 1250, 1750]);
  handle.cancel();
  handle.cancel();
  await clock.to(3000);
  assert.deepEqual(started, [750, 1250, 1750], 'a cancelled every runs no more');
  assert.equal(clock.timers.pending, 0);
});

test('Mod clock: a cancel from inside its own callback stops every', async () => {
  const { clock, every } = modFixture();
  const started = [];
  const handle = every(500, () => { started.push(clock.timers.now()); if (started.length === 2) handle.cancel(); });
  await clock.to(3000);
  assert.deepEqual(started, [500, 1000]);
  assert.equal(clock.timers.pending, 0);
});

test('Mod clock: a callback that throws or rejects stops nothing, and its error is kept', async () => {
  const { clock, mod, after, every } = modFixture();
  const started = [];
  const thrown = new Error('thrown'), rejected = new Error('rejected');
  const handle = every(500, () => {
    started.push(clock.timers.now());
    if (started.length === 1) throw thrown;
    if (started.length === 2) return Promise.reject(rejected);
  });
  after(700, () => { throw thrown; });
  await clock.to(1500);
  handle.cancel();
  assert.deepEqual(started, [500, 1000, 1500]);
  assert.deepEqual(mod.failures, [thrown, thrown, rejected]);
});

test('Mod clock: now is an awaited wall read that a wall step moves alone', async () => {
  const { clock, mod, after } = modFixture();
  const read = mod.now();
  assert.ok(read instanceof Promise, 'now() is awaited');
  assert.equal(await read, 1_000_000);
  const ran = [];
  after(1000, () => ran.push('due'));
  clock.stepWall(-5_000);
  assert.equal(await mod.now(), 995_000);
  await clock.to(999);
  assert.deepEqual(ran, [], 'a wall step back does not delay or advance a pending after');
  await clock.to(1000);
  assert.deepEqual(ran, ['due']);
  assert.equal(await mod.now(), 996_000);
});
