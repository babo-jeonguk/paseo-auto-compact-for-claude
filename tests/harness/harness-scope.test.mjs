// The harness's run (tests/simulation/scope.mjs): a simulation or E2E runner is
// sequential, a scope is the releases one function call registered, an
// interrupt is an abort of the run's signal, and the run's end is one function
// that always writes its reports and exits.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { HostTimeout, LocalTimeout, Stopped, WindowEnded } from '../../server/runtime/deadline.ts';
import { Interrupted, Leaked, MissingDependency, RunEnded, RunEndedHolding, TimedOut, bounded, pause, reported, runHarness, waitFor } from '../simulation/scope.mjs';
import { EndedHolding } from '../support/gate.ts';
import { TrackedAfterRelease, Unsettled, trackedWorks } from '../support/tracked.ts';
import { existsSync } from 'node:fs';
import { removeFolder } from '../support/scope.ts';
import { drainer } from '../support/drained.ts';
import { gate, held } from '../support/gate.ts';
import { anInstanceOf, assertSame, sameAs } from '../support/same.ts';
import { cleanupScope } from '../support/scope.ts';
import { fakeTimers } from '../support/timers.ts';
import { waitAll } from '../../shared/wait-all.ts';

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
// The part of a published outcome these tests compare whole: its evidence and
// retained root have tests of their own.
const summary = ({ result, interrupted, failures }) => ({ result, interrupted, failures });
// A child the leak check reads: alive until `exit()`; a check that runs while
// it is alive reports it as leaked, so it witnesses when the check ran.
function leakWitness(run, pid = 4242) {
  const child = { exitCode: null, signalCode: null };
  run.leaks.push({ child: { child, pid } });
  return { exit() { child.exitCode = 0; } };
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
  assertSame(summary(outcome), { result: 'failed', interrupted: null,
    failures: [{ phase: 'work', error: workFailure }, { phase: 'release', name: 'b', error: releaseFailure }] });
  assertSame(published, [outcome]);
  assert.equal(host.exitCode, 1);
  assert.deepEqual(host.exits, [1]);
});

test('a run with no failure passes, publishes once and exits 0', async () => {
  const { done, host, published } = start(async scope => { scope.add('a', () => {}); });
  const outcome = await done;
  assertSame(summary(outcome), { result: 'passed', interrupted: null, failures: [] });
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
  await drained();
  assert.deepEqual(order, ['first']);
  // The release given up on is still the run's work: the drain waits for it.
  stuck.resolve();
  const outcome = await done;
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
  assertSame(summary(outcome), { result: 'failed', interrupted: 'SIGINT',
    failures: [{ phase: 'work', error: anInstanceOf(Interrupted, { signal: 'SIGINT' }) }] });
  assert.deepEqual(host.exits, [1]);
});

test('an interrupt never cuts a release, and a second signal exits at once with 130', async (t) => {
  const drained = drainer();
  const releasing = gate(cleanupScope(t));
  const waiting = gate(cleanupScope(t));
  const { done, host } = start(async scope => {
    scope.add('slow release', () => releasing.pass());
    await bounded('step', () => waiting.pass(), { ms: 60_000, signal: scope.signal, clock: scope.run.clock, owner: scope.run });
  });
  await waiting.reached;
  host.emit('SIGTERM');
  // The step the interrupt gave up on ends, as it would on its own.
  waiting.release();
  await releasing.reached;
  await drained();
  assert.deepEqual(host.exits, [], 'the release is still running after the interrupt');
  host.emit('SIGTERM');
  assert.deepEqual(host.exits, [130]);
  releasing.release();
  assert.equal((await done).interrupted, 'SIGTERM');
});

