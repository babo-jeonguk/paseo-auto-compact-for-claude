import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import { access, mkdir, readdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { ChildCleanupFailed, cleanupScope, IpcChannelRefused, removeFolder, TestEnded, TestEndedHolding, tree } from '../support/scope.ts';
import { EndedHolding, gate, held } from '../support/gate.ts';
import { Unsettled } from '../support/tracked.ts';
import { anInstanceOf, assertSame, sameAs } from '../support/same.ts';
import { tether } from '../support/tether.ts';

// A test context as the scope sees it: `end()` runs the hooks it registered
// the way the runner does when the test ends, one after another, once. Given
// the real test's context `t`, it also ends when that test does, so a check
// that fails before calling `end()` still leaves no folder or process. A test
// whose end fails on purpose says which failure it expects (`expected`, by
// identity, or by type and fields for one the scope made): the real test's
// release lets that one pass and rethrows any other, which the real test's
// scope reports with each of its causes. The notes stay here, for
// the test to check.
function context(t, options = {}) {
  const expecting = 'expected' in options;
  const hooks = [];
  const notes = [];
  let ending;
  const c = {
    after: hook => { hooks.push(hook); },
    diagnostic: note => { notes.push(note); },
    hooks, notes,
    end() { return ending ??= (async () => { for (const hook of hooks) await hook(); })(); },
  };
  if (t) cleanupScope(t).defer(() => c.end().catch(error => {
    if (expecting && options.expected(error)) return;
    throw error;
  }));
  return c;
}

// How long a child the tests start may take: far more than starting Node and
// printing a line takes on a slow CI runner.
const CHILD_MS = 15_000;
// The limit the tree test lets pass: short, since the test waits it out.
const HUNG_CHILD_MS = 2_000;
// The limit a run waits out once its child has left a descendant behind: as
// long as CHILD_MS, since the child must first start that descendant, a second
// Node, before the limit ends what it can reach.
const LEFT_CHILD_MS = CHILD_MS;
// The runner's bound in the end-to-end test: long enough for the stopped test
// to acquire everything and print its PIDs first.
const RUNNER_BOUND_MS = 4_000;
// The end-to-end run as a whole: a fresh Node with tsx and its own runner.
// Longer than the stopped test's own child limit (20 s), so a scope that
// failed to release still ends that tree before this run is ended, and
// shorter than the suite's 60 s bound on this test.
const RUNNER_RUN_MS = 40_000;

// Whether a child the test started has not exited yet, as Node last saw it.
const stillRunning = child => child.exitCode === null && child.signalCode === null;
const gone = path => assert.rejects(access(path), { code: 'ENOENT' }, `${path} is left behind`);

test('releases run once the test ends, in reverse order of acquisition', async () => {
  const t = context();
  const scope = cleanupScope(t);
  const ran = [];
  scope.defer(() => { ran.push('first'); });
  scope.defer(async () => { ran.push('second'); });
  assert.deepEqual(ran, []);
  await t.end();
  assert.deepEqual(ran, ['second', 'first']);
});

test('a fixture and its caller given the same test context share one scope and one hook', async () => {
  const t = context();
  const ran = [];
  cleanupScope(t).defer(() => { ran.push('fixture'); });
  cleanupScope(t).defer(() => { ran.push('caller'); });
  assert.equal(t.hooks.length, 1);
  await t.end();
  assert.deepEqual(ran, ['caller', 'fixture']);
});

test('a failing release does not stop the others, and every failure is reported in the order they ran', async () => {
  const t = context();
  const scope = cleanupScope(t);
  const ran = [];
  scope.defer(() => { ran.push('first'); });
  scope.defer(() => { throw new Error('one'); });
  scope.defer(() => { ran.push('third'); });
  scope.defer(async () => { throw new Error('two'); });
  await assert.rejects(t.end(), error => {
    assert(error instanceof AggregateError, String(error));
    assert.deepEqual(error.errors.map(failure => failure.message), ['two', 'one']);
    return true;
  });
  assert.deepEqual(ran, ['third', 'first']);
  // Also printed, so they show when the test's own failure is the one the runner reports.
  assert.equal(t.notes.length, 2);
  assert.match(t.notes[0], /two/);
  assert.match(t.notes[1], /one/);
});

test('one failing release is reported as itself', async () => {
  const t = context();
  const failure = new Error('only');
  cleanupScope(t).defer(() => { throw failure; });
  await assert.rejects(t.end(), error => error === failure);
  assert.equal(t.notes.length, 1);
});

test('a folder from the scope lives in the system temp directory until the test ends, then goes with its contents', async (outer) => {
  const t = context(outer);
  const folder = await cleanupScope(t).folder('compact-scope-');
  assert.equal(dirname(folder), tmpdir());
  await mkdir(join(folder, 'nested'));
  await writeFile(join(folder, 'nested', 'file'), 'content');
  await access(folder);
  await t.end();
  await gone(folder);
});

test('a fixture whose setup throws after creating its folder leaves nothing behind', async (outer) => {
  const t = context(outer);
  let created;
  const failure = new Error('setup failed');
  async function fixture(scope) {
    created = await scope.folder('compact-scope-fixture-');
    throw failure;
  }
  await assert.rejects(fixture(cleanupScope(t)), sameAs(failure));
  await t.end();
  await gone(created);
});

test('what was started on a folder stops before the folder goes, so its late write cannot recreate it', async (outer) => {
  const t = context(outer);
  const scope = cleanupScope(t);
  const folder = await scope.folder('compact-scope-writer-');
  // A writer whose stop lands one last write, as a store or gateway may.
  scope.defer(() => writeFile(join(folder, 'state.json'), 'late'));
  await t.end();
  await gone(folder);
});

// Held steps (tests/support/gate.ts) belong to the scope: when the test ends
// with a step still held, the scope settles it before any release runs.
test('a step the test still holds when it ends is settled first, so a release waiting on work behind it finishes', async () => {
  const t = context();
  const scope = cleanupScope(t);
  let behind, drained;
  // Registered before the step, so in reverse order it runs after it is settled.
  scope.defer(async () => { drained = await behind; });
  const step = gate(scope);
  behind = step.pass().then(() => 'released', error => error);
  await step.reached;
  await t.end();
  assertSame(drained, anInstanceOf(TestEndedHolding), 'the step rejects with the end of the test');
  assert.deepEqual(t.notes, []);
});

test('every step a test still holds at its end is rejected with the scope\'s one end error', async () => {
  const t = context();
  const scope = cleanupScope(t);
  const value = held(scope), step = gate(scope);
  const valueEnded = value.promise.then(() => 'resolved', error => error);
  const stepEnded = step.pass().then(() => 'released', error => error);
  await t.end();
  const ended = await valueEnded;
  assertSame(ended, anInstanceOf(TestEndedHolding));
  assert.equal(await stepEnded, ended, 'one error for every step the test held');
});

test('the scope\'s end error is an EndedHolding, so a work can tell its owner\'s end by type', async () => {
  const t = context();
  const step = held(cleanupScope(t));
  const ended = step.promise.then(() => 'resolved', error => error);
  await t.end();
  assert.ok(await ended instanceof EndedHolding);
});

test('work the scope tracks sees the end of its held step, is waited for after the releases, and its failure is one of the test\'s cleanup failures', async () => {
  const t = context();
  const scope = cleanupScope(t);
  const order = [];
  const failure = new Error('the handler failed after the test');
  const step = gate(scope);
  scope.track('model request r1', async () => {
    const outcome = await step.pass().then(() => 'released', error => error);
    order.push(['work', outcome instanceof TestEndedHolding]);
    throw failure;
  });
  scope.defer(() => { order.push('release'); });
  await step.reached;
  await assert.rejects(t.end(), error => error === failure);
  // The first release is called in the turn the holds are settled; the drain then waits for the work.
  assert.deepEqual(order, ['release', ['work', true]]);
  assert.equal(t.notes.length, 1);
});

test('work the scope tracks that has not settled within the drain\'s limit fails the test\'s cleanup by its name', async () => {
  const t = context();
  const scope = cleanupScope(t);
  scope.track('plugin approval', () => new Promise(() => {}));
  const registration = scope.start('leak probe', () => new Promise(() => {}));
  await assert.rejects(t.end(), sameAs(anInstanceOf(Unsettled)));
  await t.end().catch(error => {
    assertSame(error.works.map(({ name, route }) => ({ name, route })),
      [{ name: 'plugin approval', route: 'owner' }, { name: 'leak probe', route: 'owner' }]);
    assert.equal(error.works[1].id, registration.id);
  });
});

test('a step the test settled is left as the test settled it when the test ends', async () => {
  const t = context();
  const scope = cleanupScope(t);
  const value = held(scope), step = gate(scope), refused = held(scope);
  const refusal = new Error('refused by the test');
  value.resolve('value');
  step.release();
  refused.reject(refusal);
  const outcome = refused.promise.then(() => 'resolved', error => error);
  await t.end();
  assert.equal(await value.promise, 'value');
  assert.equal(await step.pass(), undefined);
  assert.equal(await outcome, refusal);
  assert.deepEqual(t.notes, []);
});

test('a step cannot be held, nor a release deferred, once the test has ended', async () => {
  const t = context();
  const scope = cleanupScope(t);
  await t.end();
  assert.throws(() => held(scope), sameAs(anInstanceOf(TestEnded, { what: 'held step' })));
  assert.throws(() => gate(scope), sameAs(anInstanceOf(TestEnded, { what: 'held step' })));
  assert.throws(() => scope.defer(() => {}), sameAs(anInstanceOf(TestEnded, { what: 'release' })));
});

// Whether a rejection is unhandled shows only in a process of its own, where
// the runner does not turn it into this test's failure.
const heldEnd = fileURLToPath(new URL('../support/held-end.ts', import.meta.url));
const unhandledIn = async (scope, mode) => JSON.parse((await scope.run(process.execPath, ['--import', 'tsx', heldEnd, mode], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), timeout: CHILD_MS, env: { ...process.env, TSX_DISABLE_CACHE: '1' },
})).stdout);

