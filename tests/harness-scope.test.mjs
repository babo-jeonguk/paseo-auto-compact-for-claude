// The harness's run (tests/simulation/scope.mjs): a simulation or E2E runner is
// sequential, a scope is the releases one function call registered, an
// interrupt is an abort of the run's signal, and the run's end is one function
// that always writes its reports and exits.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { DeadlineExceeded, Stopped } from '../server/deadline.ts';
import { Interrupted, TimedOut, bounded, pause, runHarness, waitFor } from './simulation/scope.mjs';
import { drainer } from './support/drained.ts';
import { gate, held } from './support/gate.ts';
import { anInstanceOf, assertSame, sameAs } from './support/same.ts';
import { cleanupScope } from './support/scope.ts';
import { fakeTimers } from './support/timers.ts';
import { waitAll } from '../shared/wait-all.ts';

// A process stand-in: the test emits its signals, and its exits and stderr are
// recorded. An exit ends nothing here, so a test reads what the run did next.
function fakeProcess() {
  const host = new EventEmitter();
  Object.assign(host, { exitCode: undefined, exits: [], errors: [] });
  host.exit = code => { host.exits.push(code); };
  host.stderr = { write: (text, done) => { if (text) host.errors.push(text); done?.(); } };
  host.stdout = { write: (text, done) => { done?.(); } };
  return host;
}
// Starts a run on fakes; `published` holds each outcome the run handed to its
// reports, as the run's one synchronous write.
function start(work, options = {}) {
  const timers = fakeTimers();
  const host = fakeProcess();
  const published = [];
  const done = runHarness(work, { clock: timers, process: host, publish: outcome => { published.push(outcome); }, ...options });
  return { timers, host, published, done };
}

test('releases run in reverse registration order, a failed release does not stop the rest, and every failure is reported', async () => {
  const order = [];
  const workFailure = new Error('work failed'), releaseFailure = new Error('b failed');
  const { done, host, published } = start(async scope => {
    scope.add('a', () => { order.push('a'); });
    scope.add('b', () => { order.push('b'); throw releaseFailure; });
    assert.equal(await scope.use('c', async () => 'C', value => { order.push(value); }), 'C');
    throw workFailure;
  });
  const outcome = await done;
  assert.deepEqual(order, ['C', 'b', 'a']);
  assertSame(outcome, { result: 'failed', interrupted: null,
    failures: [{ phase: 'work', error: workFailure }, { phase: 'release', name: 'b', error: releaseFailure }] });
  assertSame(published, [outcome]);
  assert.equal(host.exitCode, 1);
  assert.deepEqual(host.exits, [1]);
});

test('a release is told whether a release before it failed', async () => {
  const seen = [];
  await start(async scope => {
    await scope.use('slot', async () => 'slot', (value, state) => { seen.push([value, state]); });
    scope.add('daemon', state => { seen.push(['daemon', state]); throw new Error('stop failed'); });
    scope.add('client', state => { seen.push(['client', state]); });
  }).done;
  assert.deepEqual(seen, [['client', { failed: false }], ['daemon', { failed: false }], ['slot', { failed: true }]]);
});

test('a run with no failure passes, publishes once and exits 0', async () => {
  const { done, host, published } = start(async scope => { scope.add('a', () => {}); });
  const outcome = await done;
  assertSame(outcome, { result: 'passed', interrupted: null, failures: [] });
  assert.equal(published.length, 1);
  assert.deepEqual(host.exits, [0]);
});

test('a failed acquisition registers nothing and reaches its caller', async () => {
  const failure = new Error('could not start');
  const { done } = start(async scope => {
    await assert.rejects(scope.use('x', async () => { throw failure; }, () => assert.fail('nothing to release')), sameAs(failure));
  });
  assert.equal((await done).result, 'passed');
});