test('after an interrupt the leak check still runs and the temporary root stays', async (t) => {
  const scope = cleanupScope(t);
  const waiting = gate(scope);
  let root;
  const { done, host } = start(async s => {
    root = await s.run.tempRoot('compact-run-test-');
    scope.defer(() => removeFolder(root));
    leakWitness(s.run);
    await bounded('step', () => waiting.pass(), { ms: 60_000, signal: s.signal, clock: s.run.clock, owner: s.run });
  });
  await waiting.reached;
  host.emit('SIGINT');
  waiting.release();
  const outcome = await done;
  assertSame(outcome.failures, [{ phase: 'work', error: anInstanceOf(Interrupted, { signal: 'SIGINT' }) },
    { phase: 'leak', error: anInstanceOf(Leaked, { kind: 'child', id: 4242 }) }]);
  assert.equal(existsSync(root), true);
});

test('the end probes every leak target after the releases, and removes the root only for a run with no failure', async (t) => {
  const scope = cleanupScope(t);
  let passedRoot;
  const passed = await start(async s => {
    passedRoot = await s.run.tempRoot('compact-run-test-');
    scope.defer(() => removeFolder(passedRoot));
    const witness = leakWitness(s.run);
    s.add('stop', () => { witness.exit(); });
  }).done;
  assertSame(summary(passed), { result: 'passed', interrupted: null, failures: [] });
  assert.equal(existsSync(passedRoot), false);
  let leakedRoot;
  const leaked = await start(async s => {
    leakedRoot = await s.run.tempRoot('compact-run-test-');
    scope.defer(() => removeFolder(leakedRoot));
    leakWitness(s.run);
  }).done;
  assertSame(leaked.failures, [{ phase: 'leak', error: anInstanceOf(Leaked, { kind: 'child', id: 4242 }) }]);
  assert.equal(existsSync(leakedRoot), true);
});

test('B12: a removal of the root that does not end is named by the watchdog, and the run still publishes once and exits 1', async (t) => {
  const drained = drainer();
  const cleanup = cleanupScope(t);
  const removing = held(cleanup);
  const rooted = held(cleanup);
  const removed = [];
  let root;
  const { done, timers, host, published } = start(async s => {
    root = await s.run.tempRoot('compact-run-test-');
    cleanup.defer(() => removeFolder(root));
    rooted.resolve();
  }, { teardownMs: 1000, remove: path => { removed.push(path); return removing.promise; } });
  await rooted.promise;
  await drained();
  assert.deepEqual(removed, [root]);
  await timers.tick(1000);
  assert.equal(published.length, 1);
  const [outcome] = published;
  assertSame(outcome.failures.map(({ phase, error }) => ({ phase, error })), [
    { phase: 'teardown', error: anInstanceOf(TimedOut, { what: "the run's end" }) },
    { phase: 'unsettled', error: anInstanceOf(Unsettled) }]);
  assertSame(outcome.failures[1].error.works.map(({ name }) => name), [`removal of ${root}`]);
  assert.equal(outcome.root, root, 'a root whose removal did not finish is still named');
  assert.deepEqual(host.exits, [1]);
  removing.resolve();
  await done;
});

test('B13: a signal after the run committed to removing its root is late: the removal goes on, the run is not interrupted, and stderr says so', async (t) => {
  const drained = drainer();
  const cleanup = cleanupScope(t);
  const removing = held(cleanup);
  const rooted = held(cleanup);
  let root;
  const { done, host, published } = start(async s => {
    root = await s.run.tempRoot('compact-run-test-');
    cleanup.defer(() => removeFolder(root));
    rooted.resolve();
  }, { remove: async path => { await removing.promise; await removeFolder(path); } });
  await rooted.promise;
  await drained();
  host.emit('SIGINT');
  removing.resolve();
  const outcome = await done;
  assertSame(summary(outcome), { result: 'passed', interrupted: null, failures: [] });
  assert.equal(outcome.root, undefined);
  assert.equal(existsSync(root), false);
  assertSame(published, [outcome]);
  assert.equal(host.errors.length, 1);
  assert.match(host.errors[0], /SIGINT/);
  assert.match(host.errors[0], /late/);
  assert.deepEqual(host.exits, [0]);
});

