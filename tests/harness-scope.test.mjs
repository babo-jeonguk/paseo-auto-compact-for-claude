// The harness's run scope (tests/simulation/scope.mjs): the one owner of what a
// simulation or E2E run acquires, how it is released, and how every failure
// reaches the run's reports. The contract (C1–C7) is in docs/testing.md.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { Abandoned, ScopeClosed, TimedOut, createRun, publishReports, runScope } from './simulation/scope.mjs';
import { held } from './support/gate.ts';
import { anInstanceOf, sameAs } from './support/same.ts';
import { cleanupScope } from './support/scope.ts';
import { waitFor } from './simulation/fixture.mjs';
import { fakeTimers } from './support/timers.ts';

// A process stand-in: signals are emitted by the test, and exit is recorded.
function fakeProcess() {
  const host = new EventEmitter();
  host.exitCode = undefined;
  host.exits = [];
  host.exit = code => { host.exits.push(code); };
  return host;
}
const setup = () => {
  const timers = fakeTimers();
  const host = fakeProcess();
  const run = createRun({ timers, process: host });
  return { timers, host, run };
};

test('releases run in reverse registration order, and a failed release does not stop the rest (C2)', async () => {
  const { run } = setup();
  const order = [];
  await run.acquire('a', async () => 'A', async () => { order.push('a'); });
  run.defer('b', async () => { order.push('b'); throw new Error('b failed'); });
  await run.acquire('c', async () => 'C', async () => { order.push('c'); });
  const failures = await run.end();
  assert.deepEqual(order, ['c', 'b', 'a']);
  assert.deepEqual(failures.map(failure => failure.error.message), ['b failed']);
  run.removeSignalHandlers();
});

test('a failed start registers nothing and its rejection reaches the caller (C1)', async () => {
  const { run } = setup();
  const failure = new Error('could not start');
  await assert.rejects(run.acquire('x', async () => { throw failure; }, async () => assert.fail('nothing to release')),
    sameAs(failure));
  assert.deepEqual(await run.end(), []);
  assert.deepEqual(run.failures, [], 'the caller received the failure, so the run does not record it again');
  run.removeSignalHandlers();
});

test('own hands a failure that came before its deadline to the caller alone (C3)', async () => {
  const { run } = setup();
  const failure = new Error('ENOENT, which the caller treats as absent');
  await assert.rejects(run.own('read', Promise.reject(failure), { ms: 1000 }), sameAs(failure));
  assert.deepEqual(run.failures, []);
  await run.end();
  run.removeSignalHandlers();
});

test('a value that resolves after the scope began ending is released at once, and the acquirer gets ScopeClosed (C1, C6)', async (t) => {
  const { run } = setup();
  const start = held(cleanupScope(t));
  const released = [];
  const acquiring = run.acquire('late', () => start.promise, async value => { released.push(value); });
  const ending = run.end();
  start.resolve('L');
  await assert.rejects(acquiring, sameAs(anInstanceOf(ScopeClosed, { what: 'late' })));
  await ending;
  assert.deepEqual(released, ['L']);
  run.removeSignalHandlers();
});

test('replace releases the old value, calls onStopped, and keeps the position ahead of later registrations', async () => {
  const { run } = setup();
  const order = [];
  const generation = await run.acquire('daemon', async () => 1, async value => { order.push(`daemon ${value}`); });
  await run.acquire('browser', async () => 'B', async () => { order.push('browser'); });
  await generation.replace(async () => 2, { onStopped: async () => { order.push('stopped'); } });
  assert.equal(generation.value, 2);
  await run.end();
  assert.deepEqual(order, ['daemon 1', 'stopped', 'browser', 'daemon 2']);
  run.removeSignalHandlers();
});

test('a failed old release rejects replace and starts nothing new', async () => {
  const { run } = setup();
  const failure = new Error('old would not stop');
  const generation = await run.acquire('daemon', async () => 1, async () => { throw failure; });
  await assert.rejects(generation.replace(async () => assert.fail('must not start')), sameAs(failure));
  assert.deepEqual(await run.end(), []);
  run.removeSignalHandlers();
});