test('the end of a test rejects a step nothing awaits without an unhandled rejection, while one the test rejected still surfaces', async (t) => {
  const scope = cleanupScope(t);
  assert.deepEqual(await unhandledIn(scope, 'held'), { step: 'the end of the test', unhandled: [] },
    'the end rejects the step, and its own rejection is handled');
  assert.deepEqual(await unhandledIn(scope, 'rejected'),
    { step: 'the test\'s own rejection', unhandled: ['the test\'s own rejection'] },
    'a rejection the test made and nothing awaited is unhandled, as before, and the end leaves it');
  assert.deepEqual(await unhandledIn(scope, 'passed'), { step: 'the end of the test', unhandled: [] },
    'a gate\'s step that nothing awaits ends with the end of the test, which is handled');
});

const program = fileURLToPath(new URL('../support/child.mjs', import.meta.url));

// Reads the `<what> <value>` lines a child prints until it has printed each
// of `names`; fails if its output ends first.
async function printed(child, names) {
  const values = {};
  try {
    for await (const line of createInterface({ input: child.stdout })) {
      const [name, ...rest] = line.split(' ');
      values[name] = rest.join(' ');
      if (names.every(wanted => wanted in values)) return values;
    }
  } finally {
    child.stdout.resume(); // the rest is read and dropped, so the output can end
  }
  throw new Error(`the child ended after printing only ${JSON.stringify(values)}`);
}