test('work left behind at a deadline is not followed: its own failure is noted, the abort it honours is not', async (t) => {
  const timers = fakeTimers();
  const notes = [];
  const owner = trackedWorks({ note: failure => notes.push(failure), clock: timers });
  const options = { ms: 1000, clock: timers, owner };
  const late = held(cleanupScope(t));
  const failing = bounded('read', () => late.promise, options);
  const [read] = owner.open();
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
  assertSame(notes, [{ phase: 'tracked', id: read.id, name: 'read', error: failure }]);
});

test('work that fails in time reaches its caller alone, also when it fails with another wait\'s deadline', async () => {
  const timers = fakeTimers();
  // The plugin's own deadline and stop errors are what the wait underneath ends with, so they are the ones to tell apart.
  for (const inner of [new TimedOut('inner', 5), new HostTimeout('agent'), new LocalTimeout('state'), new WindowEnded(), new Stopped()]) {
    const owner = trackedWorks({ note: () => assert.fail('nothing is left behind'), clock: timers });
    await assert.rejects(bounded('outer', async () => { throw inner; }, { ms: 1000, clock: timers, owner }),
      sameAs(inner));
  }
  assert.equal(timers.pending, 0);
});

test('a wait that starts after the interrupt rejects with it and never starts its work', async () => {
  const timers = fakeTimers();
  const controller = new AbortController();
  const reason = new Interrupted('SIGINT');
  controller.abort(reason);
  const owner = trackedWorks({ note: () => assert.fail('nothing is noted'), clock: timers });
  await assert.rejects(bounded('step', () => assert.fail('not started'), { ms: 1000, signal: controller.signal, clock: timers, owner }),
    sameAs(reason));
  assert.equal(timers.pending, 0);
  assert.deepEqual(owner.open(), [], 'W0: nothing is registered');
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
  assertSame(published.map(({ result, failures }) => ({ result, failures })), [{ result: 'failed', failures: [
    { phase: 'teardown', error: anInstanceOf(TimedOut, { what: 'the run\'s end', ms: 5000 }) },
    { phase: 'unsettled', error: anInstanceOf(Unsettled) }] }]);
  assertSame(published[0].failures[1].error.works.map(({ name, route }) => ({ name, route })), [{ name: 'release stuck', route: 'caller' }],
    'B12: the watchdog names the release still running');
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
  assertSame(published.map(({ result, failures }) => ({ result, failures })), [{ result: 'failed', failures: [
    { phase: 'release', name: 'daemon', error: refused },
    { phase: 'teardown', error: anInstanceOf(TimedOut, { what: 'the run\'s end', ms: 5000 }) },
    { phase: 'unsettled', error: anInstanceOf(Unsettled) }] }]);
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
// started without it fails at once, naming the clock, and starts nothing.
test('a wait or a run started without a clock throws a missing clock and starts nothing', async () => {
  let started = false;
  const work = async () => { started = true; };
  const owner = trackedWorks({ note: () => {}, clock: fakeTimers() });
  const noClock = sameAs(anInstanceOf(MissingDependency, { dependency: 'clock' }));
  await assert.rejects(bounded('step', work, { ms: 1000, owner }), noClock);
  await assert.rejects(waitFor(work, 'row', 1000, { owner }), noClock);
  await assert.rejects(pause(1000, {}), noClock);
  const host = fakeProcess();
  await assert.rejects(runHarness(work, { process: host, publish: () => {} }), noClock);
  assert.equal(started, false);
  assert.deepEqual(host.exits, []);
});

test('an interrupt during a release leaves that release, the later stop, the leak check and the reports running, and keeps the root', async (t) => {
  const drained = drainer();
  const cleanup = cleanupScope(t);
  const releasing = gate(cleanup);
  const ran = [];
  let root, witness;
  const { done, host, published } = start(async scope => {
    scope.add('daemon stop', () => { ran.push('daemon stop'); });
    scope.add('browser close', async () => { await releasing.pass(); ran.push('browser closed'); });
    root = await scope.run.tempRoot('compact-run-test-');
    cleanup.defer(() => removeFolder(root));
    witness = leakWitness(scope.run);
  });
  await releasing.reached;
  host.emit('SIGINT');
  await drained();
  assert.deepEqual(host.exits, [], 'the interrupt does not end the run while a release runs');
  releasing.release();
  const outcome = await done;
  assert.deepEqual(ran, ['browser closed', 'daemon stop']);
  assertSame(summary(outcome), { result: 'failed', interrupted: 'SIGINT',
    failures: [{ phase: 'leak', error: anInstanceOf(Leaked, { kind: 'child', id: 4242 }) }] });
  assert.equal(existsSync(root), true);
  witness.exit();
  assertSame(published, [outcome]);
  assert.deepEqual(host.exits, [1]);
});

test('B2, B4, B-I3, B5: each hold of the work is ended with the run\'s one RunEndedHolding before any release runs, and nothing is held after', async () => {
  const order = [];
  let run;
  const outcome = await start(async scope => {
    run = scope.run;
    scope.add('release', () => { order.push('release'); });
    run.hold(ended => { order.push(['first', ended]); });
    run.hold(ended => { order.push(['second', ended]); });
  }).done;
  const [[, first], [, second], last] = order;
  assert.equal(first, second, 'one RunEndedHolding for the whole run');
  assert.ok(first instanceof RunEndedHolding && first instanceof EndedHolding);
  assert.equal(last, 'release');
  assert.throws(() => run.hold(() => {}), sameAs(anInstanceOf(RunEnded)));
  assert.equal(outcome.result, 'passed');
});

test('B1, B-I1: a work the run tracks that fails is in the published failures by its id and name', async (t) => {
  const step = held(cleanupScope(t));
  const failure = new Error('the handler failed');
  let id;
  const outcome = await start(async scope => {
    id = scope.run.track('model request r1', () => step.promise).id;
    step.reject(failure);
  }).done;
  assertSame(outcome.failures, [{ phase: 'tracked', id, name: 'model request r1', error: failure }]);
  assert.equal(outcome.result, 'failed');
});

test('B1, W1: the report keeps each tracked failure by its id, so two works of one name stay apart', async (t) => {
  const scope = cleanupScope(t);
  const first = held(scope), second = held(scope);
  const ids = [];
  const outcome = await start(async s => {
    ids.push(s.run.track('plugin approval', () => first.promise).id, s.run.track('plugin approval', () => second.promise).id);
    first.reject(new Error('first'));
    second.reject(new Error('second'));
  }).done;
  assertSame(reported(outcome).failures.map(({ phase, id, name }) => ({ phase, id, name })),
    [{ phase: 'tracked', id: ids[0], name: 'plugin approval' }, { phase: 'tracked', id: ids[1], name: 'plugin approval' }]);
});

test('B6, B8, B8a: work tracked during the releases is admitted, and the drain waits for it before the checks', async (t) => {
  const answered = gate(cleanupScope(t));
  const ran = [];
  const { done } = start(async scope => {
    // The leak check fails unless the drain waited for the request to end.
    const witness = leakWitness(scope.run);
    scope.add('daemon stop', () => {
      scope.run.track('model request r2', async () => { await answered.pass(); ran.push('answered'); witness.exit(); });
      ran.push('stopped');
    });
  });
  await answered.reached;
  answered.release();
  const outcome = await done;
  assert.deepEqual(ran, ['stopped', 'answered']);
  assertSame(summary(outcome), { result: 'passed', interrupted: null, failures: [] });
});

test('B9: work tracked during the drain is noted as after release, and the drain waits for it within the same limit', async (t) => {
  const drained = drainer();
  const first = gate(cleanupScope(t)), second = gate(cleanupScope(t));
  const ran = [];
  let run;
  let witness;
  const { done } = start(async scope => {
    run = scope.run;
    witness = leakWitness(run);
    run.track('plugin approval', async () => { await first.pass(); ran.push('first'); });
  });
  await first.reached;
  await drained();
  const late = run.track('late approval', async () => { await second.pass(); ran.push('second'); witness.exit(); });
  first.release();
  await second.reached;
  await drained();
  assert.deepEqual(ran, ['first'], 'the drain still waits for the late work');
  second.release();
  const outcome = await done;
  assert.deepEqual(ran, ['first', 'second']);
  assertSame(outcome.failures, [{ phase: 'tracked', id: late.id, name: 'late approval',
    error: anInstanceOf(TrackedAfterRelease, { id: late.id, what: 'late approval' }) }]);
});

test('B10, B11, B16: a work still running when the drain\'s limit passes keeps the root, and the report names it once', async (t) => {
  const drained = drainer();
  const cleanup = cleanupScope(t);
  const hanging = held(cleanup);
  const tracking = held(cleanup);
  let id, root;
  const { done, timers, published } = start(async scope => {
    root = await scope.run.tempRoot('compact-run-test-');
    cleanup.defer(() => removeFolder(root));
    id = scope.run.track('plugin approval', () => hanging.promise).id;
    tracking.resolve();
  }, { drainMs: 1000 });
  await tracking.promise;
  await drained();
  await timers.tick(999);
  await drained();
  assert.equal(published.length, 0, 'the drain still waits one millisecond before its limit');
  await timers.tick(1);
  const outcome = await done;
  assert.equal(existsSync(root), true, 'the root stays while a work is open');
  assertSame(outcome.failures, [{ phase: 'unsettled', error: anInstanceOf(Unsettled) }]);
  assertSame(outcome.failures[0].error.works.map(({ id, name, route }) => ({ id, name, route })),
    [{ id, name: 'plugin approval', route: 'owner' }]);
  assert.equal(published.length, 1);
});

test('B15: an interrupt during the drain does not cut it; the leak check still runs, and the root stays', async (t) => {
  const drained = drainer();
  const cleanup = cleanupScope(t);
  const approval = gate(cleanup);
  const ran = [];
  let root;
  const { done, host } = start(async scope => {
    root = await scope.run.tempRoot('compact-run-test-');
    cleanup.defer(() => removeFolder(root));
    leakWitness(scope.run);
    scope.run.track('plugin approval', async () => { await approval.pass(); ran.push('approved'); });
  });
  await approval.reached;
  await drained();
  host.emit('SIGINT');
  await drained();
  assert.deepEqual(host.exits, []);
  approval.release();
  const outcome = await done;
  assert.deepEqual(ran, ['approved']);
  assertSame(summary(outcome), { result: 'failed', interrupted: 'SIGINT',
    failures: [{ phase: 'leak', error: anInstanceOf(Leaked, { kind: 'child', id: 4242 }) }] });
  assert.equal(existsSync(root), true);
});

// A machine slot as a runner hands it to the run; `returned` counts how often it
// was given back.
function machineSlot() {
  const slot = { returned: 0, take: scope => scope.run.takeNativeSlot(async () => async () => { slot.returned += 1; }) };
  return slot;
}

test('the native slot goes back once, after the releases, the drain and the leak checks and before the root is removed', async (t) => {
  const cleanup = cleanupScope(t);
  const drained = drainer();
  const answering = gate(cleanup), dialled = held(cleanup);
  const order = [];
  const { done } = start(async scope => {
    const root = await scope.run.tempRoot('compact-run-test-');
    cleanup.defer(() => removeFolder(root));
    assert.equal(await scope.run.takeNativeSlot(async clock => {
      assert.equal(clock, scope.run.clock);
      return async () => { order.push('slot returned'); };
    }), undefined, 'only the run can give it back');
    scope.add('daemon stop', () => { order.push('daemon stopped'); });
    scope.run.port(4242, 'daemon');
    scope.run.track('model request', async () => { await answering.pass(); order.push('drained'); });
  }, { connect: () => { const socket = new EventEmitter(); dialled.resolve(socket); return Object.assign(socket, { destroy() {} }); },
    remove: async path => { await removeFolder(path); order.push('root removed'); } });
  await answering.reached;
  await drained();
  assert.deepEqual(order, ['daemon stopped']);
  answering.release();
  const socket = await dialled.promise;
  await drained();
  assert.deepEqual(order, ['daemon stopped', 'drained'], 'the last leak check has no answer yet');
  socket.emit('error', Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }));
  assertSame(summary(await done), { result: 'passed', interrupted: null, failures: [] });
  assert.deepEqual(order, ['daemon stopped', 'drained', 'slot returned', 'root removed']);
});