test('a child scope releases before its caller goes on, and rethrows the work\'s failure with each release failure', async () => {
  const order = [];
  const workFailure = new Error('check failed'), releaseFailure = new Error('inner release failed');
  const { done } = start(async scope => {
    scope.add('outer', () => { order.push('outer'); });
    await assert.rejects(scope.within(async child => {
      child.add('inner', () => { order.push('inner'); throw releaseFailure; });
      throw workFailure;
    }), sameAs(anInstanceOf(AggregateError, { errors: [workFailure, releaseFailure] })));
    order.push('next');
    assert.equal(await scope.within(async () => 'value'), 'value');
  });
  assert.equal((await done).result, 'passed');
  assert.deepEqual(order, ['inner', 'next', 'outer']);
});

test('a release that does not end fails at its limit and the next release still runs', async (t) => {
  const drained = drainer();
  const stuck = held(cleanupScope(t));
  const order = [];
  const { done, timers } = start(async scope => {
    scope.add('first', () => { order.push('first'); });
    scope.add('stuck', () => stuck.promise, { ms: 1000 });
  });
  await drained();
  await timers.tick(999);
  await drained();
  assert.deepEqual(order, [], 'the release is still waited for one millisecond before its limit');
  await timers.tick(1);
  const outcome = await done;
  assert.deepEqual(order, ['first']);
  assertSame(outcome.failures, [{ phase: 'release', name: 'stuck', error: anInstanceOf(TimedOut, { what: 'release stuck', ms: 1000 }) }]);
});

test('the first signal aborts the run: a value still acquired is registered and released, and nothing new starts', async (t) => {
  const drained = drainer();
  const acquiring = gate(cleanupScope(t));
  const order = [];
  const { done, host } = start(async scope => {
    await scope.use('slow', async () => { await acquiring.pass(); return 'v'; }, value => { order.push(`released ${value}`); });
    order.push('after use');
    await scope.use('next', async () => { order.push('started next'); }, () => {});
  });
  await acquiring.reached;
  host.emit('SIGINT');
  acquiring.release();
  const outcome = await done;
  await drained();
  assert.deepEqual(order, ['after use', 'released v']);
  assertSame(outcome, { result: 'failed', interrupted: 'SIGINT',
    failures: [{ phase: 'work', error: anInstanceOf(Interrupted, { signal: 'SIGINT' }) }] });
  assert.deepEqual(host.exits, [1]);
});

test('an interrupt never cuts a release, and a second signal exits at once with 130', async (t) => {
  const drained = drainer();
  const releasing = gate(cleanupScope(t));
  const waiting = gate(cleanupScope(t));
  const { done, host } = start(async scope => {
    scope.add('slow release', () => releasing.pass());
    await bounded('step', () => waiting.pass(), { ms: 60_000, signal: scope.signal, clock: scope.run.clock, note: scope.run.note });
  });
  await waiting.reached;
  host.emit('SIGTERM');
  await releasing.reached;
  await drained();
  assert.deepEqual(host.exits, [], 'the release is still running after the interrupt');
  host.emit('SIGTERM');
  assert.deepEqual(host.exits, [130]);
  releasing.release();
  assert.equal((await done).interrupted, 'SIGTERM');
});

test('after an interrupt the post-release checks and retention are skipped, and the leak check still runs', async (t) => {
  const waiting = gate(cleanupScope(t));
  const ran = [];
  const { done, host } = start(async scope => {
    await bounded('step', () => waiting.pass(), { ms: 60_000, signal: scope.signal, clock: scope.run.clock, note: scope.run.note });
  }, { postRelease: () => { ran.push('post-release'); }, leakCheck: () => { ran.push('leak'); }, retention: () => { ran.push('retention'); } });
  await waiting.reached;
  host.emit('SIGINT');
  await done;
  assert.deepEqual(ran, ['leak']);
});

