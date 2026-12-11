// Process stop in the harness (tests/simulation/process-tree.mjs): request, a
// bounded wait for the direct child, force, a bounded wait, and one outcome in
// the run's stop ledger (C5). Driven through a fake host; one real detached
// child pins the POSIX group path.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { createRun } from './simulation/scope.mjs';
import { run as runCommand, spawnTracked, stop, stopPid } from './simulation/process-tree.mjs';
import { anInstanceOf, sameAs } from './support/same.ts';
import { fakeTimers } from './support/timers.ts';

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
      child.command = command; child.args = args; child.options = options;
      children.push(child);
      queueMicrotask(() => child.emit('spawn'));
      return child;
    },
    kill: (pid, signal) => { kills.push([pid, signal]); return kill(pid, signal); },
  };
}
const setup = (hostOptions) => {
  const timers = fakeTimers();
  const run = createRun({ timers, process: new EventEmitter() });
  return { timers, run, host: fakeHost(hostOptions) };
};

test('a POSIX child is spawned in its own group and registered for the leak check', async () => {
  const { run, host } = setup();
  const tracked = await spawnTracked(run, 'daemon', 'paseo', ['daemon', 'run'], { host });
  assert.equal(host.children[0].options.detached, true);
  assert.equal(tracked.pid, 1000);
  run.removeSignalHandlers();
});

test('a failed request is a failure even when force then stops the child (C5)', async () => {
  const { run, host, timers } = setup({ kill: (pid, signal) => { if (signal === 'SIGKILL') host.children[0].finish(null, 'SIGKILL'); } });
  const tracked = await spawnTracked(run, 'daemon', 'paseo', [], { host });
  const refused = new Error('stop command failed');
  const stopping = stop(run, 'daemon', tracked, { request: async () => { throw refused; }, graceMs: 100, host, timers });
  await timers.jump(100);
  const outcome = await stopping;
  assert.equal(outcome.requested, refused);
  assert.equal(outcome.forced, 'ok');
  assert.equal(outcome.exited, true);
  assert.deepEqual(run.stops.map(entry => entry.name), ['daemon']);
  assert(run.failures.some(failure => failure.phase === 'stop' && failure.error === refused));
  run.removeSignalHandlers();
});

test('a failed force is a failure even when the child then exits (C5)', async () => {
  const denied = coded('EPERM');
  const { run, host, timers } = setup({ kill: (pid, signal) => { if (signal === 'SIGKILL') throw denied; } });
  const tracked = await spawnTracked(run, 'app', 'app', [], { host });
  const stopping = stop(run, 'app', tracked, { request: null, graceMs: 0, forceMs: 1000, host, timers });
  await timers.tick(0);
  host.children[0].finish(0);
  const outcome = await stopping;
  assert.equal(outcome.forced, denied);
  assert.equal(outcome.exited, true);
  assert(run.failures.some(failure => failure.error === denied));
  run.removeSignalHandlers();
});

test('a child not observed exited after force is a failure, and its handle is let go (C5, D29-06)', async () => {
  const { run, host, timers } = setup();
  const tracked = await spawnTracked(run, 'emulator', 'emulator', [], { host });
  const stopping = stop(run, 'emulator', tracked, { request: null, graceMs: 0, forceMs: 1000, host, timers });
  await timers.jump(1000);
  const outcome = await stopping;
  assert.equal(outcome.exited, false);
  assert.equal(host.children[0].unrefs, 1);
  assert(run.failures.some(failure => failure.phase === 'stop' && failure.name === 'emulator'));
  run.removeSignalHandlers();
});

test('a POSIX group already gone counts as forced', async () => {
  const { run, host, timers } = setup({ kill: (pid, signal) => { if (signal === 'SIGKILL') throw coded('ESRCH'); } });
  const tracked = await spawnTracked(run, 'daemon', 'paseo', [], { host });
  host.children[0].finish(0);
  const outcome = await stop(run, 'daemon', tracked, { request: null, graceMs: 0, host, timers });
  assert.equal(outcome.graceful, true);
  assert.equal(outcome.exited, true);
  assert.deepEqual(run.failures, []);
  run.removeSignalHandlers();
});