test('after the first signal, replace and acquire are refused, and the run records the interrupt (C6)', async () => {
  const { run, host } = setup();
  const generation = await run.acquire('daemon', async () => 1, async () => {});
  host.emit('SIGINT');
  assert.equal(run.interrupted, 'SIGINT');
  assert.equal(host.exitCode, 1);
  assert(run.signal.aborted);
  await assert.rejects(generation.replace(async () => 2), sameAs(anInstanceOf(ScopeClosed)));
  await assert.rejects(run.acquire('more', async () => 3, async () => {}), sameAs(anInstanceOf(ScopeClosed)));
  await run.end();
  run.removeSignalHandlers();
});

test('a second signal exits at once with 130 (C6)', () => {
  const { run, host } = setup();
  host.emit('SIGINT');
  host.emit('SIGTERM');
  assert.deepEqual(host.exits, [130]);
  run.removeSignalHandlers();
  assert.equal(host.listenerCount('SIGINT'), 0);
  assert.equal(host.listenerCount('SIGTERM'), 0);
});

test('own rejects at its deadline, runs the timeout action, and keeps the late failure for the run (C3, C4)', async (t) => {
  const { run, timers } = setup();
  const work = held(cleanupScope(t));
  const cancelled = [];
  const owned = run.own('read', work.promise, { ms: 1000, onTimeout: () => { cancelled.push('cancel'); } });
  const rejected = assert.rejects(owned, sameAs(anInstanceOf(TimedOut, { what: 'read', ms: 1000 })));
  await timers.tick(1000);
  await rejected;
  assert.deepEqual(cancelled, ['cancel']);
  const late = new Error('late read failure');
  work.reject(late);
  await timers.tick(0);
  assert(run.failures.some(failure => failure.error === late), 'the late failure is kept for the reports');
  await run.end();
  run.removeSignalHandlers();
});

test('own on the foreground signal ends at the interrupt; a release is not cut by it (D29-01)', async (t) => {
  const { run, host, timers } = setup();
  const foreground = run.own('rpc', new Promise(() => {}), { ms: 60_000 });
  const closing = held(cleanupScope(t));
  const closed = [];
  await run.acquire('client', async () => 'C', async () => { await closing.promise; closed.push('client'); });
  await run.acquire('app', async () => 'A', async () => { closed.push('app'); });
  host.emit('SIGINT');
  await assert.rejects(foreground, sameAs(anInstanceOf(ScopeClosed)));
  const ending = run.end();
  await timers.tick(0);
  assert.deepEqual(closed, ['app'], 'the app is released first, as registered last');
  closing.resolve();
  await ending;
  assert.deepEqual(closed, ['app', 'client'], 'the client release finishes though the foreground signal aborted');
  run.removeSignalHandlers();
});

test('a hung release is bounded and the next release still runs (C2, C4)', async () => {
  const { run, timers } = setup();
  const order = [];
  run.defer('first', async () => { order.push('first'); });
  run.defer('hung', () => new Promise(() => {}));
  const ending = run.end();
  await timers.jump(30_000);
  const failures = await ending;
  assert.deepEqual(order, ['first']);
  assert.equal(failures.length, 1);
  sameAs(anInstanceOf(TimedOut, { what: 'hung' }))(failures[0].error);
  run.removeSignalHandlers();
});

test('a child rethrows its work failure first, then its release failures (C3)', async () => {
  const { run } = setup();
  const work = new Error('scenario failed');
  const release = new Error('proxy close failed');
  await assert.rejects(run.child('scenario', async child => {
    child.defer('proxy', async () => { throw release; });
    throw work;
  }), sameAs(anInstanceOf(AggregateError, { errors: [work, release] })));
  await run.end();
  run.removeSignalHandlers();
});

test('a child operation that fails after the child ended reaches the run (D29-02)', async (t) => {
  const { run, timers } = setup();
  const wait = held(cleanupScope(t));
  const rpc = new Error('rpc failed');
  await assert.rejects(run.child('scenario', async child => {
    child.own('events', wait.promise, { ms: 60_000 });
    throw rpc;
  }), sameAs(rpc));
  const late = new Error('event wait failed late');
  wait.reject(late);
  await timers.tick(0);
  assert(run.failures.some(failure => failure.error === late));
  await run.end();
  run.removeSignalHandlers();
});