test('the end runs post-release checks, the leak check and retention in order, and retention only for a run with no failure', async () => {
  const ran = [];
  const hooks = { postRelease: () => { ran.push('post-release'); }, leakCheck: () => { ran.push('leak'); }, retention: () => { ran.push('retention'); } };
  await start(async scope => { scope.add('a', () => { ran.push('release'); }); }, hooks).done;
  assert.deepEqual(ran, ['release', 'post-release', 'leak', 'retention']);
  ran.length = 0;
  const leak = new Error('port still open');
  const outcome = await start(async () => {}, { ...hooks, leakCheck: () => { throw leak; } }).done;
  assert.deepEqual(ran, ['post-release']);
  assertSame(outcome.failures, [{ phase: 'leak', error: leak }]);
});

test('work left behind at a deadline is not followed: its own failure is noted, the abort it honours is not', async (t) => {
  const timers = fakeTimers();
  const notes = [];
  const options = { ms: 1000, clock: timers, note: failure => notes.push(failure) };
  const late = held(cleanupScope(t));
  const failing = bounded('read', () => late.promise, options);
  // Work that honours its signal rejects with the reason, or with an AbortError carrying it.
  const honouring = wrap => bounded('poll', signal => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(wrap(signal.reason)), { once: true });
  }), options);
  const settled = waitAll([failing, honouring(reason => reason),
    honouring(reason => Object.assign(new Error('aborted', { cause: reason }), { code: 'ABORT_ERR' }))]
    .map(wait => wait.then(() => assert.fail('each wait ends at its limit'), error => error)));
  await timers.tick(0);
  await timers.tick(999);
  await timers.tick(1);
  const errors = await settled;
  assertSame(errors, [anInstanceOf(TimedOut, { what: 'read', ms: 1000 }), anInstanceOf(TimedOut, { what: 'poll' }), anInstanceOf(TimedOut, { what: 'poll' })]);
  const failure = new Error('the read failed after its deadline');
  late.reject(failure);
  await timers.tick(0);
  assertSame(notes, [{ phase: 'late', name: 'read', error: failure }]);
});

test('work that fails in time reaches its caller alone, also when it fails with another wait\'s deadline', async () => {
  const timers = fakeTimers();
  // The plugin's own deadline and stop errors are what the wait underneath ends with, so they are the ones to tell apart.
  for (const inner of [new TimedOut('inner', 5), new DeadlineExceeded(), new Stopped()]) {
    await assert.rejects(bounded('outer', async () => { throw inner; }, { ms: 1000, clock: timers, note: () => assert.fail('nothing is left behind') }),
      sameAs(inner));
  }
  assert.equal(timers.pending, 0);
});

test('a wait that starts after the interrupt rejects with it and never starts its work', async () => {
  const timers = fakeTimers();
  const controller = new AbortController();
  const reason = new Interrupted('SIGINT');
  controller.abort(reason);
  await assert.rejects(bounded('step', () => assert.fail('not started'), { ms: 1000, signal: controller.signal, clock: timers, note: () => {} }),
    sameAs(reason));
  assert.equal(timers.pending, 0);
});

test('a failure with no caller is reported: in the reports before they are written, on stderr with a failing exit code after', async (t) => {
  const failure = new Error('socket error'), afterwards = new Error('failed after the reports');
  let note;
  const { done, host, published } = start(async scope => {
    note = scope.run.note;
    note({ phase: 'event', name: 'proxy', error: failure });
  });
  const outcome = await done;
  assertSame(outcome.failures, [{ phase: 'event', name: 'proxy', error: failure }]);
  note({ phase: 'late', name: 'read', error: afterwards });
  assertSame(published, [outcome]);
  assert.equal(outcome.failures.length, 1, 'the published outcome is not changed afterwards');
  assert.equal(host.errors.length, 1);
  assert.equal(host.exitCode, 1);
  t.diagnostic(host.errors[0]);
});