// Whether a process can still act: a zombie waiting to be reaped cannot.
async function running(scope, pid) {
  try { process.kill(pid, 0); } catch (error) { if (error.code === 'ESRCH') return false; throw error; }
  if (process.platform === 'win32') return true;
  try {
    const { stdout } = await scope.run('ps', ['-o', 'stat=', '-p', String(pid)], { timeout: CHILD_MS });
    return !stdout.trim().startsWith('Z');
  } catch (error) {
    if (error.code === 1) return false; // ps lists no such process
    throw error;
  }
}

test('a child and its grandchild killed at the spawn timeout leave no process, and the folder they wrote to goes', async (t) => {
  const probe = cleanupScope(t);
  const c = context(t);
  const scope = cleanupScope(c);
  const child = await scope.spawn(process.execPath, [program, 'tree'], { timeout: HUNG_CHILD_MS });
  const closed = once(child, 'close');
  const { folder, grandchild } = await printed(child, ['folder', 'child', 'grandchild']);
  // The child's temp directory is a folder of the test's own.
  assert.equal(dirname(dirname(folder)), tmpdir());
  assert.match(folder, /compact-child-made-/);
  assert.equal(dirname(folder), child.temp);
  const [code, signal] = await closed;
  assert.equal(code === 0, false, `the child was killed, not finished (${code}, ${signal})`);
  assert.equal(await running(probe, Number(grandchild)), false, 'the grandchild ends with the child');
  await access(folder);
  await c.end();
  await gone(child.temp);
});

