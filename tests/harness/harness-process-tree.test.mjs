// Process stop in the harness (tests/simulation/process-tree.mjs): request, a
// bounded wait for the direct child, force, a bounded wait, and one outcome; a
// stop with a failed step, or a child that survives it, is a StopFailed.
// Driven through a fake host; one real detached child pins the POSIX group path.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { test } from 'node:test';
import { CommandFailed, InputIncomplete, OutputIncomplete, StopFailed, exitedOnItsOwn, runCommand, spawnTracked, stopPid, stopTree } from '../simulation/process-tree.mjs';
import { realClock } from '../simulation/real-clock.mjs';
import { Interrupted, TimedOut } from '../simulation/scope.mjs';
import { drainer } from '../support/drained.ts';
import { held } from '../support/gate.ts';
import { anInstanceOf, assertSame, sameAs } from '../support/same.ts';
import { cleanupScope } from '../support/scope.ts';
import { fakeTimers } from '../support/timers.ts';
import { trackedWorks } from '../support/tracked.ts';

const coded = (code) => Object.assign(new Error(code), { code });
function fakeChild(pid) {
  const child = new EventEmitter();
  Object.assign(child, { pid, exitCode: null, signalCode: null, unrefs: 0,
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
  child.stdio = [child.stdin, child.stdout, child.stderr];
  child.unref = () => { child.unrefs += 1; };
  child.finish = (code, signal = null) => {
    child.exitCode = code; child.signalCode = signal;
    child.stdout.end(); child.stderr.end();
    child.emit('exit', code, signal); child.emit('close', code, signal);
  };
  return child;
}
// A host whose spawn hands back fake children and whose kill is scripted.
function fakeHost({ platform = 'linux', kill = () => {}, spawnSync } = {}) {
  const children = [], kills = [];
  return {
    children, kills, platform, spawnSync,
    spawn: (command, args, options) => {
      const child = fakeChild(1000 + children.length);
      Object.assign(child, { command, args, options });
      children.push(child);
      queueMicrotask(() => child.emit('spawn'));
      return child;
    },
    kill: (pid, signal) => { kills.push([pid, signal]); return kill(pid, signal); },
  };
}
// What the stop functions need of a run: its clock, its sink for failures
// with no caller, the list its leak check reads, and the owner's registration
// of the works they wait for (`started` names each one as it starts).
const setup = (hostOptions) => {
  const timers = fakeTimers();
  const notes = [], started = [];
  const note = failure => notes.push(failure);
  const works = trackedWorks({ note, clock: timers });
  const run = { clock: timers, note, leaks: [], track: works.track,
    start: (name, work) => { started.push(name); return works.start(name, work); } };
  return { timers, notes, started, works, run, host: fakeHost(hostOptions) };
};
const killsGroup = host => (pid, signal) => { if (signal === 'SIGKILL') host.children[0].finish(null, 'SIGKILL'); };

test('a POSIX child is spawned in its own group and registered for the leak check as it starts', async () => {
  const { run, host } = setup();
  const spawning = spawnTracked(run, 'daemon', 'paseo', ['daemon', 'run'], { host });
  assertSame(run.leaks, [{ group: { pid: 1000 } }], 'registered before its spawn event');
  const tracked = await spawning;
  assert.equal(host.children[0].options.detached, true);
  assert.equal(tracked.pid, 1000);
  assert.equal(run.leaks.length, 1);
});

test('a spawn that fails rejects with its error, and an error after the spawn is noted', async () => {
  const { run, host, notes } = setup();
  const failure = coded('ENOENT'), later = coded('EPIPE');
  // A child that could not start has no pid.
  const failing = { ...host, spawn: () => { const child = fakeChild(undefined); queueMicrotask(() => child.emit('error', failure)); return child; } };
  await assert.rejects(spawnTracked(run, 'adb', 'adb', [], { host: failing }), sameAs(failure));
  assert.deepEqual(run.leaks, []);
  await spawnTracked(run, 'daemon', 'paseo', [], { host });
  host.children[0].emit('error', later);
  assertSame(notes, [{ phase: 'spawn', name: 'daemon', error: later }]);
});

test('a child that exits on request within its grace is stopped gracefully; POSIX still signals its group', async () => {
  const { run, host } = setup({ kill: () => { throw coded('ESRCH'); } });
  const tracked = await spawnTracked(run, 'daemon', 'paseo', [], { host });
  const outcome = await stopTree(run, 'daemon', tracked, { request: async () => { host.children[0].finish(0); }, graceMs: 30_000, host });
  assertSame(outcome, { requested: 'ok', graceful: true, forced: 'gone', exited: true });
  assert.deepEqual(host.kills, [[-1000, 'SIGKILL']]);
});

test('the request and the wait for exit share one grace, then force runs and the outcome says so', async (t) => {
  const drained = drainer();
  const { run, host, timers } = setup();
  host.kill = (pid, signal) => { host.kills.push([pid, signal, timers.now()]); host.children[0].finish(null, 'SIGKILL'); };
  const tracked = await spawnTracked(run, 'daemon', 'paseo', [], { host });
  const request = held(cleanupScope(t));
  let outcome;
  const stopping = stopTree(run, 'daemon', tracked, { request: () => request.promise, graceMs: 1000, forceMs: 500, host })
    .then(() => assert.fail('a request that did not answer fails the stop'), error => { outcome = error; });
  await drained();
  await timers.tick(999);
  await drained();
  assert.deepEqual(host.kills, []);
  await timers.tick(1);
  await stopping;
  assert.deepEqual(host.kills, [[-1000, 'SIGKILL', 1000]], 'force ran at the grace limit, not after a second grace');
  assertSame(outcome, anInstanceOf(StopFailed, { what: 'daemon',
    outcome: { requested: anInstanceOf(TimedOut, { ms: 1000 }), graceful: false, forced: 'sent', exited: true } }));
});

test('a child that survives force fails the stop at the force limit and is let go', async () => {
  const drained = drainer();
  const { run, host, timers } = setup();
  const tracked = await spawnTracked(run, 'daemon', 'paseo', [], { host });
  let outcome;
  const stopping = stopTree(run, 'daemon', tracked, { graceMs: 0, forceMs: 1000, host })
    .then(() => assert.fail('a survivor fails the stop'), error => { outcome = { error, at: timers.now() }; });
  await drained();
  assert.deepEqual(host.kills, [[-1000, 'SIGKILL']], 'the stop has forced and waits for the exit');
  await timers.tick(999);
  await drained();
  assert.equal(outcome, undefined);
  await timers.tick(1);
  await stopping;
  assertSame(outcome, { at: 1000, error: anInstanceOf(StopFailed, { outcome: { requested: 'none', graceful: false, forced: 'sent', exited: false } }) });
  assert.equal(host.children[0].unrefs, 1);
  assert(host.children[0].stdout.destroyed);
});

test('a force that the host refuses is the stop\'s failure', async () => {
  const refused = coded('EPERM');
  const { run, host, timers } = setup({ kill: () => { throw refused; } });
  const tracked = await spawnTracked(run, 'daemon', 'paseo', [], { host });
  const stopping = assert.rejects(stopTree(run, 'daemon', tracked, { graceMs: 0, forceMs: 100, host }),
    sameAs(anInstanceOf(StopFailed, { outcome: { requested: 'none', graceful: false, forced: refused, exited: false } })));
  await timers.jump(100);
  await stopping;
});

test('Windows force runs taskkill on the tree only while the child is unexited', async () => {
  const calls = [];
  const { run, host, timers } = setup({ platform: 'win32',
    spawnSync: (command, args) => { calls.push([command, ...args]); return { status: 1, stderr: 'Access is denied.' }; } });
  host.kill = () => true;
  const tracked = await spawnTracked(run, 'app', 'Paseo.exe', [], { host });
  assert.equal(host.children[0].options.detached, false);
  assert.equal(run.leaks[0].child.child, tracked.child);
  const stopping = stopTree(run, 'app', tracked, { graceMs: 0, forceMs: 1000, host })
    .then(() => assert.fail('a failed taskkill fails the stop'), error => error);
  await timers.jump(1000);
  const failed = await stopping;
  assert.deepEqual(calls, [['taskkill', '/pid', '1000', '/T', '/F']]);
  assertSame(failed.outcome, { requested: 'none', graceful: false,
    forced: anInstanceOf(CommandFailed, { what: 'taskkill', code: 1, stderr: 'Access is denied.' }), exited: false });
  const gone = await spawnTracked(run, 'app', 'Paseo.exe', [], { host });
  host.children[1].finish(0);
  assertSame(await stopTree(run, 'app', gone, { graceMs: 0, host }), { requested: 'none', graceful: true, forced: 'skipped', exited: true });
  assert.equal(calls.length, 1);
});

test('stopPid leaves a pid that is gone or no longer the one meant alone: no request, no force', async () => {
  const { run } = setup();
  const kills = [], asked = [];
  const gone = { platform: 'linux', kill: (pid, signal) => { kills.push(signal); throw coded('ESRCH'); } };
  assertSame(await stopPid(run, 'desktop daemon', 4242, { owned: async () => true, request: async () => { asked.push('gone'); }, graceMs: 100, host: gone }),
    { requested: 'none', graceful: true, forced: 'skipped', exited: true });
  // EPERM says the pid is alive; it now belongs to another program.
  const taken = { platform: 'linux', kill: (pid, signal) => { kills.push(signal); throw coded('EPERM'); } };
  assertSame(await stopPid(run, 'desktop daemon', 4242, { owned: async () => false, request: async () => { asked.push('taken'); }, graceMs: 100, host: taken }),
    { requested: 'none', graceful: true, forced: 'skipped', exited: true });
  assert.deepEqual(asked, []);
  assert(!kills.includes('SIGKILL'));
});

test('stopPid asks an owned pid, ends its grace within a poll of the pid going, and forces one that stays only while still owned', async () => {
  const { run, timers } = setup();
  let alive = true, mine = true;
  const kills = [];
  const host = { platform: 'linux', kill: (pid, signal) => {
    if (signal === 'SIGKILL') { kills.push(timers.now()); alive = false; } else if (!alive) throw coded('ESRCH');
  } };
  const asked = [];
  let outcome;
  const first = stopPid(run, 'desktop daemon', 4242, { owned: async () => mine, request: async () => { asked.push(timers.now()); }, graceMs: 10_000, forceMs: 100, host })
    .then(value => { outcome = { value, at: timers.now() }; });
  await timers.tick(0);
  await timers.tick(50);
  alive = false;
  await timers.jump(100);
  await first;
  assert.deepEqual(asked, [0]);
  assertSame(outcome, { value: { requested: 'ok', graceful: true, forced: 'skipped', exited: true }, at: 100 });
  alive = true;
  const second = stopPid(run, 'desktop daemon', 4242, { owned: async () => mine, graceMs: 200, forceMs: 1000, host });
  await timers.jump(400);
  assertSame(await second, { requested: 'none', graceful: false, forced: 'sent', exited: true });
  assert.deepEqual(kills, [350], 'force ran once the grace had passed');
  alive = true;
  const third = stopPid(run, 'desktop daemon', 4242, { owned: async () => mine, request: async () => { mine = false; }, graceMs: 200, forceMs: 1000, host });
  await timers.jump(400);
  assertSame(await third, { requested: 'ok', graceful: false, forced: 'skipped', exited: true });
  assert.deepEqual(kills, [350], 'a pid that passed to another program during the grace is not forced');
});

test('stopPid waits for its request before it asks again whose the pid is or forces', async (t) => {
  const drained = drainer();
  const { run, timers } = setup();
  const kills = [];
  let polls = 0;
  const host = { platform: 'linux', kill: (pid, signal) => { if (signal === 'SIGKILL') kills.push(timers.now()); else polls += 1; } };
  const request = held(cleanupScope(t));
  let identities = 0;
  const stopping = stopPid(run, 'desktop daemon', 4242, { owned: async () => { identities += 1; return true; },
    request: () => request.promise, graceMs: 1000, forceMs: 500, host })
    .then(() => assert.fail('a pid that stays fails the stop'), error => error);
  await drained();
  await timers.tick(900);
  await drained();
  assert.equal(identities, 1, 'the pid is not asked about again while the request is pending');
  assert.equal(polls, 1, 'nor polled: the wait for it to go starts once the request has answered');
  assert.deepEqual(kills, []);
  request.resolve();
  await drained();
  await timers.jump(600);
  assertSame((await stopping).outcome,
    { requested: 'ok', graceful: false, forced: 'sent', exited: false });
  assert.deepEqual(kills, [1000], 'force ran at the end of the grace the request shared');
  assert.equal(identities, 2);
});

test('stopPid bounds its identity check, and a check that fails is the stop\'s failure', async (t) => {
  const drained = drainer();
  const { run, timers } = setup();
  const host = { platform: 'linux', kill: () => {} };
  const identity = held(cleanupScope(t));
  const asked = [];
  let outcome;
  const stopping = stopPid(run, 'desktop daemon', 4242, { owned: () => identity.promise, request: async () => { asked.push('request'); }, graceMs: 0, forceMs: 1000, host })
    .then(() => assert.fail('an unverified pid fails the stop'), error => { outcome = { error, at: timers.now() }; });
  await drained();
  await timers.tick(999);
  await drained();
  assert.equal(outcome, undefined);
  await timers.tick(1);
  await stopping;
  assertSame(outcome, { at: 1000, error: anInstanceOf(StopFailed,
    { outcome: { requested: 'none', graceful: false, forced: anInstanceOf(TimedOut, { ms: 1000 }), exited: false } }) });
  assert.deepEqual(asked, [], 'nothing is asked of a pid whose identity is not known');
});

test('a command returns its output once it exits 0 and its output has ended', async () => {
  const { run, host, timers, notes } = setup();
  const running = runCommand(run, 'npm pack', 'npm', ['pack', '--json'], { host });
  await timers.jump(60_000);
  host.children[0].stdout.write('[]');
  host.children[0].finish(0);
  assert.deepEqual(await running, { stdout: '[]', stderr: '' });
  assert.deepEqual(host.kills, [], 'a command without a timeout runs as long as it needs');
  assert.deepEqual(notes, []);
  assert.equal(timers.pending, 0);
});

test('a failed command reaches its caller alone, with its code and output', async () => {
  const { run, host, timers, notes } = setup();
  const running = runCommand(run, 'adb', 'adb', ['shell', 'getprop'], { timeout: 1000, host });
  await timers.tick(0);
  host.children[0].stderr.write('device offline');
  host.children[0].finish(1);
  await assert.rejects(running, sameAs(anInstanceOf(CommandFailed, { what: 'adb', code: 1, signal: null, stdout: '', stderr: 'device offline',
    cause: undefined, cut: undefined, io: undefined })));
  assert.deepEqual(notes, []);
});

test('a command whose stdin fails fails, even when it exits 0, with the failure as its own input or output failure', async () => {
  const { run, host, timers } = setup();
  const broken = coded('EPIPE');
  const running = runCommand(run, 'avdmanager', 'avdmanager', ['create', 'avd'], { input: 'no\n', timeout: 60_000, host });
  await timers.tick(0);
  host.children[0].stdin.destroy(broken);
  host.children[0].finish(0);
  await assert.rejects(running, sameAs(anInstanceOf(CommandFailed, { code: 0, cause: undefined, cut: undefined, io: broken })));
});

test('a command\'s input is part of its lifetime: a write that fails after the exit and the output still fails the command', async () => {
  const drained = drainer();
  const { run, host, timers } = setup();
  // The child's stdin takes the input and holds the write until the test settles it.
  let written;
  const spawn = host.spawn;
  host.spawn = (...args) => {
    const child = spawn(...args);
    child.stdin = new Writable({ write: (chunk, encoding, done) => { written = done; } });
    return child;
  };
  const broken = coded('EPIPE');
  let outcome;
  const running = runCommand(run, 'avdmanager', 'avdmanager', ['create', 'avd'], { input: 'no\n', timeout: 60_000, host })
    .then(value => { outcome = { value }; }, error => { outcome = { error }; });
  await timers.tick(0);
  host.children[0].finish(0);
  await drained();
  assert.equal(outcome, undefined, 'the command waits for its input as for its output');
  written(broken);
  await running;
  assertSame(outcome, { error: anInstanceOf(CommandFailed, { code: 0, cause: undefined, cut: undefined, io: broken }) });
});

test('a command\'s input that closes before it was written whole fails the command as incomplete input, even when it exits 0', async () => {
  const { run, host, timers } = setup();
  const spawn = host.spawn;
  host.spawn = (...args) => {
    const child = spawn(...args);
    // The child's end of stdin goes away while the input is still being written, with no error.
    child.stdin = new Writable({ write: () => { queueMicrotask(() => child.stdin.destroy()); } });
    return child;
  };
  const running = runCommand(run, 'avdmanager', 'avdmanager', ['create', 'avd'], { input: 'no\n', timeout: 60_000, host });
  await timers.tick(0);
  host.children[0].finish(0);
  await assert.rejects(running, sameAs(anInstanceOf(CommandFailed, { code: 0, cut: undefined, io: anInstanceOf(InputIncomplete, { what: 'avdmanager' }) })));
});

test('a command given no input does not fail when its stdin closes unwritten', async () => {
  const { run, host, timers } = setup();
  const spawn = host.spawn;
  host.spawn = (...args) => {
    const child = spawn(...args);
    child.stdin = new Writable({ final: () => { queueMicrotask(() => child.stdin.destroy()); } });
    return child;
  };
  const running = runCommand(run, 'adb', 'adb', ['devices'], { timeout: 60_000, host });
  await timers.tick(0);
  host.children[0].stdout.write('List of devices attached\n');
  host.children[0].finish(0);
  assert.deepEqual(await running, { stdout: 'List of devices attached\n', stderr: '' });
});

test('a command that times out or is interrupted is stopped, and fails with that reason as its cause', async () => {
  const drained = drainer();
  const { run, host, timers } = setup();
  host.kill = (pid, signal) => { host.kills.push([pid, signal, timers.now()]); killsGroup(host)(pid, signal); };
  let outcome;
  const timedOut = runCommand(run, 'adb', 'adb', ['shell', 'getprop'], { timeout: 1000, host })
    .then(() => assert.fail('the command timed out'), error => { outcome = error; });
  await drained();
  await timers.tick(999);
  await drained();
  assert.deepEqual(host.kills, []);
  assert.equal(outcome, undefined);
  await timers.tick(1);
  await timedOut;
  assert.deepEqual(host.kills, [[-1000, 'SIGKILL', 1000]], 'the command is stopped at its limit');
  assertSame(outcome, anInstanceOf(CommandFailed, { signal: 'SIGKILL', cut: 'timeout', cause: anInstanceOf(TimedOut, { what: 'adb', ms: 1000 }) }));
  const controller = new AbortController();
  const reason = new Interrupted('SIGINT');
  host.kill = (pid, signal) => { if (signal === 'SIGKILL') host.children[1].finish(null, 'SIGKILL'); };
  const interrupted = runCommand(run, 'adb', 'adb', ['logcat'], { signal: controller.signal, host })
    .then(() => assert.fail('the command was interrupted'), error => error);
  await timers.tick(0);
  controller.abort(reason);
  assertSame(await interrupted, anInstanceOf(CommandFailed, { cut: 'signal', cause: reason }));
});

// A command is its process and both its pipes: one limit (`timeout`) and one
// signal cover them from spawn to the end of its output. A child that exits 0
// while a descendant holds a pipe open has not ended.
const exitHolding = (child, key = 'stdout') => {
  child.exitCode = 0;
  child.emit('exit', 0, null);
  for (const other of ['stdout', 'stderr']) if (other !== key) child[other].end();
};

test('a command\'s limit covers its output: a descendant holding a pipe is cut at that limit, its group stopped, partial output kept', async () => {
  const drained = drainer();
  const { run, host, timers, works, notes } = setup();
  host.kill = (pid, signal) => {
    host.kills.push([pid, signal, timers.now()]);
    if (signal === 'SIGKILL') host.children[0].stdout.end();
  };
  let outcome;
  const running = runCommand(run, 'adb', 'adb', ['logcat', '-d'], { timeout: 1000, forceMs: 5000, host })
    .then(() => assert.fail('the command did not end within its limit'), error => { outcome = { error, at: timers.now() }; });
  await timers.tick(0);
  const child = host.children[0];
  child.stdout.write('partial');
  await timers.tick(400);
  exitHolding(child);
  await drained();
  await timers.tick(599);
  await drained();
  assert.equal(outcome, undefined, 'the exit starts no fresh limit');
  assert.deepEqual(host.kills, []);
  await timers.tick(1);
  await drained();
  assert.deepEqual(host.kills, [[-1000, 'SIGKILL', 1000]], 'the group outlives its leader and is stopped');
  await running;
  assertSame(outcome, { at: 1000, error: anInstanceOf(CommandFailed, { code: 0, signal: null, stdout: 'partial', stderr: '',
    cut: 'timeout', cause: anInstanceOf(TimedOut, { what: 'adb', ms: 1000 }), io: undefined }) });
  await drained();
  assert.deepEqual(works.open(), []);
  assert.deepEqual(notes, []);
});

test('a caller\'s signal covers the output too: an abort after the exit stops the group at once', async () => {
  const drained = drainer();
  const { run, host, timers } = setup();
  host.kill = (pid, signal) => {
    host.kills.push([pid, signal, timers.now()]);
    if (signal === 'SIGKILL') host.children[0].stdout.end();
  };
  const controller = new AbortController();
  const reason = new Interrupted('SIGINT');
  let outcome;
  const running = runCommand(run, 'git', 'git', ['status'], { signal: controller.signal, forceMs: 5000, host })
    .then(() => assert.fail('the command was interrupted'), error => { outcome = error; });
  await timers.tick(0);
  host.children[0].stdout.write('On branch');
  exitHolding(host.children[0]);
  await timers.tick(10_000);
  assert.deepEqual(host.kills, []);
  controller.abort(reason);
  await drained();
  assert.deepEqual(host.kills, [[-1000, 'SIGKILL', 10_000]]);
  await running;
  assertSame(outcome, anInstanceOf(CommandFailed, { code: 0, stdout: 'On branch', cut: 'signal', cause: reason, io: undefined }));
});

test('without a limit or a signal, a command waits for its output as long as it needs, named while it is open', async () => {
  const drained = drainer();
  const { run, host, timers, works } = setup();
  let ended = false;
  const running = runCommand(run, 'gradle', 'gradle', ['assemble'], { host, forceMs: 1000 })
    .finally(() => { ended = true; });
  await timers.tick(0);
  const child = host.children[0];
  exitHolding(child);
  await drained();
  await timers.tick(60 * 60_000);
  await drained();
  assert.equal(ended, false);
  assert.deepEqual(host.kills, []);
  assert.deepEqual(works.open().map(({ name }) => name), ['output of gradle']);
  child.stdout.end('BUILD SUCCESSFUL');
  assert.deepEqual(await running, { stdout: 'BUILD SUCCESSFUL', stderr: '' });
  await drained();
  assert.deepEqual(works.open(), []);
});

test('output the cut does not release is let go after the cleanup grace: the held output is the one failure, its destroyed pipe is not a second', async () => {
  const drained = drainer();
  const { run, host, timers, works } = setup();
  let outcome;
  const running = runCommand(run, 'adb', 'adb', ['shell'], { timeout: 1000, forceMs: 1000, host })
    .then(() => assert.fail('the command did not end within its limit'), error => { outcome = { error, at: timers.now() }; });
  await timers.tick(0);
  const child = host.children[0];
  await timers.tick(400);
  exitHolding(child);
  await drained();
  await timers.tick(600);
  await drained();
  assert.deepEqual(host.kills, [[-1000, 'SIGKILL']]);
  await timers.tick(999);
  await drained();
  assert.equal(outcome, undefined, 'the cleanup has its grace');
  await timers.tick(1);
  await running;
  assertSame(outcome, { at: 2000, error: anInstanceOf(CommandFailed, { code: 0, cut: 'timeout',
    cause: anInstanceOf(TimedOut, { what: 'adb', ms: 1000 }), io: anInstanceOf(TimedOut, { what: 'output of adb', ms: 1000 }) }) });
  assert(child.stdout.destroyed);
  await drained();
  assert.deepEqual(works.open(), [], 'the destroyed pipe settles the output wait');
});

test('a cut\'s cleanup has one grace: the time its child takes to exit comes out of the output\'s wait', async () => {
  const drained = drainer();
  const { run, host, timers } = setup();
  let outcome;
  const running = runCommand(run, 'adb', 'adb', ['shell'], { timeout: 1000, forceMs: 1000, host })
    .then(() => assert.fail('the command did not end within its limit'), error => { outcome = { error, at: timers.now() }; });
  await timers.tick(0);
  const child = host.children[0];
  child.stderr.end();
  await timers.tick(1000);
  await drained();
  assert.deepEqual(host.kills, [[-1000, 'SIGKILL']]);
  // The leader exits 600 ms into the grace; a descendant still holds stdout.
  await timers.tick(600);
  child.exitCode = null; child.signalCode = 'SIGKILL';
  child.emit('exit', null, 'SIGKILL');
  await drained();
  await timers.tick(399);
  await drained();
  assert.equal(outcome, undefined);
  await timers.tick(1);
  await drained();
  assertSame(outcome, { at: 2000, error: anInstanceOf(CommandFailed, { cut: 'timeout', signal: 'SIGKILL',
    io: anInstanceOf(TimedOut, { what: 'output of adb', ms: 1000 }) }) });
  await running;
});

test('on Windows a cut\'s force and its wait for the exit share the one cleanup grace', async () => {
  const drained = drainer();
  const calls = [];
  const { run, host, timers, notes } = setup({ platform: 'win32', spawnSync: (command, args, options) => {
    calls.push([command, options.timeout]);
    // taskkill takes 600 ms of the grace and the child survives it.
    timers.stepClock(600);
    return { status: 0 };
  } });
  host.kill = () => true;
  let outcome;
  const running = runCommand(run, 'adb', 'adb.exe', ['logcat'], { timeout: 1000, forceMs: 1000, host })
    .then(() => assert.fail('the command did not end within its limit'), error => { outcome = { error, at: timers.now() }; });
  await timers.tick(0);
  await timers.tick(1000);
  await drained();
  assert.deepEqual(calls, [['taskkill', 1000]]);
  await timers.tick(399);
  await drained();
  assert.equal(outcome, undefined);
  await timers.tick(1);
  await drained();
  // The stop gives up at the end of the one grace, and the command fails for its cut.
  assertSame(outcome, { at: 2000, error: anInstanceOf(CommandFailed, { cut: 'timeout' }) });
  assertSame(notes, [{ phase: 'stop', name: 'adb', error: anInstanceOf(StopFailed, { what: 'adb' }) }]);
  await running;
});

test('on Windows a cut after the child exited cannot reach its tree: no taskkill on the exited pid, and the held output fails after the grace', async () => {
  const drained = drainer();
  const calls = [];
  const { run, host, timers, notes } = setup({ platform: 'win32', spawnSync: (command, args) => { calls.push([command, ...args]); return { status: 0 }; } });
  let outcome;
  const running = runCommand(run, 'npm pack', 'npm.cmd pack --json', [], { shell: true, timeout: 1000, forceMs: 1000, host })
    .then(() => assert.fail('the command did not end within its limit'), error => { outcome = { error, at: timers.now() }; });
  await timers.tick(0);
  await timers.tick(400);
  exitHolding(host.children[0]);
  await drained();
  await timers.tick(600);
  await drained();
  await timers.tick(1000);
  await drained();
  assert.notEqual(outcome, undefined, 'the command fails at the end of its cleanup grace');
  await running;
  assert.deepEqual(calls, [], 'an exited child\'s pid no longer names its tree');
  assertSame(notes, [], 'no stop is claimed or failed: the held output is the outcome');
  assertSame(outcome, { at: 2000, error: anInstanceOf(CommandFailed, { code: 0, cut: 'timeout',
    cause: anInstanceOf(TimedOut, { what: 'npm pack', ms: 1000 }), io: anInstanceOf(TimedOut, { what: 'output of npm pack', ms: 1000 }) }) });
});

test('a pipe that closes before its end fails the command at once as incomplete output, and nothing stays registered', async () => {
  const drained = drainer();
  const { run, host, timers, works } = setup();
  const running = runCommand(run, 'adb shell', 'adb', ['shell'], { host, forceMs: 1000 });
  const rejected = assert.rejects(running, sameAs(anInstanceOf(CommandFailed, { code: 0, cut: undefined,
    io: anInstanceOf(OutputIncomplete, { what: 'adb shell', stream: 'stdout' }) })));
  await timers.tick(0);
  const child = host.children[0];
  child.exitCode = 0;
  child.emit('exit', 0, null);
  child.stdout.destroy();
  child.stderr.end();
  await rejected;
  await drained();
  assert.deepEqual(works.open(), []);
  assert.equal(timers.pending, 0);
});

test('a pipe that fails is the command\'s input or output failure, at once, and nothing stays registered', async () => {
  const drained = drainer();
  const { run, host, timers, works } = setup();
  const broken = coded('EIO');
  const running = runCommand(run, 'adb shell', 'adb', ['shell'], { host, forceMs: 1000 });
  const rejected = assert.rejects(running, sameAs(anInstanceOf(CommandFailed, { code: 0, cut: undefined, io: broken })));
  await timers.tick(0);
  const child = host.children[0];
  child.exitCode = 0;
  child.emit('exit', 0, null);
  child.stdout.destroy(broken);
  child.stderr.end();
  await rejected;
  await drained();
  assert.deepEqual(works.open(), []);
});

test('a command ended on its own only by its own exit code, with no cut and no input or output failure', () => {
  const failed = fields => new CommandFailed('adb', { signal: null, stdout: '', stderr: '', ...fields });
  assert.equal(exitedOnItsOwn(failed({ code: 1 })), true);
  assert.equal(exitedOnItsOwn(failed({ code: 1, io: coded('EPIPE') })), false);
  assert.equal(exitedOnItsOwn(failed({ code: null, signal: 'SIGKILL', cut: 'timeout' })), false);
  assert.equal(exitedOnItsOwn(Object.assign(new Error('spawn adb ENOENT'), { code: 'ENOENT' })), false);
});

test('a shell command takes a fixed string and no arguments', async () => {
  const { run, host } = setup();
  await assert.rejects(runCommand(run, 'npm pack', 'npm pack --json', ['--extra'], { shell: true, timeout: 1000, host }),
    sameAs(anInstanceOf(TypeError)));
});

test('a real detached child is stopped through its group', { skip: process.platform === 'win32' }, async (t) => {
  const child = await cleanupScope(t).spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { timeout: 30_000, stdio: 'ignore' });
  const note = failure => assert.fail(failure.error);
  const works = trackedWorks({ note, clock: realClock });
  const exited = new Promise(resolve => { child.once('exit', resolve); });
  // The child's exit, registered once as spawnTracked registers it.
  const tracked = { child, pid: child.pid, exited, exit: works.start('exit of sleeper', () => exited) };
  const outcome = await stopTree({ clock: realClock, note, leaks: [], start: works.start, track: works.track }, 'sleeper', tracked,
    { graceMs: 0, forceMs: 5000 });
  assertSame(outcome, { requested: 'none', graceful: false, forced: 'sent', exited: true });
});

// The stop of a cut command is its own outcome: a stop that fails is noted to
// the run at once, so no retry of the command and no caller that handles its
// failure can hide it, and the command fails with only its own outcome.
for (const [cut, start] of [
  ['timeout', (run, host) => ({ running: runCommand(run, 'adb', 'adb', ['shell'], { timeout: 1000, host, forceMs: 500 }), cutAt: 1000 })],
  ['signal', (run, host) => {
    const controller = new AbortController();
    const reason = new Interrupted('SIGINT');
    return { running: runCommand(run, 'adb', 'adb', ['shell'], { signal: controller.signal, host, forceMs: 500 }), reason,
      interrupt: () => { controller.abort(reason); } };
  }],
]) {
  test(`a command cut by its ${cut} whose stop fails notes that stop at once and fails with its own outcome`, async () => {
    const drained = drainer();
    const { run, host, timers, notes } = setup({ kill: () => { throw coded('EPERM'); } });
    const { running, reason, interrupt } = start(run, host);
    let outcome;
    const settled = running.then(() => assert.fail('the command was cut'), error => { outcome = error; });
    await drained();
    if (interrupt) interrupt(); else await timers.tick(1000);
    await drained();
    await timers.tick(500);
    await settled;
    assertSame(notes, [{ phase: 'stop', name: 'adb', error: anInstanceOf(StopFailed, { what: 'adb' }) }],
      'the stop is noted once, before the command fails');
    assertSame(outcome, anInstanceOf(CommandFailed, { what: 'adb', code: null, cut,
      cause: reason ?? anInstanceOf(TimedOut, { what: 'adb', ms: 1000 }) }));
    assert.equal('stop' in outcome, false, 'the stop no longer travels on the command\'s failure');
  });
}

test('a command\'s exit is registered once, and its cut and its stop\'s waits join it', async () => {
  const { run, host, timers, started } = setup();
  host.kill = (pid, signal) => { if (signal === 'SIGKILL') host.children[0].finish(null, 'SIGKILL'); };
  const running = runCommand(run, 'adb', 'adb', ['shell'], { timeout: 1000, host }).then(() => assert.fail('cut'), error => error);
  await timers.tick(0);
  await timers.tick(1000);
  assertSame(await running, anInstanceOf(CommandFailed, { cut: 'timeout' }));
  assert.deepEqual(started.filter(name => name === 'exit of adb'), ['exit of adb']);
});

test('a command run with encoding "buffer" keeps its output as Buffers, also on its failure', async () => {
  const { run, host, timers } = setup();
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff]);
  const running = runCommand(run, 'adb screencap', 'adb', ['exec-out', 'screencap', '-p'], { timeout: 60_000, host, encoding: 'buffer' });
  await timers.tick(0);
  host.children[0].stdout.write(png);
  host.children[0].finish(0);
  const { stdout, stderr } = await running;
  assert.ok(Buffer.isBuffer(stdout) && Buffer.isBuffer(stderr));
  assert.deepEqual(stdout, png);
  const failing = runCommand(run, 'adb screencap', 'adb', ['exec-out', 'screencap', '-p'], { timeout: 60_000, host, encoding: 'buffer' });
  await timers.tick(0);
  host.children[1].stderr.write(Buffer.from('no device'));
  host.children[1].finish(1);
  const error = await failing.then(() => assert.fail('it failed'), failure => failure);
  assert.ok(Buffer.isBuffer(error.stdout) && Buffer.isBuffer(error.stderr));
  assert.equal(error.stderr.toString(), 'no device');
});