test('an end that outlasts its one outer limit still publishes a failed outcome and exits 1', async (t) => {
  const drained = drainer();
  const stuck = held(cleanupScope(t));
  const { timers, host, published } = start(async scope => {
    scope.add('stuck', () => stuck.promise, { ms: 60_000 });
  }, { teardownMs: 5000 });
  await drained();
  await timers.tick(4999);
  await drained();
  assert.deepEqual(published, []);
  await timers.tick(1);
  await drained();
  assertSame(published, [{ result: 'failed', interrupted: null,
    failures: [{ phase: 'teardown', error: anInstanceOf(TimedOut, { what: 'the run\'s end', ms: 5000 }) }] }]);
  assert.deepEqual(host.exits, [1]);
  assert.equal(timers.now(), 5000);
});

test('a release that failed before the end outlasted its limit is in the failed outcome', async (t) => {
  const drained = drainer();
  const stuck = held(cleanupScope(t));
  const refused = new Error('stop refused');
  const { timers, published } = start(async scope => {
    scope.add('stuck', () => stuck.promise, { ms: 60_000 });
    scope.add('daemon', async () => { throw refused; });
  }, { teardownMs: 5000 });
  await drained();
  await timers.tick(4999);
  await drained();
  assert.deepEqual(published, []);
  await timers.tick(1);
  await drained();
  assertSame(published, [{ result: 'failed', interrupted: null, failures: [
    { phase: 'release', name: 'daemon', error: refused },
    { phase: 'teardown', error: anInstanceOf(TimedOut, { what: 'the run\'s end', ms: 5000 }) }] }]);
  assert.equal(timers.now(), 5000);
});

test('a report write that throws, or is not synchronous, fails the exit code on stderr', async () => {
  const failure = new Error('disk full');
  for (const publish of [() => { throw failure; }, async () => {}]) {
    const { done, host } = start(async () => {}, { publish });
    await done;
    assert.equal(host.errors.length, 1);
    assert.deepEqual(host.exits, [1]);
  }
});

test('a signal after the reports are written exits at once with 130', async () => {
  const { done, host } = start(async () => {});
  await done;
  host.emit('SIGINT');
  assert.deepEqual(host.exits, [0, 130]);
});

// Every wait and the run itself read time from the clock they are given: one
// started without it fails at once and starts nothing.
test('a wait or a run started without a clock throws a TypeError and starts nothing', async () => {
  let started = false;
  const work = async () => { started = true; };
  await assert.rejects(bounded('step', work, { ms: 1000, note: () => {} }), TypeError);
  await assert.rejects(waitFor(work, 'row', 1000, { note: () => {} }), TypeError);
  await assert.rejects(pause(1000, {}), TypeError);
  const host = fakeProcess();
  await assert.rejects(runHarness(work, { process: host, publish: () => {} }), TypeError);
  assert.equal(started, false);
  assert.deepEqual(host.exits, []);
});

test('an interrupt during a release leaves that release, the later stop, the leak check and the reports running, and keeps the root', async (t) => {
  const drained = drainer();
  const releasing = gate(cleanupScope(t));
  const ran = [];
  const { done, host, published } = start(async scope => {
    scope.add('daemon stop', signalState => { ran.push(['daemon stop', signalState]); });
    scope.add('browser close', async () => { await releasing.pass(); ran.push('browser closed'); });
  }, { postRelease: () => { ran.push('post-release'); }, leakCheck: () => { ran.push('leak'); },
    retention: () => { ran.push('retention'); } });
  await releasing.reached;
  host.emit('SIGINT');
  await drained();
  assert.deepEqual(host.exits, [], 'the interrupt does not end the run while a release runs');
  releasing.release();
  const outcome = await done;
  assert.deepEqual(ran, ['browser closed', ['daemon stop', { failed: false }], 'leak']);
  assertSame(outcome, { result: 'failed', interrupted: 'SIGINT', failures: [] });
  assertSame(published, [outcome]);
  assert.deepEqual(host.exits, [1]);
});
