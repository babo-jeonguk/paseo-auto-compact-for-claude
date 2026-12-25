// The harness's polling wait (waitFor in tests/simulation/scope.mjs): it retries
// only the failures its caller names, and bounds each attempt by what is left
// of its deadline.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Interrupted, WaitTimedOut, waitFor } from '../simulation/scope.mjs';
import { drainer } from '../support/drained.ts';
import { held } from '../support/gate.ts';
import { anInstanceOf, assertSame, sameAs } from '../support/same.ts';
import { cleanupScope } from '../support/scope.ts';
import { fakeTimers } from '../support/timers.ts';
import { trackedWorks } from '../support/tracked.ts';

const coded = (code) => Object.assign(new Error(code), { code });
const setup = () => {
  const timers = fakeTimers();
  const notes = [];
  // A stand-in owner: the tracked works a run keeps, telling `notes` what failed with no caller.
  const owner = trackedWorks({ note: failure => notes.push(failure), clock: timers });
  return { timers, notes, owner, options: { clock: timers, owner } };
};

test('an error the caller did not name rejects at once', async () => {
  const { timers, notes, options } = setup();
  const failure = new Error('rpc refused');
  let attempts = 0;
  await assert.rejects(waitFor(async () => { attempts += 1; throw failure; }, 'row', 45_000, options), sameAs(failure));
  assert.equal(attempts, 1);
  assert.deepEqual(notes, []);
  assert.equal(timers.pending, 0);
});

test('a named failure is retried, and the last one is the timeout\'s cause', async () => {
  const { timers, options } = setup();
  const refused = coded('ECONNREFUSED');
  const waiting = waitFor(async () => { throw refused; }, 'daemon port', 1000,
    { ...options, retry: error => error.code === 'ECONNREFUSED' });
  const rejected = assert.rejects(waiting, sameAs(anInstanceOf(WaitTimedOut, { label: 'daemon port', timeout: 1000, cause: refused })));
  await timers.jump(1000);
  await rejected;
});

test('a falsy result polls again after the pause, and a truthy one is returned', async () => {
  const { timers, options } = setup();
  const seen = [];
  const waiting = waitFor(async () => { seen.push(timers.now()); return seen.length >= 3 ? 'ready' : null; }, 'ready', 45_000, options);
  await timers.jump(300);
  assert.equal(await waiting, 'ready');
  assert.deepEqual(seen, [0, 150, 300]);
});

test('the deadline rejects on time and aborts the attempt, whose later failure is noted', async (t) => {
  const drained = drainer();
  const { timers, notes, owner, options } = setup();
  const attempt = held(cleanupScope(t));
  let attemptSignal, outcome;
  const waiting = waitFor(({ signal }) => { attemptSignal = signal; return attempt.promise; }, 'ledger', 1000, options)
    .then(() => assert.fail('the wait ends at its deadline'), error => { outcome = { error, at: timers.now() }; });
  await drained();
  const [{ id: attemptId }] = owner.open();
  await timers.tick(999);
  await drained();
  assert.equal(outcome, undefined);
  assert.equal(attemptSignal.aborted, false);
  await timers.tick(1);
  await waiting;
  assertSame(outcome, { error: anInstanceOf(WaitTimedOut, { label: 'ledger', timeout: 1000, cause: undefined }), at: 1000 });
  assert.equal(attemptSignal.reason, outcome.error);
  const late = new Error('read failed after the deadline');
  attempt.reject(late);
  await timers.tick(0);
  assertSame(notes, [{ phase: 'tracked', id: attemptId, name: 'ledger', error: late }]);
});

test('an attempt that fails with another wait\'s timeout is not this wait\'s deadline', async () => {
  const { options } = setup();
  const inner = new WaitTimedOut('inner', 5);
  await assert.rejects(waitFor(async () => { throw inner; }, 'outer', 1000, options), sameAs(inner));
});

test('an interrupt ends the wait with the interrupt, during an attempt or a pause', async (t) => {
  const { timers, notes, options } = setup();
  const reason = new Interrupted('SIGINT');
  const duringAttempt = new AbortController();
  const attempt = held(cleanupScope(t));
  const first = assert.rejects(waitFor(() => attempt.promise, 'row', 45_000, { ...options, signal: duringAttempt.signal }), sameAs(reason));
  duringAttempt.abort(reason);
  await first;
  const duringPause = new AbortController();
  let attempts = 0;
  const second = assert.rejects(waitFor(async () => { attempts += 1; return null; }, 'row', 45_000, { ...options, signal: duringPause.signal }), sameAs(reason));
  await timers.tick(0);
  await timers.tick(100);
  duringPause.abort(reason);
  await second;
  assert.equal(attempts, 1);
  assert.equal(timers.pending, 0);
  assert.deepEqual(notes, []);
});

test('W0: a wait whose signal has already aborted rejects with its reason, whatever is left of its budget, and starts nothing', async () => {
  const { timers, options } = setup();
  const reason = new Interrupted('SIGINT');
  const controller = new AbortController();
  controller.abort(reason);
  let attempts = 0;
  for (const budget of [0, 1000]) {
    await assert.rejects(waitFor(async () => { attempts += 1; return true; }, 'row', budget, { ...options, signal: controller.signal }),
      sameAs(reason));
  }
  assert.equal(attempts, 0);
  assert.equal(timers.pending, 0);
});
