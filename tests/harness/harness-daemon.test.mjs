// The daemon module (tests/simulation/daemon.mjs, Table A of the run's design):
// one start reads the listening lines its daemon writes after the start's
// offset, registers each port at once, probes the newest, and is ready only
// when the newest line accepted and nothing newer was written. Every process a
// start launches is owned from its spawn until a stop of it succeeds, and each
// stop attempt is one evidence entry. Driven by a fake adapter that writes the
// log, a scripted probe, fake processes and a fake clock.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { DAEMON_POLL_MS, DRAIN_SCAN_MS, DaemonNotReady, DaemonUnowned, daemonOwner, listeningPort, logFiles, readRange } from '../simulation/daemon.mjs';
import { waitAll } from '../../shared/wait-all.ts';
import { StopFailed } from '../simulation/process-tree.mjs';
import { Interrupted, TimedOut } from '../simulation/scope.mjs';
import { drainer } from '../support/drained.ts';
import { held } from '../support/gate.ts';
import { anInstanceOf, assertSame, sameAs } from '../support/same.ts';
import { cleanupScope } from '../support/scope.ts';
import { fakeHarnessClock } from '../support/timers.ts';
import { MINUTE_MS } from '../../shared/units.ts';
import { trackedWorks } from '../support/tracked.ts';

