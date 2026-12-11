// The harness's polling wait (waitFor in tests/simulation/fixture.mjs): it
// retries only the failures its caller names, bounds each attempt, and hands
// an attempt still running at the deadline to the run (C3, C4).
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { WaitTimedOut, waitFor } from './simulation/fixture.mjs';
import { createRun, ScopeClosed } from './simulation/scope.mjs';
import { held } from './support/gate.ts';
import { anInstanceOf, sameAs } from './support/same.ts';
import { cleanupScope } from './support/scope.ts';
import { fakeTimers } from './support/timers.ts';

const coded = (code) => Object.assign(new Error(code), { code });
const setup = () => {
  const timers = fakeTimers();
  const host = new EventEmitter();
  host.exit = () => {};
  const run = createRun({ timers, process: host });
  return { timers, host, run };
};

test('an error the caller did not name rejects at once', async () => {
  const { run, timers } = setup();
  const failure = new Error('rpc refused');
  let attempts = 0;
  await assert.rejects(waitFor(async () => { attempts += 1; throw failure; }, 'row', 45_000, { scope: run, timers }), sameAs(failure));
  assert.equal(attempts, 1);
  assert.deepEqual(run.failures, [], 'the caller received the failure, so the run does not record it again');
  run.removeSignalHandlers();
});

test('a named failure is retried, and the last one is the timeout cause', async () => {
  const { run, timers } = setup();
  const refused = coded('ECONNREFUSED');
  const waiting = waitFor(async () => { throw refused; }, 'daemon port', 1000,
    { scope: run, timers, retry: error => error.code === 'ECONNREFUSED' });
  const rejected = assert.rejects(waiting, sameAs(anInstanceOf(WaitTimedOut, { label: 'daemon port', timeout: 1000, cause: refused })));
  await timers.jump(1000);
  await rejected;
  run.removeSignalHandlers();
});

test('a falsy result polls again after the delay, and a truthy one is returned', async () => {
  const { run, timers } = setup();
  let attempts = 0;
  const waiting = waitFor(async () => (++attempts >= 3 ? 'ready' : null), 'ready', 45_000, { scope: run, timers });
  await timers.jump(300);
  assert.equal(await waiting, 'ready');
  assert.equal(attempts, 3);
  run.removeSignalHandlers();
});

test('the deadline rejects on time, aborts the attempt, and the attempt\'s late failure reaches the run', async (t) => {
  const { run, timers } = setup();
  const attempt = held(cleanupScope(t));
  let attemptSignal;
  const waiting = waitFor(({ signal }) => { attemptSignal = signal; return attempt.promise; }, 'ledger', 1000, { scope: run, timers });
  const rejected = assert.rejects(waiting, sameAs(anInstanceOf(WaitTimedOut, { label: 'ledger' })));
  await timers.jump(1000);
  await rejected;
  assert(attemptSignal.aborted);
  const late = new Error('read failed after the deadline');
  attempt.reject(late);
  await timers.tick(0);
  assert(run.failures.some(failure => failure.error === late));
  run.removeSignalHandlers();
});

// An attempt that honours its signal rejects with the abort's reason (fetch) or
// with an AbortError carrying it as its cause (Node's own APIs).
const honouring = (wrap) => ({ signal }) => new Promise((resolve, reject) => {
  signal.addEventListener('abort', () => reject(wrap(signal.reason)), { once: true });
});
const asReason = reason => reason;
const asAbortError = reason => Object.assign(new Error('The operation was aborted', { cause: reason }), { name: 'AbortError', code: 'ABORT_ERR' });

for (const [form, wrap] of [['its reason', asReason], ['an AbortError', asAbortError]]) {
  test(`an attempt that stops on the deadline's abort with ${form} is not a second failure (C3, C4)`, async () => {
    const { run, timers } = setup();
    const waiting = waitFor(honouring(wrap), 'ledger', 1000, { scope: run, timers });
    const rejected = assert.rejects(waiting, sameAs(anInstanceOf(WaitTimedOut, { label: 'ledger' })));
    await timers.jump(1000);
    await rejected;
    await timers.tick(0);
    assert.deepEqual(run.failures, []);
    run.removeSignalHandlers();
  });

  test(`a wait left behind that stops on its scope's end with ${form} is not a failure (C3)`, async () => {
    const { run, timers } = setup();
    await run.child('scenario', async child => {
      child.own('events', waitFor(honouring(wrap), 'events', 60_000, { scope: child, timers }), { ms: 60_000 });
    });
    await timers.tick(0);
    assert.deepEqual(run.failures, []);
    await run.end();
    run.removeSignalHandlers();
  });
}

test('an interrupt ends the wait at once', async () => {
  const { run, host, timers } = setup();
  const waiting = waitFor(async () => null, 'row', 45_000, { scope: run, timers });
  await timers.tick(0);
  host.emit('SIGINT');
  await assert.rejects(waiting, sameAs(anInstanceOf(ScopeClosed)));
  run.removeSignalHandlers();
});