// POSIX lets the grandchild outlive the child and hold the output open, the
// hang the limit bounds; Windows ends a Node child's children with it.
test('a run whose child exits while a grandchild holds its output ends by its limit and leaves no process', async (t) => {
  const probe = cleanupScope(t);
  const c = context(t);
  const scope = cleanupScope(c);
  const outcome = await scope.run(process.execPath, [program, 'orphan'], { timeout: HUNG_CHILD_MS })
    .then(ran => ({ ...ran, code: 0 }), error => error);
  assert.equal(outcome.code, 0, `the child exited on its own:\n${outcome.stdout}`);
  const [, grandchild, child] = outcome.stdout.match(/grandchild (\d+)\nchild (\d+)/) ?? [];
  assert.ok(child && grandchild, `both printed their PIDs:\n${outcome.stdout}`);
  assert.equal(await running(probe, Number(grandchild)), false, 'the grandchild has ended');
});

test('the end of a test ends the process tree it started before removing the folder it wrote to', async (t) => {
  const probe = cleanupScope(t);
  const c = context(t);
  const scope = cleanupScope(c);
  const child = await scope.spawn(process.execPath, [program, 'tree'], { timeout: CHILD_MS });
  const { folder, child: pid, grandchild } = await printed(child, ['folder', 'child', 'grandchild']);
  await c.end();
  assert.equal(await running(probe, Number(pid)), false, 'the child has ended');
  assert.equal(await running(probe, Number(grandchild)), false, 'the grandchild has ended');
  await gone(folder);
  await gone(child.temp);
});

test('a child that already exited leaves nothing to end, and its folder still goes', async (t) => {
  const c = context(t);
  const scope = cleanupScope(c);
  const child = await scope.spawn(process.execPath, [program, 'exit', '0'], { timeout: CHILD_MS });
  const [code] = await once(child, 'close');
  assert.equal(code, 0);
  await c.end();
  assert.deepEqual(c.notes, []);
  await gone(child.temp);
});

test('run() returns what the child printed, and rejects with its exit code as execFile does', async (t) => {
  const c = context(t);
  const scope = cleanupScope(c);
  const ran = await scope.run(process.execPath, [program, 'exit', '0'], { timeout: CHILD_MS });
  assert.equal(ran.stdout, 'ran\n');
  assert.equal(ran.stderr, '');
  await assert.rejects(scope.run(process.execPath, [program, 'exit', '3'], { timeout: CHILD_MS }), error => {
    assert.equal(error.code, 3);
    assert.equal(error.signal, null);
    assert.equal(error.stdout, 'ran\n');
    return true;
  });
  await c.end();
  await gone(ran.temp);
});

test('a child that cannot start rejects spawn() with the spawn error, and its folder goes', async (t) => {
  const c = context(t);
  const scope = cleanupScope(c);
  let temp;
  await assert.rejects(scope.spawn(join(tmpdir(), 'compact-missing-program'), [], { timeout: CHILD_MS }), error => {
    assert.equal(error.code, 'ENOENT');
    temp = error.temp;
    return true;
  });
  await c.end();
  assert.deepEqual(c.notes, []);
  await gone(temp);
});