test('a failed run or an interrupt gives the native slot back when its end leaves nothing running', async (t) => {
  const failure = new Error('check failed');
  const failed = machineSlot();
  const outcome = await start(async scope => {
    await failed.take(scope);
    scope.run.track('model request', async () => { throw failure; });
    await scope.within(async () => { throw failure; });
  }).done;
  assertSame(outcome.failures.map(({ phase, error }) => ({ phase, error })), [{ phase: 'work', error: failure }, { phase: 'tracked', error: failure }]);
  assert.equal(failed.returned, 1);

  // The slot is still being taken when the signal comes.
  const taking = gate(cleanupScope(t));
  let returned = 0;
  const interrupted = start(async scope => {
    await scope.run.takeNativeSlot(async () => { await taking.pass(); return async () => { returned += 1; }; });
    scope.signal.throwIfAborted();
  });
  await taking.reached;
  interrupted.host.emit('SIGINT');
  taking.release();
  assert.equal((await interrupted.done).interrupted, 'SIGINT');
  assert.equal(returned, 1);
});

test('the native slot stays when something the run started may still be running, and that adds no failure of its own', async () => {
  const failure = new Error('stop failed');
  const fail = () => { throw failure; };
  const cases = {
    'a release of the run': [scope => { scope.add('daemon', fail); }, ['release']],
    'a release of a check, whose failure the check took': [scope => assert.rejects(scope.within(async check => { check.add('daemon', fail); }), sameAs(failure)), []],
    'a release of a scope within a check': [scope => assert.rejects(scope.within(check => check.within(async inner => { inner.add('daemon', fail); })), sameAs(failure)), []],
    'a held step that did not end': [scope => { scope.run.hold(fail); }, ['hold']],
    'a process that could not be stopped': [scope => { scope.run.note({ phase: 'stop', name: 'claude', error: failure }); }, ['stop']],
    'a leak': [scope => { leakWitness(scope.run); }, ['leak']],
  };
  for (const [name, [work, phases]] of Object.entries(cases)) {
    const slot = machineSlot();
    const outcome = await start(async scope => { await slot.take(scope); await work(scope); }).done;
    assert.equal(slot.returned, 0, name);
    assert.deepEqual(outcome.failures.map(({ phase }) => phase), phases, name);
  }
});