function fakeChild(pid) {
  const child = new EventEmitter();
  Object.assign(child, { pid, exitCode: null, signalCode: null, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
  child.finish = (code, signal = null) => {
    child.exitCode = code; child.signalCode = signal;
    child.emit('exit', code, signal);
  };
  return child;
}
// A host whose spawn hands back fake children (`fail` makes the next spawn
// fail), and which records whether the leak check could see a child before
// its spawn event.
function fakeHost(run) {
  const children = [];
  const host = {
    children, platform: 'linux', leaksAtSpawnEvent: [],
    fail: null,
    spawn: () => {
      const failure = host.fail;
      host.fail = null;
      const child = fakeChild(failure ? undefined : 2000 + children.length);
      children.push(child);
      queueMicrotask(() => {
        if (failure) { child.emit('error', failure); return; }
        host.leaksAtSpawnEvent.push(run.leaks.length);
        child.emit('spawn');
      });
      return child;
    },
    kill: () => {},
  };
  return host;
}

// A log in memory, written by the test and read by the module through its
// files seam as the real file system would serve it.
function memoryFiles() {
  const contents = new Map();
  const files = {
    // A size the test holds back, to stall the read of where a log starts.
    stalled: null,
    append(path, text) { contents.set(path, Buffer.concat([contents.get(path) ?? Buffer.alloc(0), Buffer.from(text)])); },
    // Empties the file, as a launch that opens its log for writing does.
    truncate(path) { contents.set(path, Buffer.alloc(0)); },
    size: async path => (files.stalled ? files.stalled : contents.get(path)?.length ?? 0),
    read: async (path, from) => (contents.get(path) ?? Buffer.alloc(0)).subarray(from),
  };
  return files;
}
// A promise's outcome as it settles, for a test that moves time between.
function watch(promise) {
  const seen = { settled: false };
  promise.then(value => Object.assign(seen, { settled: true, value }), error => Object.assign(seen, { settled: true, error }));
  return seen;
}
const listening = port => `${JSON.stringify({ level: 30, module: 'bootstrap', host: '127.0.0.1', port, msg: `Server listening on http://127.0.0.1:${port}` })}\n`;

// One owner on a run stand-in: the run's signal, clock, leak list, evidence and
// the owner of its works; the scope's releases are kept for the test to run.
async function setup(t) {
  const cleanup = cleanupScope(t);
  const drained = drainer();
  const clock = fakeHarnessClock();
  const notes = [];
  const note = failure => { notes.push(failure); };
  const works = trackedWorks({ note, clock });
  const controller = new AbortController();
  const run = { signal: controller.signal, clock, note, leaks: [], start: works.start, track: works.track,
    port(port, what) { run.leaks.push({ port, what }); },
    evidence: { daemonStarts: [], daemonStops: [], diagnostics: [], approvals: [] } };
  const releases = [];
  const scope = { run, signal: run.signal, add: (name, release) => { releases.push({ name, release }); } };
  // What the probe answers for each port: 'accept', 'refuse' (the default) or an error.
  const answers = new Map();
  const probed = [];
  const probe = async port => {
    probed.push(port);
    const answer = answers.get(port);
    if (answer instanceof Error) throw answer;
    return answer === 'accept' ? true : null;
  };
  const files = memoryFiles();
  const owner = daemonOwner(scope, { probe, files });
  const log = '/logs/daemon.log';
  const host = fakeHost(run);
  const stops = [];
  // A process stop that ends the fake child, recording what it was asked.
  const ending = name => (tracked, how) => {
    stops.push([name, how]);
    tracked.child.finish(0);
    return { exited: true };
  };
  // An adapter that spawns one critical fake daemon, as the spawned adapter does;
  // its log is shared, so its new lines start where the log ends before launch.
  const adapter = (extra = {}) => ({ name: 'fake', log, logOrigin: () => files.size(log),
    launch: ctx => ctx.spawn('fake daemon', 'paseo', ['daemon', 'run'], { host }, { critical: true, stop: ending('fake daemon') }),
    ...extra });
  return {
    cleanup, clock, run, notes, works, controller, releases, answers, probed, owner, log, host, stops, ending, adapter, files,
    drained,
    // The daemon writes to its log.
    write: async text => { files.append(log, text); },
    // An owner of its own on the same run, with another probe.
    ownerProbing: probing => daemonOwner(scope, { probe: probing, files }),
    // Polls of fake time, each on a later turn.
    async step(polls = 1) {
      for (let i = 0; i < polls; i++) {
        await clock.tick(DAEMON_POLL_MS);
        await drained();
      }
    },
  };
}

test('a listening line is read whole: JSON with the bound port, anything else is not one', () => {
  assert.equal(listeningPort(listening(41234).trimEnd()), 41234);
  assert.equal(listeningPort('{"msg":"Server listening on /tmp/paseo.sock"}'), null);
  assert.equal(listeningPort('{"msg":"Bootstrap complete, ready to start listening"}'), null);
  assert.equal(listeningPort('paseo: starting'), null);
  assert.equal(listeningPort('{"msg":"Server listening on http://127.0.0.1:4'), null);
});

test('S1: a start on an interrupted run rejects with the interrupt and launches nothing', async (t) => {
  const f = await setup(t);
  const interrupt = new Interrupted('SIGINT');
  f.controller.abort(interrupt);
  let launched = false;
  await assert.rejects(f.owner.start(f.adapter({ launch: () => { launched = true; } }), { readyMs: 10_000 }), sameAs(interrupt));
  assert.equal(launched, false);
  assertSame(f.run.evidence.daemonStarts, []);
});

test('S2, S7, S8, S13: the newest line of this start that accepts is the target; a section before the start is not read', async (t) => {
  const f = await setup(t);
  f.files.append(f.log, listening(40001));
  f.answers.set(40001, 'accept').set(40002, 'accept');
  const starting = watch(f.owner.start(f.adapter({ launch: async ctx => {
    await f.adapter().launch(ctx);
    await f.write(listening(40002));
  } }), { readyMs: 10_000 }));
  await f.drained();
  assert.equal(starting.settled, true, 'ready on the first read once the line accepted');
  assert.equal(starting.value.target, '127.0.0.1:40002');
  assert.equal(starting.value.port, 40002);
  assertSame(f.run.leaks.filter(target => 'port' in target), [{ port: 40002, what: 'daemon start 1' }]);
  assertSame(f.probed, [40002]);
  assertSame(f.run.evidence.daemonStarts, [{ start: 1, adapter: 'fake', lines: [{ seq: 1, port: 40002 }], accepted: 1,
    adapterReady: false, superseded: [], replacedAfterReady: [], unadopted: [], target: '127.0.0.1:40002' }]);
});

test('S3: the daemon process is owned and its leak target registered before its spawn event', async (t) => {
  const f = await setup(t);
  f.answers.set(40011, 'accept');
  const starting = f.owner.start(f.adapter({ launch: async ctx => {
    await f.adapter().launch(ctx);
    await f.write(listening(40011));
  } }), { readyMs: 10_000 });
  await f.drained();
  await starting;
  assertSame(f.host.leaksAtSpawnEvent, [1]);
  assertSame(f.run.leaks[0], { group: { pid: 2000 } });
});

test('S9 then S8: a port that refuses is polled again until it accepts', async (t) => {
  const f = await setup(t);
  const starting = watch(f.owner.start(f.adapter({ launch: async ctx => {
    await f.adapter().launch(ctx);
    await f.write(listening(40021));
  } }), { readyMs: 10_000 }));
  await f.drained();
  await f.step(2);
  assert.equal(starting.settled, false);
  f.answers.set(40021, 'accept');
  await f.step();
  assert.equal(starting.value.target, '127.0.0.1:40021');
  assertSame(f.probed, [40021, 40021, 40021, 40021]);
});

test('A refuses, then B is logged and accepts: B is the target, and both ports are registered', async (t) => {
  const f = await setup(t);
  f.answers.set(40032, 'accept');
  const starting = watch(f.owner.start(f.adapter({ launch: async ctx => {
    await f.adapter().launch(ctx);
    await f.write(listening(40031));
  } }), { readyMs: 10_000 }));
  await f.drained();
  await f.write(listening(40032));
  await f.step();
  assert.equal(starting.value.target, '127.0.0.1:40032');
  assertSame(f.run.leaks.filter(target => 'port' in target), [{ port: 40031, what: 'daemon start 1' }, { port: 40032, what: 'daemon start 1' }]);
});

test('S7: a line split across two writes is read once it is whole', async (t) => {
  const f = await setup(t);
  f.answers.set(40041, 'accept');
  const line = listening(40041);
  const starting = watch(f.owner.start(f.adapter({ launch: async ctx => {
    await f.adapter().launch(ctx);
    await f.write(line.slice(0, 30));
  } }), { readyMs: 10_000 }));
  await f.drained();
  await f.step();
  assert.equal(starting.settled, false);
  assertSame(f.probed, []);
  await f.write(line.slice(30));
  await f.step();
  assert.equal(starting.value.target, '127.0.0.1:40041');
});

test('S13: a newer line seen by the last read wins over one that already accepted', async (t) => {
  const f = await setup(t);
  f.answers.set(40051, 'accept').set(40052, 'accept');
  const owner = f.ownerProbing(async port => {
    f.probed.push(port);
    // While the first port is probed the daemon is replaced and logs again.
    if (port === 40051) await f.write(listening(40052));
    return true;
  });
  const starting = watch(owner.start(f.adapter({ launch: async ctx => {
    await f.adapter().launch(ctx);
    await f.write(listening(40051));
  } }), { readyMs: 10_000 }));
  await f.drained();
  await f.step();
  assert.equal(starting.value.target, '127.0.0.1:40052');
  assertSame(f.run.evidence.daemonStarts[0].lines, [{ seq: 1, port: 40051 }, { seq: 2, port: 40052 }]);
});

test('a probe of an older line that answers after a newer line was read is superseded and changes nothing', async (t) => {
  const f = await setup(t);
  const firstAnswer = held(f.cleanup);
  const owner = f.ownerProbing(async port => {
    f.probed.push(port);
    return port === 40061 ? firstAnswer.promise : null;
  });
  const starting = watch(owner.start(f.adapter({ launch: async ctx => {
    await f.adapter().launch(ctx);
    await f.write(listening(40061));
  } }), { readyMs: 1000 }));
  await f.drained();
  // The second line is logged while the first is still being probed.
  await f.write(listening(40062));
  firstAnswer.resolve(true);
  await f.drained();
  await f.step(8);
  assert.equal(starting.settled, true);
  assert.ok(starting.error instanceof DaemonNotReady);
  const record = f.run.evidence.daemonStarts[0];
  assertSame(record.superseded, [1]);
  assert.equal(record.accepted, null);
});

test('S10: a probe that fails another way fails the start, after the process is stopped', async (t) => {
  const f = await setup(t);
  const broken = new Error('TLS answered');
  f.answers.set(40071, broken);
  const starting = f.owner.start(f.adapter({ launch: async ctx => {
    await f.adapter().launch(ctx);
    await f.write(listening(40071));
  } }), { readyMs: 10_000 });
  await assert.rejects(starting, sameAs(broken));
  assertSame(f.stops, [['fake daemon', { mode: {}, target: null }]]);
  assertSame(f.run.evidence.daemonStops, [{ start: 1, process: 'fake daemon', attempt: 1, mode: {}, outcome: { exited: true } }]);
  assert.equal(f.run.evidence.daemonStarts[0].error, broken);
});

test('S11: an adapter with its own readiness is ready only once that resolves too', async (t) => {
  const f = await setup(t);
  f.answers.set(40081, 'accept');
  const appReady = held(f.cleanup);
  const starting = watch(f.owner.start(f.adapter({
    launch: async ctx => { await f.adapter().launch(ctx); await f.write(listening(40081)); },
    ready: () => appReady.promise,
  }), { readyMs: 10_000 }));
  await f.drained();
  await f.step(2);
  assert.equal(starting.settled, false);
  appReady.resolve();
  await f.step();
  assert.equal(starting.value.target, '127.0.0.1:40081');
  assert.equal(f.run.evidence.daemonStarts[0].adapterReady, true);
});

test('S12: the adapter\'s readiness failing fails the start with its failure', async (t) => {
  const f = await setup(t);
  const noWindow = new Error('the app window never opened');
  const rejected = assert.rejects(f.owner.start(f.adapter({ ready: async () => { throw noWindow; } }), { readyMs: 10_000 }), sameAs(noWindow));
  await f.drained();
  await f.step();
  await rejected;
});

test('S14: the critical process exiting fails the start as not ready, exited', async (t) => {
  const f = await setup(t);
  const starting = watch(f.owner.start(f.adapter(), { readyMs: 10_000 }));
  await f.drained();
  f.host.children[0].finish(1);
  await f.step();
  assert.ok(starting.error instanceof DaemonNotReady);
  assertSame(starting.error, anInstanceOf(DaemonNotReady, { reason: 'exited', lines: [], accepted: null, adapterReady: false }));
});

test('S15: at the deadline the start fails as not ready with what it saw, and both ports stay registered', async (t) => {
  const f = await setup(t);
  f.answers.set(40091, 'accept');
  const starting = watch(f.owner.start(f.adapter({
    launch: async ctx => { await f.adapter().launch(ctx); await f.write(listening(40091)); },
    // The app never says it is ready; it ends when the start does.
    ready: signal => new Promise((resolve, reject) => { signal.addEventListener('abort', () => reject(signal.reason), { once: true }); }),
  }), { readyMs: 1000 }));
  await f.drained();
  // A accepted, then B appears and never answers.
  await f.write(listening(40092));
  await f.step(7);
  assert.equal(starting.settled, true);
  assertSame(starting.error, anInstanceOf(DaemonNotReady, { reason: 'deadline',
    lines: [{ seq: 1, port: 40091 }, { seq: 2, port: 40092 }], accepted: 1, adapterReady: false }));
  assertSame(f.run.leaks.filter(target => 'port' in target), [{ port: 40091, what: 'daemon start 1' }, { port: 40092, what: 'daemon start 1' }]);
  assertSame(f.stops.map(([name]) => name), ['fake daemon']);
});

test('S16: an interrupt while waiting fails the start with the interrupt, after the stop', async (t) => {
  const f = await setup(t);
  const starting = f.owner.start(f.adapter(), { readyMs: 10_000 });
  await f.drained();
  const interrupt = new Interrupted('SIGTERM');
  f.controller.abort(interrupt);
  await assert.rejects(starting, sameAs(interrupt));
  assertSame(f.stops.map(([name]) => name), ['fake daemon']);
});

test('S4: a spawn that fails owns nothing and is recorded; the launch gets its failure', async (t) => {
  const f = await setup(t);
  const missing = Object.assign(new Error('spawn paseo ENOENT'), { code: 'ENOENT' });
  f.host.fail = missing;
  await assert.rejects(f.owner.start(f.adapter(), { readyMs: 10_000 }), sameAs(missing));
  assertSame(f.run.evidence.daemonStops, [{ start: 1, process: 'fake daemon', spawned: false, error: missing }]);
  assertSame(f.run.leaks, []);
  assertSame(f.stops, []);
});

test('S5, S17: a launch that fails after spawning stops what it spawned and rejects with its own failure', async (t) => {
  const f = await setup(t);
  const broken = new Error('could not write the app settings');
  const starting = f.owner.start(f.adapter({ launch: async ctx => { await f.adapter().launch(ctx); throw broken; } }), { readyMs: 10_000 });
  await assert.rejects(starting, sameAs(broken));
  assertSame(f.stops.map(([name]) => name), ['fake daemon']);
});

test('S17: a failing start runs quit, keeps a stop failure beside its cause, and reads the log one last time', async (t) => {
  const f = await setup(t);
  const stuck = new Error('the daemon would not stop');
  const order = [];
  const starting = watch(f.owner.start(f.adapter({
    launch: ctx => ctx.spawn('fake daemon', 'paseo', [], { host: f.host }, { critical: true, stop: async () => { order.push('stop'); throw stuck; } }),
    quit: async () => { order.push('quit'); await f.write(listening(40101)); },
  }), { readyMs: 1000 }));
  await f.drained();
  await f.step(7);
  await f.drained();
  assert.equal(starting.settled, true);
  assert.ok(starting.error instanceof AggregateError);
  assert.ok(starting.error.errors[0] instanceof DaemonNotReady, 'the cause comes first');
  assert.equal(starting.error.errors[1], stuck);
  assertSame(order, ['quit', 'stop']);
  assertSame(f.run.leaks.filter(target => 'port' in target), [{ port: 40101, what: 'daemon start 1' }], 'a line written while failing is registered');
});

test('S3, S17: once the start is failing, a spawn by the launch still running rejects and starts nothing', async (t) => {
  const f = await setup(t);
  const resumed = held(f.cleanup);
  let spawnLate;
  const starting = watch(f.owner.start(f.adapter({ launch: async ctx => {
    await resumed.promise;
    spawnLate = ctx.spawn('late daemon', 'paseo', [], { host: f.host }, { stop: f.ending('late daemon') });
    await spawnLate;
  } }), { readyMs: 1000 }));
  await f.drained();
  await f.step(7);
  assert.ok(starting.error instanceof DaemonNotReady);
  resumed.resolve();
  await f.drained();
  await assert.rejects(spawnLate, sameAs(starting.error));
  assert.equal(f.host.children.length, 0);
});

test('I1: a stop quits, then stops each process newest first with its mode and target, and records a line after ready', async (t) => {
  const f = await setup(t);
  f.answers.set(40111, 'accept');
  const order = [];
  const starting = f.owner.start(f.adapter({
    launch: async ctx => {
      await ctx.spawn('helper', 'helper', [], { host: f.host }, { stop: f.ending('helper') });
      await f.adapter().launch(ctx);
      await f.write(listening(40111));
    },
    quit: async () => { order.push('quit'); },
  }), { readyMs: 10_000 });
  await f.drained();
  const instance = await starting;
  await f.write(listening(40112));
  await instance.stop({ graceful: true });
  assertSame(order, ['quit']);
  assertSame(f.stops, [['fake daemon', { mode: { graceful: true }, target: '127.0.0.1:40111' }],
    ['helper', { mode: { graceful: true }, target: '127.0.0.1:40111' }]]);
  assertSame(f.run.evidence.daemonStops.map(({ process, attempt }) => [process, attempt]), [['fake daemon', 1], ['helper', 1]]);
  assertSame(f.run.evidence.daemonStarts[0].replacedAfterReady, [40112]);
  assertSame(f.run.leaks.filter(target => 'port' in target), [{ port: 40111, what: 'daemon start 1' }, { port: 40112, what: 'daemon start 1' }]);
});

test('I2: a stop that comes while one is running joins it', async (t) => {
  const f = await setup(t);
  f.answers.set(40121, 'accept');
  const stopping = held(f.cleanup);
  const starting = f.owner.start(f.adapter({ launch: async ctx => {
    await ctx.spawn('fake daemon', 'paseo', [], { host: f.host }, { critical: true, stop: async () => { f.stops.push('stop'); await stopping.promise; return { exited: true }; } });
    await f.write(listening(40121));
  } }), { readyMs: 10_000 });
  await f.drained();
  const instance = await starting;
  const first = instance.stop();
  const second = instance.stop({ abrupt: true });
  stopping.resolve();
  await waitAll([first, second]);
  assertSame(f.stops, ['stop']);
});

test('I4, I5: a failed stop keeps the process owned, and the next stop retries only it as a new attempt', async (t) => {
  const f = await setup(t);
  f.answers.set(40131, 'accept');
  const stuck = new Error('still running');
  let fails = 1;
  const starting = f.owner.start(f.adapter({ launch: async ctx => {
    await ctx.spawn('helper', 'helper', [], { host: f.host }, { stop: f.ending('helper') });
    await ctx.spawn('fake daemon', 'paseo', [], { host: f.host }, { critical: true, stop: async tracked => {
      if (fails-- > 0) throw stuck;
      tracked.child.finish(0);
      return { exited: true };
    } });
    await f.write(listening(40131));
  } }), { readyMs: 10_000 });
  await f.drained();
  const instance = await starting;
  await assert.rejects(instance.stop(), sameAs(stuck));
  await instance.stop();
  assertSame(f.run.evidence.daemonStops.map(({ process, attempt, error }) => [process, attempt, error === stuck]),
    [['fake daemon', 1, true], ['helper', 1, false], ['fake daemon', 2, false]]);
});

test('I6: the owner\'s release stops what is still owned, of every start newest first, and with nothing owned does nothing', async (t) => {
  const f = await setup(t);
  f.answers.set(40141, 'accept');
  const stuck = new Error('still running'), launchFailed = new Error('launch failed');
  let fails = 1;
  // A start that failed with its stop failing, then one that is ready.
  const failing = f.owner.start(f.adapter({ launch: async ctx => {
    await ctx.spawn('first daemon', 'paseo', [], { host: f.host }, { stop: async tracked => {
      if (fails-- > 0) throw stuck;
      tracked.child.finish(0);
      return { exited: true };
    } });
    throw launchFailed;
  } }), { readyMs: 10_000 });
  await assert.rejects(failing, sameAs(anInstanceOf(AggregateError, { errors: [launchFailed, stuck] })));
  const starting = f.owner.start(f.adapter({ launch: async ctx => {
    await f.adapter().launch(ctx);
    await f.write(listening(40141));
  } }), { readyMs: 10_000 });
  await f.drained();
  await starting;
  assertSame(f.releases.map(({ name }) => name), ['daemons']);
  await f.releases[0].release();
  assertSame(f.run.evidence.daemonStops.map(({ start, process, attempt, mode }) => [start, process, attempt, mode]),
    [[1, 'first daemon', 1, {}], [2, 'fake daemon', 1, {}], [1, 'first daemon', 2, {}]]);
  await f.releases[0].release();
  assert.equal(f.run.evidence.daemonStops.length, 3);
});

test('bound: the newest line is ready only once the adapter adopted its daemon; one never adopted is recorded and fails the stop while it accepts', async (t) => {
  const f = await setup(t);
  f.answers.set(40151, 'accept').set(40152, 'accept');
  const offered = [];
  let adoptable = false;
  // The adopted daemon is gone by the time it is stopped.
  const gone = { kill: () => { throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' }); } };
  const starting = watch(f.owner.start(f.adapter({
    launch: async ctx => { await f.adapter().launch(ctx); await f.write(listening(40151)); },
    bound: async (port, ctx) => {
      offered.push(port);
      if (!adoptable) return false;
      ctx.adoptPid('app daemon', 3001, { owned: async () => true, host: gone });
      return true;
    },
  }), { readyMs: 10_000 }));
  await f.drained();
  await f.step();
  assert.equal(starting.settled, false, 'not ready while its daemon is not owned');
  adoptable = true;
  await f.step();
  assert.equal(starting.value.target, '127.0.0.1:40151');
  await f.write(listening(40152));
  adoptable = false;
  await assert.rejects(starting.value.stop(), sameAs(anInstanceOf(DaemonUnowned, { port: 40152 })));
  assertSame(offered, [40151, 40151, 40151, 40152]);
  assertSame(f.run.evidence.daemonStarts[0].unadopted, [40152]);
  assertSame(f.run.evidence.daemonStops.map(({ process }) => process), ['app daemon', 'fake daemon']);
});

// C2': the start's foreground signal reaches the adapter's callbacks while it
// launches and waits; the terminal ones (quit, the wind's bound, stops) run on
// their own limits, without it.
test('C2\': launch and a bound offered while waiting get the start\'s signal; quit and a bound offered by a stop get none', async (t) => {
  const f = await setup(t);
  f.answers.set(40161, 'accept');
  const gone = { kill: () => { throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' }); } };
  const seen = [];
  const starting = f.owner.start(f.adapter({
    launch: async ctx => { seen.push(['launch', ctx.signal]); await f.adapter().launch(ctx); await f.write(listening(40161)); },
    bound: async (port, ctx) => {
      seen.push([`bound ${port}`, ctx.signal]);
      ctx.adoptPid(`app daemon ${port}`, port, { owned: async () => true, host: gone });
      return true;
    },
    quit: async ctx => { seen.push(['quit', ctx.signal]); },
  }), { readyMs: 10_000 });
  await f.drained();
  await f.step();
  const instance = await starting;
  await f.write(listening(40162));
  await instance.stop();
  assertSame(seen.map(([step]) => step), ['launch', 'bound 40161', 'quit', 'bound 40162']);
  const [[, launching], [, waiting], [, quitting], [, winding]] = seen;
  assert.ok(launching instanceof AbortSignal);
  assert.equal(waiting, launching, 'one foreground signal for the start');
  assert.equal(launching.aborted, false, 'a start that became ready does not abort its foreground signal');
  assert.equal(quitting, undefined);
  assert.equal(winding, undefined);
});

test('C2\': a failing start aborts its foreground signal with its cause before its quit, which gets none', async (t) => {
  const f = await setup(t);
  const seen = [];
  const starting = watch(f.owner.start(f.adapter({
    launch: async ctx => { seen.push(['launch', ctx.signal]); await f.adapter().launch(ctx); },
    quit: async ctx => { seen.push(['quit', ctx.signal, seen[0][1]?.aborted]); },
  }), { readyMs: 1000 }));
  await f.drained();
  await f.step(7);
  await f.drained();
  assertSame(starting.error, anInstanceOf(DaemonNotReady, { reason: 'deadline' }));
  const [[, launching], [, quitting, abortedAtQuit]] = seen;
  assert.equal(abortedAtQuit, true, 'the foreground is revoked before the wind');
  assert.equal(launching.reason, starting.error);
  assert.equal(quitting, undefined);
});

// C5': each start has one scanner. A scan reads the new complete lines, then
// offers each unadopted line once; a scan asked for while one runs waits
// behind it. Counts the offers running at once.
const offers = () => {
  const seen = { active: 0, most: 0, offered: [] };
  seen.enter = port => { seen.active += 1; seen.most = Math.max(seen.most, seen.active); seen.offered.push(port); };
  seen.leave = () => { seen.active -= 1; };
  return seen;
};

test('K2, K4: a failing start\'s drain waits behind the open scan, then reads, offers each unadopted line once and probes it', async (t) => {
  const f = await setup(t);
  const firstOffer = held(f.cleanup);
  const seen = offers();
  const starting = watch(f.owner.start(f.adapter({
    launch: async ctx => { await f.adapter().launch(ctx); await f.write(listening(40171)); },
    bound: async port => {
      seen.enter(port);
      try {
        if (seen.offered.length === 1) await firstOffer.promise;
        return false;
      } finally { seen.leave(); }
    },
  }), { readyMs: 1000 }));
  await f.drained();
  await f.step();
  await f.write(listening(40172));
  await f.step(7);
  assert.equal(starting.settled, false, 'the drain is queued behind the open scan');
  assertSame(seen.offered, [40171]);
  firstOffer.resolve();
  await f.drained();
  await f.step();
  assertSame(starting.error, anInstanceOf(DaemonNotReady, { reason: 'deadline' }));
  assert.equal(seen.most, 1, 'no two scans of one start overlap');
  assertSame(seen.offered, [40171, 40171, 40172], 'the drain offers each unadopted line once, in its order');
  assertSame(f.probed, [40171, 40172], 'a failed start probes the lines it never adopted');
  assertSame(f.run.evidence.daemonStarts[0].unadopted, [40171, 40172]);
});

test('S7: a failed start\'s unadopted line that accepts is a daemon it does not own, beside its cause', async (t) => {
  const f = await setup(t);
  f.answers.set(40175, 'accept');
  const starting = watch(f.owner.start(f.adapter({
    launch: async ctx => { await f.adapter().launch(ctx); await f.write(listening(40175)); },
    bound: async () => false,
  }), { readyMs: 1000 }));
  await f.drained();
  await f.step(8);
  await f.drained();
  assertSame(starting.error, anInstanceOf(AggregateError, { errors: [anInstanceOf(DaemonNotReady, { reason: 'deadline' }),
    anInstanceOf(DaemonUnowned, { port: 40175 })] }));
  assertSame(f.run.evidence.daemonStarts[0].unadopted, [40175]);
});

test('K4, K5: a drain still behind the open scan at its limit names it; the scan that ends later still drains, and a late adoption gets its own stop', async (t) => {
  const f = await setup(t);
  const firstOffer = held(f.cleanup);
  const stuck = new Error('not this daemon anymore');
  // A fake pid table where every pid is alive, so each stop asks whose it is.
  const alive = { kill: () => true };
  const seen = offers();
  const starting = watch(f.owner.start(f.adapter({
    launch: async ctx => { await f.adapter().launch(ctx); await f.write(listening(40176)); },
    bound: async (port, ctx) => {
      seen.enter(port);
      try {
        if (seen.offered.length === 1) await firstOffer.promise;
        ctx.adoptPid(`app daemon ${port}`, port, { owned: async () => { throw stuck; }, host: alive });
        return true;
      } finally { seen.leave(); }
    },
  }), { readyMs: 1000 }));
  await f.drained();
  await f.step();
  await f.write(listening(40177));
  await f.step(7);
  await f.clock.tick(DRAIN_SCAN_MS);
  await f.drained();
  assertSame(starting.error, anInstanceOf(AggregateError, { errors: [anInstanceOf(DaemonNotReady, { reason: 'deadline' }),
    anInstanceOf(TimedOut, { ms: DRAIN_SCAN_MS })] }));
  assertSame(f.notes, []);
  firstOffer.resolve();
  await f.drained();
  await f.step();
  assert.equal(seen.most, 1);
  assertSame(seen.offered, [40176, 40177], 'the queued drain offers only the line not adopted yet');
  assertSame(f.run.evidence.daemonStops.filter(({ process }) => process.startsWith('app daemon')).map(({ process, attempt }) => [process, attempt]),
    [['app daemon 40176', 1], ['app daemon 40177', 1]], 'each late adoption is stopped at once');
  assertSame(f.notes.map(({ error }) => error), [anInstanceOf(StopFailed, { what: 'app daemon 40176' }), anInstanceOf(StopFailed, { what: 'app daemon 40177' })],
    'each late stop that fails reaches the owner once');
  await f.drained();
  assertSame(f.works.open(), []);
});

test('I5, I6: the owner\'s release that joins a stop which then fails keeps that failure and makes one more attempt on what is still owned', async (t) => {
  for (const retryFails of [false, true]) {
    const f = await setup(t);
    f.answers.set(40178, 'accept');
    const firstStop = held(f.cleanup);
    const stuck = new Error('still running'), stillStuck = new Error('still running again');
    let attempts = 0;
    const starting = f.owner.start(f.adapter({ launch: async ctx => {
      await ctx.spawn('fake daemon', 'paseo', [], { host: f.host }, { critical: true, stop: async tracked => {
        attempts += 1;
        if (attempts === 1) { await firstStop.promise; throw stuck; }
        if (retryFails) throw stillStuck;
        tracked.child.finish(0);
        return { exited: true };
      } });
      await f.write(listening(40178));
    } }), { readyMs: 10_000 });
    await f.drained();
    const instance = await starting;
    const stopping = instance.stop().then(() => assert.fail('the stop failed'), error => error);
    const releasing = f.releases[0].release().then(() => assert.fail('the release keeps the failure it joined'), error => error);
    await f.drained();
    firstStop.resolve();
    assert.equal(await stopping, stuck);
    assertSame(await releasing, retryFails ? anInstanceOf(AggregateError, { errors: [stuck, stillStuck] }) : stuck);
    assertSame(f.run.evidence.daemonStops.map(({ process, attempt }) => [process, attempt]), [['fake daemon', 1], ['fake daemon', 2]]);
  }
});

test('I5, I6: a release that starts the stop itself and sees it fail makes no second attempt', async (t) => {
  const f = await setup(t);
  f.answers.set(40179, 'accept');
  const stuck = new Error('still running');
  const starting = f.owner.start(f.adapter({ launch: async ctx => {
    await ctx.spawn('fake daemon', 'paseo', [], { host: f.host }, { critical: true, stop: async () => { throw stuck; } });
    await f.write(listening(40179));
  } }), { readyMs: 10_000 });
  await f.drained();
  await starting;
  await assert.rejects(f.releases[0].release(), sameAs(stuck));
  assertSame(f.run.evidence.daemonStops.map(({ process, attempt }) => [process, attempt]), [['fake daemon', 1]]);
});

test('K5: a wind joins the stop a late adoption started during it, so the process has one attempt', async (t) => {
  const f = await setup(t);
  f.answers.set(40181, 'accept');
  const ownership = held(f.cleanup);
  let asked = 0;
  // A fake pid table where every pid is alive, so the stop asks whose it is.
  const alive = { kill: () => true };
  const owned = async () => { asked += 1; await ownership.promise; return false; };
  const starting = f.owner.start(f.adapter({
    launch: async ctx => { await f.adapter().launch(ctx); await f.write(listening(40181)); },
    quit: async ctx => { ctx.adoptPid('late daemon', 4001, { owned, host: alive }); },
  }), { readyMs: 10_000 });
  await f.drained();
  const instance = await starting;
  const stopping = instance.stop();
  await f.drained();
  assert.equal(asked, 1, 'one stop of the late daemon is running');
  ownership.resolve();
  await stopping;
  assert.equal(asked, 1);
  assertSame(f.run.evidence.daemonStops.filter(({ process }) => process === 'late daemon').map(({ attempt }) => attempt), [1]);
});

test('K1, A-I7: a bound that fails for one line still has every later line offered in the same scan, and its failure is kept', async (t) => {
  const f = await setup(t);
  const broken = new Error('the app daemon file could not be read');
  const gone = { kill: () => { throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' }); } };
  const offered = [];
  const starting = watch(f.owner.start(f.adapter({
    launch: async ctx => { await f.adapter().launch(ctx); await f.write(listening(40191) + listening(40192)); },
    bound: async (port, ctx) => {
      offered.push(port);
      if (port === 40191) {
        if (offered.length === 1) throw broken;
        return false;
      }
      ctx.adoptPid(`app daemon ${port}`, port, { owned: async () => true, host: gone });
      return true;
    },
  }), { readyMs: 10_000 }));
  await f.drained();
  await f.step();
  await f.drained();
  assertSame(starting.error, broken);
  assertSame(offered, [40191, 40192, 40191], 'the scan goes on past the failed offer; the drain offers only what is still unadopted');
  assertSame(f.run.evidence.daemonStops.map(({ process }) => process).sort(), ['app daemon 40192', 'fake daemon']);
  assertSame(f.run.evidence.daemonStarts[0].unadopted, [40191]);
});

test('I6, K5: a late adoption whose own stop failed gets one attempt from the owner\'s release', async (t) => {
  const f = await setup(t);
  f.answers.set(40183, 'accept');
  const stuck = new Error('not this daemon anymore');
  let asked = 0;
  // A fake pid table where every pid is alive, so each stop asks whose it is.
  const alive = { kill: () => true };
  const owned = async () => { asked += 1; if (asked === 1) throw stuck; return false; };
  const starting = f.owner.start(f.adapter({
    launch: async ctx => { await f.adapter().launch(ctx); await f.write(listening(40183)); },
    quit: async ctx => { ctx.adoptPid('late daemon', 4003, { owned, host: alive }); },
  }), { readyMs: 10_000 });
  await f.drained();
  const instance = await starting;
  await instance.stop();
  assertSame(f.notes.map(({ error }) => error), [anInstanceOf(StopFailed, { what: 'late daemon' })], 'the own stop\'s failure reaches the owner once');
  await f.releases[0].release();
  assertSame(f.run.evidence.daemonStops.filter(({ process }) => process === 'late daemon').map(({ attempt, error }) => [attempt, error === undefined]),
    [[1, false], [2, true]]);
});

test('the default files seam reads the real log: a missing log is empty, and a read starts at its offset', async (t) => {
  const folder = await cleanupScope(t).folder('compact-daemon-log-');
  const path = join(folder, 'daemon.log');
  assert.equal(await logFiles.size(path), 0);
  assert.equal((await logFiles.read(path, 0)).length, 0);
  await writeFile(path, 'before\nafter\n');
  assert.equal(await logFiles.size(path), 13);
  assert.equal((await logFiles.read(path, 7)).toString('utf8'), 'after\n');
});

test('a log is read up to the end it was asked for, however few bytes each read of the file gives', async () => {
  const text = Buffer.from('한글\nthe last line\n');
  for (const most of [1, 5, text.length]) {
    const handle = { async read(buffer, offset, length, at) {
      return { buffer, bytesRead: text.subarray(at, at + Math.min(most, length)).copy(buffer, offset) };
    } };
    // What the file gained after its size was read waits for the next read.
    assert.deepEqual(await readRange(handle, 0, 7), text.subarray(0, 7));
    assert.deepEqual(await readRange(handle, 7, text.length), text.subarray(7));
    // A file that ends early gives what it holds.
    assert.deepEqual(await readRange(handle, 7, text.length + 5), text.subarray(7));
    assert.equal((await readRange(handle, text.length + 1, text.length)).length, 0);
  }
});

test('an adapter that reads its own log is read through it, by the start and by its stop, and a read it refuses fails either', async (t) => {
  const f = await setup(t);
  f.answers.set(40191, 'accept');
  const lost = new Error('the log is another file');
  let refusing = false;
  const reads = [];
  const adapter = f.adapter({
    logOrigin: () => 100,
    readLog: async (path, from) => {
      if (refusing) throw lost;
      reads.push([path, from]);
      return Buffer.from(reads.length === 1 ? listening(40191) : '');
    },
  });
  const instance = await f.owner.start(adapter, { readyMs: 10_000 });
  assert.equal(instance.port, 40191);
  const read = 100 + Buffer.byteLength(listening(40191));
  assert.deepEqual(reads.slice(0, 2), [[f.log, 100], [f.log, read]]);
  refusing = true;
  await assert.rejects(instance.stop(), sameAs(lost));
  await assert.rejects(f.owner.start(adapter, { readyMs: 10_000 }), error => error === lost || error.errors?.includes(lost));
});

test('S2: a start reads from where its adapter says its new lines start, so a log reused from an earlier run and emptied by the launch is read whole', async (t) => {
  const f = await setup(t);
  f.files.append(f.log, `${'{"msg":"an earlier run"}\n'.repeat(200)}${listening(40201)}`);
  f.answers.set(40202, 'accept');
  const starting = watch(f.owner.start(f.adapter({
    logOrigin: () => 0,
    launch: async ctx => {
      f.files.truncate(f.log);
      await f.adapter().launch(ctx);
      await f.write(listening(40202));
    },
  }), { readyMs: 10_000 }));
  await f.drained();
  await f.step();
  assert.equal(starting.value?.target, '127.0.0.1:40202');
});

test('S2: reading where the log starts is inside the start\'s deadline', async (t) => {
  const f = await setup(t);
  const stalled = held(f.cleanup);
  f.files.stalled = stalled.promise;
  const starting = watch(f.owner.start(f.adapter(), { readyMs: 1000 }));
  await f.drained();
  await f.step(Math.ceil(1000 / DAEMON_POLL_MS) + 1);
  assertSame(starting.error, anInstanceOf(DaemonNotReady, { reason: 'deadline' }));
  stalled.resolve(0);
});

test('S5a, S14: the critical process exiting while the launch is still running fails the start as exited, before its deadline', async (t) => {
  const f = await setup(t);
  const launching = held(f.cleanup);
  const starting = watch(f.owner.start(f.adapter({ launch: async ctx => {
    await f.adapter().launch(ctx);
    await launching.promise;
  } }), { readyMs: 10_000 }));
  await f.drained();
  f.host.children[0].finish(1);
  await f.step(2);
  assertSame(starting.error, anInstanceOf(DaemonNotReady, { reason: 'exited' }));
  launching.resolve();
});

test('S12, S14: a critical exit during the last probe is not ready: the start fails as exited', async (t) => {
  const f = await setup(t);
  // The probe accepts, but the daemon exits while it answers.
  const probe = async () => { f.host.children[0].finish(1); return true; };
  const starting = watch(f.ownerProbing(probe).start(f.adapter({ launch: async ctx => {
    await f.adapter().launch(ctx);
    await f.write(listening(40211));
  } }), { readyMs: 10_000 }));
  await f.drained();
  await f.step();
  assertSame(starting.error, anInstanceOf(DaemonNotReady, { reason: 'exited' }));
});

test('S12, W7: a readiness that fails after the failing start stopped waiting for it is noted to the owner, once', async (t) => {
  const f = await setup(t);
  const appReady = held(f.cleanup);
  const late = new Error('the app window never opened');
  const starting = watch(f.owner.start(f.adapter({ ready: () => appReady.promise }), { readyMs: 10_000 }));
  await f.drained();
  f.host.children[0].finish(1);
  await f.step();
  // The failing start gives the readiness its own limit, then goes on without it.
  await f.clock.tick(MINUTE_MS);
  await f.drained();
  // The readiness that outlived its limit is the start's failure beside the exit.
  assertSame(starting.error, anInstanceOf(AggregateError, { errors: [anInstanceOf(DaemonNotReady, { reason: 'exited' }),
    anInstanceOf(TimedOut, { what: 'readiness of fake' })] }));
  assertSame(f.notes, []);
  appReady.reject(late);
  await f.drained();
  assertSame(f.notes.map(({ error }) => error), [late]);
});

test('I6, S7: a daemon adopted by the release\'s own last read is stopped at once, and its stop is evidence', async (t) => {
  const f = await setup(t);
  f.answers.set(40221, 'accept').set(40222, 'accept');
  const gone = { kill: () => { throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' }); } };
  const starting = f.owner.start(f.adapter({
    launch: async ctx => { await f.adapter().launch(ctx); await f.write(listening(40221)); },
    bound: async (port, ctx) => {
      ctx.adoptPid(`app daemon ${port}`, port, { owned: async () => true, host: gone });
      return true;
    },
  }), { readyMs: 10_000 });
  await f.drained();
  await f.step();
  await starting;
  // The app starts another daemon while the release stops the first.
  await f.write(listening(40222));
  await f.releases[0].release();
  assertSame(f.run.evidence.daemonStops.map(({ process }) => process).sort(),
    ['app daemon 40221', 'app daemon 40222', 'fake daemon']);
});