test('an error a child emits after it started is rethrown by its release', async (t) => {
  // As Node emits one when a signal or a message cannot be sent to the child.
  const failure = new Error('kill EPERM');
  const c = context(t, { expected: error => error === failure });
  const scope = cleanupScope(c);
  const child = await scope.spawn(process.execPath, [program, 'exit', '0'], { timeout: CHILD_MS });
  const [code] = await once(child, 'close');
  assert.equal(code, 0);
  child.emit('error', failure);
  await assert.rejects(c.end(), error => error === failure);
  assert.equal(c.notes.length, 1, 'reported once');
  await gone(child.temp);
});

// A scope under test whose tree end fails, injected, without ending the
// child. What that leaves, the child and its folder, is the real test's to
// end: registered before the scope under test, so it is released after that
// scope however the test ends, with the real tree end.
function unendable(t) {
  const end = tree.end;
  const failure = new Error('the process tree could not be ended');
  const handed = {};
  cleanupScope(t).defer(async () => {
    if (!handed.child) return;
    // The scope let go of the child, so its process no longer counts as
    // work; this test takes it back while it waits for it, or the runner
    // would see nothing left to wait for and keep itself alive instead.
    handed.child.ref();
    end(handed.child);
    if (stillRunning(handed.child)) await once(handed.child, 'exit');
    await removeFolder(handed.child.temp);
  });
  // The failure the scope makes of it, by type and its cause.
  const expected = error => error instanceof ChildCleanupFailed && error.cause === failure;
  const c = context(t, { expected });
  t.mock.method(tree, 'end', child => { handed.child = child; throw failure; });
  return { c, failure, handed };
}

test('a tree the time limit cannot end fails run() at once, keeps its folder, and its release reports that same failure once', async (t) => {
  const { c, failure, handed } = unendable(t);
  const failed = await cleanupScope(c).run(process.execPath, [program, 'stay'], { timeout: HUNG_CHILD_MS })
    .then(() => assert.fail('the run must fail at its limit'), error => error);
  const { child } = handed;
  assert.equal(stillRunning(child), true, 'the run fails at once, while the child still runs');
  assert.equal(failed.timedOut, true);
  assertSame(failed.cause, anInstanceOf(ChildCleanupFailed, {
    reason: 'treeEndFailed', cause: failure, pid: child.pid, temp: child.temp, signalled: false, exited: false, outputEnded: false,
  }), 'the run fails with the cleanup failure, which keeps the tree end\'s failure as its cause');
  assert.match(failed.stdout, /^child \d+$/m, 'and keeps what the child printed');
  await assert.rejects(c.end(), error => error === failed.cause);
  assert.equal(c.notes.length, 1, 'reported once');
  assert.equal(stillRunning(child), true, 'the scope could not end the child');
  await assert.doesNotReject(access(child.temp), 'the folder a running child may still use is kept');
});

test('a tree the test\'s end cannot end keeps its folder, and the release reports the failure with its cause', async (t) => {
  const { c, failure } = unendable(t);
  const child = await cleanupScope(c).spawn(process.execPath, [program, 'stay'], { timeout: CHILD_MS });
  await printed(child, ['child']);
  await assert.rejects(c.end(), sameAs(anInstanceOf(ChildCleanupFailed, {
    reason: 'treeEndFailed', cause: failure, pid: child.pid, temp: child.temp, signalled: false, exited: false, outputEnded: false,
  })));
  assert.equal(child.timedOut, false, 'the release, not the time limit, started the cleanup');
  assert.equal(c.notes.length, 1, 'reported once');
  assert.equal(stillRunning(child), true, 'the scope could not end the child');
  await assert.doesNotReject(access(child.temp), 'the folder a running child may still use is kept');
});

test('a child with no output pipes has no output left to end when its tree end fails', async (t) => {
  const { c, failure } = unendable(t);
  const child = await cleanupScope(c).spawn(process.execPath, [program, 'stay'], { timeout: CHILD_MS, stdio: 'ignore' });
  await assert.rejects(c.end(), sameAs(anInstanceOf(ChildCleanupFailed, {
    reason: 'treeEndFailed', cause: failure, pid: child.pid, temp: child.temp, signalled: false, exited: false, outputEnded: true,
  })));
  assert.equal(stillRunning(child), true, 'the scope could not end the child');
});