test('work a child left behind keeps its deadline after the child ended, and its cancel runs (C4)', async (t) => {
  const { run, timers } = setup();
  const wait = held(cleanupScope(t));
  const cancelled = [];
  await run.child('scenario', async child => {
    child.own('events', wait.promise, { ms: 1000, onTimeout: () => { cancelled.push('events'); } });
  });
  await timers.tick(1000);
  assert.deepEqual(cancelled, ['events']);
  await run.end();
  run.removeSignalHandlers();
});

test('a wait a child left behind that ends with the child is not a failure (C3)', async () => {
  const { run, timers } = setup();
  await run.child('scenario', async child => {
    child.own('events', waitFor(async () => false, 'events', 60_000, { scope: child, timers }), { ms: 60_000 });
  });
  await timers.tick(0);
  assert.deepEqual(run.failures, []);
  await run.end();
  run.removeSignalHandlers();
});

test('runScope orders work, release, post-release checks, leak check, retention and publication', async () => {
  const timers = fakeTimers();
  const host = fakeProcess();
  const run = createRun({ timers, process: host });
  const order = [];
  const outcome = await runScope(async scope => {
    scope.defer('fixture', async () => { order.push('release'); });
    order.push('work');
    throw new Error('check failed');
  }, {
    run,
    postRelease: async () => { order.push('post-release'); },
    retention: async () => { order.push('retention'); },
    publish: async published => { order.push('publish'); assert.equal(published.failures[0].phase, 'work'); },
  });
  assert.deepEqual(order, ['work', 'release', 'post-release', 'retention', 'publish']);
  assert.equal(outcome.failures[0].error.message, 'check failed');
  run.removeSignalHandlers();
});

test('an owned operation still pending at the end is recorded as abandoned before publication', async () => {
  const timers = fakeTimers();
  const host = fakeProcess();
  const run = createRun({ timers, process: host });
  const outcome = runScope(async scope => {
    const stuck = scope.own('stuck', new Promise(() => {}), { ms: 1000 });
    const rejected = assert.rejects(stuck, sameAs(anInstanceOf(TimedOut)));
    await timers.tick(1000);
    await rejected;
  }, { run, settleMs: 15_000, publish: async () => {} });
  await timers.jump(15_000);
  const published = await outcome;
  assert(published.failures.some(failure => failure.error instanceof Abandoned && failure.error.what === 'stuck'));
  run.removeSignalHandlers();
});

test('a failure after the snapshot is reported outside the reports and fails the exit code', async (t) => {
  const timers = fakeTimers();
  const host = fakeProcess();
  const reported = [];
  const run = createRun({ timers, process: host, onLateFailure: failure => { reported.push(failure.error); } });
  const work = held(cleanupScope(t));
  const read = run.own('read', work.promise, { ms: 10 });
  const rejected = assert.rejects(read, sameAs(anInstanceOf(TimedOut)));
  await timers.tick(10);
  await rejected;
  run.snapshot();
  const late = new Error('after the reports');
  work.reject(late);
  await timers.tick(0);
  assert.equal(host.exitCode, 1);
  assert.deepEqual(reported, [late]);
  run.removeSignalHandlers();
});

test('publication writes every file from one snapshot, and a superseded write never lands (D29-03)', async (t) => {
  const directory = await cleanupScope(t).folder('compact-publish-');
  {
    const { run, host } = setup();
    const outcome = { result: 'passed', interrupted: null };
    const files = [
      { path: join(directory, 'report.json'), render: snapshot => JSON.stringify({ result: snapshot.interrupted ? 'interrupted' : snapshot.result }) },
      { path: join(directory, 'junit.xml'), render: snapshot => `<testsuite interrupted="${Boolean(snapshot.interrupted)}"/>` },
    ];
    const publishing = publishReports(run, outcome, files);
    host.emit('SIGTERM');
    await publishing;
    assert.equal(JSON.parse(await readFile(join(directory, 'report.json'), 'utf8')).result, 'interrupted');
    assert.match(await readFile(join(directory, 'junit.xml'), 'utf8'), /interrupted="true"/);
    assert.deepEqual((await readdir(directory)).sort(), ['junit.xml', 'report.json'], 'no temporary file is left');
    run.removeSignalHandlers();
  }
});