test('the native slot stays when a work outlasts the drain, also when it ends during the leak checks, or starts then and goes on', async (t) => {
  const drained = drainer();
  const cases = [
    { early: true, ends: false, failures: ['unsettled'] },
    { early: true, ends: true, failures: [] },
    { early: false, ends: false, failures: ['tracked', 'unsettled'] },
  ];
  for (const { early, ends, failures } of cases) {
    const cleanup = cleanupScope(t);
    const hanging = held(cleanup), dialled = held(cleanup);
    const slot = machineSlot();
    let hang;
    const { done, timers } = start(async scope => {
      await slot.take(scope);
      hang = () => { scope.run.track('plugin approval', () => hanging.promise); };
      if (early) hang();
      scope.run.port(4242, 'daemon');
    }, { drainMs: 1000, connect: () => {
      const socket = Object.assign(new EventEmitter(), { destroy() {} });
      if (!early) hang();
      dialled.resolve(socket);
      return socket;
    } });
    await drained();
    if (early) await timers.tick(1000);
    const socket = await dialled.promise;
    if (ends) hanging.resolve();
    await drained();
    socket.emit('error', Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }));
    assert.deepEqual((await done).failures.map(({ phase }) => phase), failures);
    assert.equal(slot.returned, 0);
  }
});

test('a return of the native slot that outlasts its limit may still end before the reports', async (t) => {
  const drained = drainer();
  const returning = gate(cleanupScope(t));
  const { done, timers, published } = start(scope => scope.run.takeNativeSlot(async () => () => returning.pass()));
  await returning.reached;
  await timers.tick(30_000);
  await drained();
  assert.deepEqual(published, []);
  returning.release();
  assertSame((await done).failures, [{ phase: 'release', name: 'native slot', error: anInstanceOf(TimedOut, { ms: 30_000 }) }]);
});