test('a running child whose output has already ended has no output left to end when its tree end fails', async (t) => {
  const { c, failure } = unendable(t);
  // Its one output pipe is fd 3, the one it can close on every platform.
  const child = await cleanupScope(c).spawn(process.execPath, [program, 'mute'], {
    timeout: CHILD_MS, stdio: ['ignore', 'ignore', 'ignore', 'pipe'],
  });
  const output = child.stdio[3];
  // Read through to the end the child gave its output by closing it.
  const ended = once(output, 'end');
  output.resume();
  await ended;
  await assert.rejects(c.end(), sameAs(anInstanceOf(ChildCleanupFailed, {
    reason: 'treeEndFailed', cause: failure, pid: child.pid, temp: child.temp, signalled: false, exited: false, outputEnded: true,
  })));
  assert.equal(stillRunning(child), true, 'the scope could not end the child');
});

// A descendant no tree end reaches, holding the child's output, on a line the
// real test holds (tests/support/tether.ts): the scope under test cannot end
// it, and the real test's release cuts the line, which ends it, and then
// removes the folders the scope kept. Registered before the scope under test,
// so it is released after that scope however the test ends.
async function unreachable(t) {
  const probe = cleanupScope(t);
  const kept = [];
  probe.defer(async () => {
    for (const folder of kept) await removeFolder(folder);
  });
  const line = await tether(probe);
  return { probe, line, keep: folder => { kept.push(folder); } };
}

// The PIDs a child that left a descendant behind printed.
function pidsIn(stdout) {
  const [, held] = stdout.match(/^held (\d+)$/m) ?? assert.fail(`the descendant never printed its PID:\n${stdout}`);
  const [, child] = stdout.match(/^child (\d+)$/m) ?? assert.fail(`the child never printed its PID:\n${stdout}`);
  return { held: Number(held), child: Number(child) };
}

test('a run whose exited child leaves a descendant holding its output fails at its limit with incomplete cleanup, without signalling the exited child, and keeps its folder', async (t) => {
  const { probe, line, keep } = await unreachable(t);
  let failed;
  const c = context(t, { expected: error => error === failed?.cause });
  failed = await cleanupScope(c).run(process.execPath, [program, 'abandon', String(line.port)], { timeout: LEFT_CHILD_MS })
    .then(() => assert.fail('the run must fail at its limit'), error => error);
  keep(failed.temp);
  const { held, child } = pidsIn(failed.stdout);
  assert.equal(failed.timedOut, true);
  assert.equal(failed.code, 0, 'the child itself exited on its own');
  // Not signalled: the tree end leaves an exited child's PID alone, which on
  // Windows may belong to another process by then, and on POSIX finds its
  // process group empty.
  assertSame(failed.cause, anInstanceOf(ChildCleanupFailed, {
    reason: 'incomplete', pid: child, temp: failed.temp, signalled: false, exited: true, outputEnded: false,
  }), 'the run fails with the incomplete cleanup as its cause');
  await assert.rejects(c.end(), error => error === failed.cause);
  assert.equal(c.notes.length, 1, 'reported once');
  await assert.doesNotReject(access(failed.temp), 'the folder a running descendant may still use is kept');
  assert.equal(await running(probe, held), true, 'the descendant the scope could not reach still runs');
});

test('a test whose exited child leaves a descendant holding its output fails its release with incomplete cleanup, and keeps its folder', async (t) => {
  const { probe, line, keep } = await unreachable(t);
  const c = context(t, { expected: error => error instanceof ChildCleanupFailed });
  const child = await cleanupScope(c).spawn(process.execPath, [program, 'abandon', String(line.port)], { timeout: CHILD_MS });
  keep(child.temp);
  const exited = stillRunning(child) ? once(child, 'exit') : undefined;
  const { held, child: pid } = await printed(child, ['held', 'child']);
  await exited;
  await assert.rejects(c.end(), sameAs(anInstanceOf(ChildCleanupFailed, {
    reason: 'incomplete', pid: Number(pid), temp: child.temp, signalled: false, exited: true, outputEnded: false,
  })));
  assert.equal(child.timedOut, false, 'the release, not the time limit, started the cleanup');
  assert.equal(c.notes.length, 1, 'reported once');
  await assert.doesNotReject(access(child.temp), 'the folder a running descendant may still use is kept');
  assert.equal(await running(probe, Number(held)), true, 'the descendant the scope could not reach still runs');
});