test('Windows force runs taskkill on the tree while the child is unexited, and a failing taskkill on a live child is a failure', async () => {
  const calls = [];
  const { run, host, timers } = setup({ platform: 'win32',
    spawnSync: (command, args) => { calls.push([command, ...args]); return { status: 1, stderr: 'Access is denied.' }; } });
  host.kill = (pid, signal) => { if (signal === 0) return true; throw coded('EPERM'); };
  const tracked = await spawnTracked(run, 'app', 'Paseo.exe', [], { host });
  const stopping = stop(run, 'app', tracked, { request: null, graceMs: 0, forceMs: 1000, host, timers });
  await timers.jump(1000);
  const outcome = await stopping;
  assert.deepEqual(calls.map(call => call.slice(1)), [['/pid', '1000', '/T', '/F']]);
  assert(outcome.forced instanceof Error);
  assert.equal(outcome.exited, false);
  run.removeSignalHandlers();
});

test('stopPid treats EPERM as alive, and forces only when the identity still holds', async () => {
  const { run, timers } = setup();
  const kills = [];
  const host = { platform: 'linux', kill: (pid, signal) => { kills.push(signal); if (signal === 0) throw coded('EPERM'); } };
  const stopping = stopPid(run, 'desktop daemon', 4242, { request: null, graceMs: 100, forceMs: 100, verify: async () => false, host, timers });
  await timers.jump(200);
  const outcome = await stopping;
  assert.equal(outcome.forced, 'skipped');
  assert.equal(outcome.exited, false);
  assert(!kills.includes('SIGKILL'), 'a pid whose identity no longer holds is never killed');
  assert(run.stops.some(entry => entry.name === 'desktop daemon'));
  assert(run.failures.some(failure => failure.name === 'desktop daemon'));
  run.removeSignalHandlers();
});

test('a command whose stdin fails fails, even when it exits 0', async () => {
  const { run, host, timers } = setup();
  const running = runCommand(run, 'avdmanager', 'avdmanager', ['create', 'avd'], { input: 'no\n', timeout: 60_000, host, timers });
  await timers.tick(0);
  const child = host.children[0];
  child.stdin.destroy(coded('EPIPE'));
  child.finish(0);
  await assert.rejects(running, sameAs(anInstanceOf(Error, { code: 0, cause: anInstanceOf(Error, { code: 'EPIPE' }) })));
  run.removeSignalHandlers();
});

test('a command that times out is stopped, and the stop is in the ledger', async () => {
  const { run, host, timers } = setup({ kill: (pid, signal) => { if (signal === 'SIGKILL') host.children[0].finish(null, 'SIGKILL'); } });
  const running = runCommand(run, 'adb', 'adb', ['shell', 'getprop'], { timeout: 1000, host, timers });
  await timers.jump(1000);
  await assert.rejects(running, sameAs(anInstanceOf(Error, { timedOut: true })));
  assert(run.stops.some(entry => entry.name === 'adb' && entry.outcome.exited));
  run.removeSignalHandlers();
});

test('a shell command takes a fixed string and no arguments', async () => {
  const { run, host } = setup();
  await assert.rejects(runCommand(run, 'npm pack', 'npm pack --json', ['--extra'], { shell: true, timeout: 1000, host }),
    sameAs(anInstanceOf(TypeError)));
  run.removeSignalHandlers();
});

test('a real detached child is stopped through its group', { skip: process.platform === 'win32' }, async () => {
  const run = createRun({ process: new EventEmitter() });
  const tracked = await spawnTracked(run, 'sleeper', process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {});
  const outcome = await stop(run, 'sleeper', tracked, { request: null, graceMs: 0, forceMs: 5000 });
  assert.equal(outcome.exited, true);
  assert.deepEqual(run.failures, []);
  run.removeSignalHandlers();
});