test('a native slot that cannot be given back fails the run and keeps the root; one that was not taken gives nothing back', async (t) => {
  const cleanup = cleanupScope(t);
  const failure = new Error('EACCES'), occupied = new Error('occupied');
  let root;
  const kept = await start(async scope => {
    root = await scope.run.tempRoot('compact-run-test-');
    cleanup.defer(() => removeFolder(root));
    await scope.run.takeNativeSlot(async () => async () => { throw failure; });
  }).done;
  assertSame(kept.failures, [{ phase: 'release', name: 'native slot', error: failure }]);
  assert.equal(existsSync(root), true);

  const refused = await start(scope => scope.run.takeNativeSlot(async () => { throw occupied; })).done;
  assertSame(refused.failures, [{ phase: 'work', error: occupied }]);

  const starting = gate(cleanup);
  const { done, host } = start(async scope => {
    await starting.pass();
    await scope.run.takeNativeSlot(() => assert.fail('an interrupted run takes no slot'));
  });
  await starting.reached;
  host.emit('SIGINT');
  starting.release();
  assertSame((await done).failures, [{ phase: 'work', error: anInstanceOf(Interrupted, { signal: 'SIGINT' }) }]);
});

test('the run\'s evidence is filled as things happen and published, also when the work fails', async () => {
  const failure = new Error('setup failed');
  const outcome = await start(async scope => {
    scope.run.evidence.daemonStops.push({ start: 1, outcome: 'ok' });
    throw failure;
  }).done;
  assertSame(outcome.evidence, { daemonStarts: [], daemonStops: [{ start: 1, outcome: 'ok' }], diagnostics: [], approvals: [] });
});