test('output the test closed on its own end, while a descendant still holds it, is no sign that it ended: the release fails with incomplete cleanup and keeps the folder', async (t) => {
  const { probe, line, keep } = await unreachable(t);
  const c = context(t, { expected: error => error instanceof ChildCleanupFailed });
  const child = await cleanupScope(c).spawn(process.execPath, [program, 'abandon', String(line.port)], { timeout: CHILD_MS });
  keep(child.temp);
  const exited = stillRunning(child) ? once(child, 'exit') : undefined;
  const { held, child: pid } = await printed(child, ['held', 'child']);
  await exited;
  child.stdout.destroy();
  child.stderr.destroy();
  await assert.rejects(c.end(), sameAs(anInstanceOf(ChildCleanupFailed, {
    reason: 'incomplete', pid: Number(pid), temp: child.temp, signalled: false, exited: true, outputEnded: false,
  })));
  await assert.doesNotReject(access(child.temp), 'the folder a running descendant may still use is kept');
  assert.equal(await running(probe, Number(held)), true, 'the descendant still holds the output');
});

test('a child whose output is still open when the test ends, and closes within the cleanup limit, is cleaned up and its folder goes', async (t) => {
  const { line, keep } = await unreachable(t);
  const c = context(t);
  const child = await cleanupScope(c).spawn(process.execPath, [program, 'abandon', String(line.port)], { timeout: CHILD_MS });
  keep(child.temp);
  let closed = false;
  child.once('close', () => { closed = true; });
  const exited = stillRunning(child) ? once(child, 'exit') : undefined;
  await printed(child, ['held', 'child']);
  await exited;
  assert.equal(closed, false, 'the output is still open as the release begins');
  const ending = c.end();
  // The descendant ends, and the output closes, only once the release has begun.
  line.cut();
  await ending;
  // Read through to its end, not closed by the scope: a destroyed pipe never ends.
  assert.equal(child.stdout.readableEnded && child.stderr.readableEnded, true, 'the output ended on its own');
  assert.equal(child.timedOut, false, 'the release, not the time limit, started the cleanup');
  assert.deepEqual(c.notes, []);
  await gone(child.temp);
});

// Windows has no process group to escape: taskkill ends a running child's
// descendants by parentage, detached or not, so only POSIX can leave one.
test('a run whose descendant left the process group holding its output fails at its limit even though the group was signalled', {
  skip: process.platform === 'win32' && 'POSIX only: a Windows tree end reaches the descendants of a running child',
}, async (t) => {
  const { probe, line, keep } = await unreachable(t);
  let failed;
  const c = context(t, { expected: error => error === failed?.cause });
  failed = await cleanupScope(c).run(process.execPath, [program, 'escape', String(line.port)], { timeout: LEFT_CHILD_MS })
    .then(() => assert.fail('the run must fail at its limit'), error => error);
  keep(failed.temp);
  const { held, child } = pidsIn(failed.stdout);
  assert.equal(failed.timedOut, true);
  assert.equal(failed.signal, 'SIGKILL', 'the tree end killed the child');
  assertSame(failed.cause, anInstanceOf(ChildCleanupFailed, {
    reason: 'incomplete', pid: child, temp: failed.temp, signalled: true, exited: true, outputEnded: false,
  }), 'the run fails with the incomplete cleanup as its cause');
  await assert.rejects(c.end(), error => error === failed.cause);
  await assert.doesNotReject(access(failed.temp), 'the folder a running descendant may still use is kept');
  assert.equal(await running(probe, held), true, 'the descendant that left the group still runs');
});

test('a child that cannot start fails the call and leaves no folder', async (t) => {
  const c = context(t);
  const scope = cleanupScope(c);
  let temp;
  await assert.rejects(scope.run(join(tmpdir(), 'compact-missing-program'), [], { timeout: CHILD_MS }), error => {
    assert.equal(error.code, 'ENOENT');
    temp = error.temp;
    return true;
  });
  await c.end();
  assert.deepEqual(c.notes, []);
  await gone(temp);
});