test('evidence that comes after the reports were written goes to stderr and leaves the exit code alone', async () => {
  let approvals;
  const { done, host, published } = start(async scope => { approvals = scope.run.evidence.approvals; });
  const outcome = await done;
  assert.deepEqual(host.exits, [0]);
  const late = new Error('approval failed after the page went away');
  approvals.push({ gone: true, error: late });
  assertSame(published[0].evidence.approvals, []);
  assert.equal(host.errors.length, 1);
  assert.match(host.errors[0], /approval failed after the page went away/);
  assert.equal(host.exitCode, undefined);
  assert.equal(outcome.result, 'passed');
});

test('the temporary root goes after a run with no failure, and stays, named in the outcome, after a failure', async (t) => {
  const scope = cleanupScope(t);
  let passedRoot;
  const passed = await start(async s => {
    passedRoot = await s.run.tempRoot('compact-run-test-');
    scope.defer(() => removeFolder(passedRoot));
  }).done;
  assert.equal(existsSync(passedRoot), false);
  assert.equal(passed.root, undefined);
  let failedRoot;
  const failure = new Error('check failed');
  const failed = await start(async s => {
    failedRoot = await s.run.tempRoot('compact-run-test-');
    scope.defer(() => removeFolder(failedRoot));
    throw failure;
  }).done;
  assert.equal(existsSync(failedRoot), true);
  assert.equal(failed.root, failedRoot);
});