test('a child cannot be given an IPC channel, which the scope could not close for it', async (t) => {
  const c = context(t);
  const scope = cleanupScope(c);
  await assert.rejects(scope.spawn(process.execPath, [program, 'exit', '0'],
    { timeout: CHILD_MS, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] }),
    sameAs(anInstanceOf(IpcChannelRefused, { name: 'IpcChannelRefused', option: 'stdio' })));
  await c.end();
  assert.deepEqual(c.notes, []);
});

// The property every test relies on, checked once end to end: a test file whose
// test the runner stops at its bound while it holds folders, a scheduler and a
// process tree. Run as the suite runs, in one process.
test('a test stopped at the runner\'s bound releases what it holds: the run exits on its own and leaves no folder or process', async (t) => {
  const scope = cleanupScope(t);
  const file = fileURLToPath(new URL('../support/stopped-at-bound.ts', import.meta.url));
  const failed = await scope.run(process.execPath,
    ['--import', 'tsx', '--test', '--test-isolation=none', `--test-timeout=${RUNNER_BOUND_MS}`, file], {
      cwd: fileURLToPath(new URL('../..', import.meta.url)), timeout: RUNNER_RUN_MS,
      // tsx would otherwise keep its compile cache in the temp directory.
      env: { ...process.env, TSX_DISABLE_CACHE: '1' },
    }).then(() => assert.fail('the stopped test must fail the run'), error => error);
  assert.equal(failed.signal, null, `the run exited on its own:\n${failed.stdout}`);
  assert.equal(failed.code, 1, failed.stdout);
  assert.match(failed.stdout, new RegExp(`timed out after ${RUNNER_BOUND_MS}ms`));
  const [, ...pids] = failed.stdout.match(/holding (\d+) (\d+)/) ?? assert.fail(`the test never held its tree:\n${failed.stdout}`);
  for (const pid of pids) assert.equal(await running(scope, Number(pid)), false, `process ${pid} has ended`);
  assert.deepEqual(await readdir(failed.temp), [], 'nothing is left in the run\'s temp directory');
});

// The same end to end for children the scope cannot end, at a run's limit and
// at a test's end: the scope lets go of them, so the run still exits, on its
// own, with their failures.
test('a test file whose children the scope cannot end still exits on its own with the failure, and keeps their folders', async (t) => {
  const scope = cleanupScope(t);
  const line = await tether(scope);
  const file = fileURLToPath(new URL('../support/unended-child.ts', import.meta.url));
  const failed = await scope.run(process.execPath, ['--import', 'tsx', '--test', '--test-isolation=none', file], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)), timeout: RUNNER_RUN_MS,
    env: { ...process.env, TSX_DISABLE_CACHE: '1', COMPACT_TETHER_PORT: String(line.port) },
  }).then(() => assert.fail('the children the scope could not end must fail the run'), error => error);
  assert.equal(failed.timedOut, false, `the run exited on its own:\n${failed.stdout}`);
  assert.equal(failed.signal, null, failed.stdout);
  assert.equal(failed.code, 1, failed.stdout);
  // Each injected failure is reported with its code, as the cause of its child's cleanup failure.
  for (const code of ['E_REFUSED_AT_LIMIT', 'E_REFUSED_AT_END'])
    assert.ok(failed.stdout.includes(`code: '${code}'`), `the report names ${code}:\n${failed.stdout}`);
  const kept = [...failed.stdout.matchAll(/^kept (.+)$/gm)].map(([, json]) => JSON.parse(json));
  assert.equal(kept.length, 2, failed.stdout);
  for (const { temp, pid } of kept) {
    await assert.doesNotReject(access(temp), `the folder of child ${pid} is kept`);
    // On Windows the run's own exit ends its children (Node starts them in a
    // job object that ends with it), so only POSIX shows they outlived it.
    if (process.platform !== 'win32') assert.equal(await running(scope, pid), true, `child ${pid} outlived the run`);
  }
});
