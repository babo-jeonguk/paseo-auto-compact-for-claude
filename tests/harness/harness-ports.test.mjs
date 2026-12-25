// Every port a run binds is registered for its leak check in the step it is
// bound (tests/simulation/scope.mjs): the run's own `port`, and the one helper
// the harness's in-process listeners bind through.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createServer, request } from 'node:http';
import { createConnection } from 'node:net';
import { test } from 'node:test';
import { refusingProxy } from '../e2e/common.mjs';
import { startModel } from '../simulation/model.mjs';
import { realClock } from '../simulation/real-clock.mjs';
import { connectionProxy } from '../simulation/proxy.mjs';
import { InconclusivePortProbe, Leaked, TimedOut, WaitTimedOut, listenLoopback, runHarness } from '../simulation/scope.mjs';
import { anInstanceOf, assertSame, sameAs } from '../support/same.ts';
import { inspect } from 'node:util';
import { changes } from '../support/changes.ts';
import { fakeProcess } from '../support/check-loop.mjs';
import { held } from '../support/gate.ts';
import { present } from '../support/present.ts';
import { drainer } from '../support/drained.ts';
import { cleanupScope } from '../support/scope.ts';
import { Unsettled } from '../support/tracked.ts';
import { fakeHarnessClock, fakeTimers } from '../support/timers.ts';

// What a listener registered, in order, as the run's `port` receives it.
const recorder = () => {
  const ports = [];
  return { ports, port: (port, what) => { ports.push({ port, what }); } };
};
const portOf = url => Number(new URL(url).port);

test('listenLoopback binds port 0 on loopback and registers the bound port before it resolves', async (t) => {
  const scope = cleanupScope(t);
  const ports = recorder();
  const server = createServer();
  scope.defer(async () => {
    if (!server.listening) return;
    await new Promise((done, failed) => { server.close(error => (error ? failed(error) : done())); });
  });
  const port = await listenLoopback(ports, server, 'test listener');
  assert.deepEqual(server.address(), { address: '127.0.0.1', family: 'IPv4', port });
  assert.deepEqual(ports.ports, [{ port, what: 'test listener' }]);
});

test('a listener that fails to bind registers nothing and rejects with its error', async () => {
  const ports = recorder();
  const refused = Object.assign(new Error('listen EACCES'), { code: 'EACCES' });
  const server = Object.assign(new EventEmitter(), { listen() { queueMicrotask(() => this.emit('error', refused)); } });
  await assert.rejects(listenLoopback(ports, server, 'test listener'), sameAs(refused));
  assert.deepEqual(ports.ports, []);
});

test('a port the run registered that still accepts at its limit is a leak', async (t) => {
  const scope = cleanupScope(t);
  const server = createServer();
  scope.defer(async () => {
    if (!server.listening) return;
    await new Promise((done, failed) => { server.close(error => (error ? failed(error) : done())); });
  });
  const host = Object.assign(new EventEmitter(), { exitCode: undefined, exits: [], exit(code) { host.exits.push(code); },
    stderr: { write: (text, done) => { done?.(); } }, stdout: { write: (text, done) => { done?.(); } } });
  const clock = fakeTimers(), dials = changes();
  let closed = 0;
  const connect = options => createConnection(options).once('close', () => { closed += 1; dials.changed(); });
  let port;
  const ending = runHarness(async root => { port = await listenLoopback(root.run, server, 'left open'); },
    { clock, process: host, connect, publish: () => {} });
  await dials.until(() => closed === 1);
  await clock.tick(5000);
  const outcome = await ending;
  assertSame(outcome.failures, [{ phase: 'leak', error: anInstanceOf(Leaked, { kind: 'port', id: port }) }]);
});

// The run's own leak check dials both ports, so one left open would be a failure beside the work's.
test('the refusing proxies of one run each list what they refused, and close with the run when its work fails', async () => {
  const provider = [], app = [], failure = new Error('the model could not start');
  const refusal = (port, options, answered) => new Promise((resolve, reject) => {
    request({ host: '127.0.0.1', port, ...options }).on(answered, ({ statusCode }) => resolve(statusCode)).on('error', reject).end();
  });
  let ports, leaks;
  const { failures } = await runHarness(async (scope) => {
    const proxies = [await refusingProxy(scope, provider), await refusingProxy(scope, app, 'refusing app proxy')];
    ports = proxies.map(proxy => proxy.port);
    for (const { port, env } of proxies) {
      for (const name of ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy']) assert.equal(env[name], `http://127.0.0.1:${port}`, name);
      for (const name of ['NO_PROXY', 'no_proxy']) assert.ok(env[name].split(',').includes('127.0.0.1'), name);
    }
    leaks = scope.run.leaks.map(({ port }) => port);
    assert.equal(await refusal(ports[0], { path: 'http://provider.invalid/', headers: { host: 'provider.invalid' } }, 'response'), 502);
    assert.equal(await refusal(ports[1], { method: 'CONNECT', path: 'app.invalid:443' }, 'connect'), 502);
    throw failure;
  }, { clock: realClock, process: fakeProcess(), publish: () => {} });
  assertSame(failures, [{ phase: 'work', error: failure }]);
  assert.deepEqual(leaks, ports);
  assert.deepEqual([provider.length, app.length], [1, 1]);
  assert.ok(provider[0].includes('provider.invalid') && app[0].includes('app.invalid:443'));
});

test('the connection proxy registers the port it bound', async (t) => {
  const ports = recorder();
  const proxy = await connectionProxy(ports, () => null);
  cleanupScope(t).defer(() => proxy.close());
  assert.deepEqual(ports.ports.map(({ port }) => port), [portOf(proxy.url)]);
});

test('the simulation model registers the port it bound', async (t) => {
  const ports = recorder();
  const model = await startModel({ owner: cleanupScope(t), clock: fakeHarnessClock(), ports });
  assert.deepEqual(ports.ports.map(({ port }) => port), [portOf(model.url)]);
});

const port = 56758, other = port + 7;
const self = { localAddress: '127.0.0.1', localFamily: 'IPv4', localPort: port,
  remoteAddress: '127.0.0.1', remoteFamily: 'IPv4', remotePort: port };
const accepted = { ...self, localPort: port + 1 };
const refused = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
const unreachable = Object.assign(new Error('connect ENETUNREACH'), { code: 'ENETUNREACH' });

// A connection's endpoints as a dial of `target` has them: the tuples above are
// written for `port`.
const endpoints = (tuple, target) => ({ ...tuple, remotePort: tuple.remotePort && target,
  localPort: tuple.localPort + target - port });

// Dials are answered in order from `answers`, then each with `repeat`; a dial
// neither covers fails the test. A held answer comes when the test settles it.
// No port is dialled while an earlier dial of it is open.
function probe(answers, { repeat, ports = [port], teardownMs } = {}) {
  const clock = fakeTimers(), sockets = [], errors = [], reports = [], exits = [];
  const host = Object.assign(new EventEmitter(), { exit(code) { exits.push(code); },
    stderr: { write(text, done) { if (text) errors.push(text); done?.(); } },
    stdout: { write(text, done) { done?.(); } } });
  function connect(options) {
    assert.equal(options.host, '127.0.0.1');
    assert.ok(sockets.every(s => s.destroyed || s.dialled.port !== options.port));
    const answer = present(answers[sockets.length] ?? repeat, `answer for port probe attempt ${sockets.length + 1}`);
    const socket = Object.assign(new EventEmitter(), {
      dialled: { port: options.port, at: clock.now() },
      destroy() { this.destroyed = true; this.localPort = undefined; },
      accept(tuple) { Object.assign(this, endpoints(tuple, options.port)); this.emit('connect'); },
    });
    sockets.push(socket);
    Promise.resolve(answer).then(value => {
      if (value instanceof Error) socket.emit('error', value);
      else socket.accept(value);
    }, error => socket.emit('error', error));
    return socket;
  }
  const outcome = runHarness(async root => { for (const each of ports) root.run.port(each, 'daemon start 2'); },
    { clock, process: host, connect, publish() { reports.push(clock.now()); }, ...(teardownMs ? { teardownMs } : {}) });
  return { clock, sockets, errors, reports, exits, outcome };
}

function diagnostic(attempt, result, fields, at = 0) {
  return { what: 'daemon start 2', port, attempt, at, elapsedMs: at, result, ...fields };
}
const connected = (tuple, attempt) => diagnostic(attempt, tuple === self ? 'self' : 'accepted', tuple, (attempt - 1) * 150);
// The same entry for a dial of `other`, whose probe began at `startedAt`.
const ofOther = (entry, startedAt) => ({ ...entry, ...(entry.remotePort ? endpoints(entry, other) : {}), port: other, at: entry.at + startedAt });
const leak = anInstanceOf(Leaked, { kind: 'port', id: port });
const inconclusive = anInstanceOf(InconclusivePortProbe, { port });

test('final port probe: a refused first dial passes at once with nothing to report', async () => {
  const { outcome, sockets, reports } = probe([refused]);
  const { failures, evidence } = await outcome;
  assertSame(failures, []);
  assert.deepEqual([...evidence.diagnostics], []);
  assert.equal(sockets.length, 1);
  assert.deepEqual(reports, [0]);
});

for (const [name, answers] of [
  ['a listener that closes late', [accepted, accepted, refused]],
  ['its own connection', [self, refused]],
  ['its own connection more than once', [self, self, refused]],
  ['its own connection, then a listener that closes late', [self, accepted, refused]],
]) {
  test(`final port probe: ${name} passes at the first refusal and keeps every connection`, async () => {
    const drained = drainer();
    const { clock, outcome, sockets, reports } = probe(answers);
    await drained();
    await clock.jump(149);
    await drained();
    assert.equal(sockets.length, 1, 'the port is not dialled again before the interval');
    const end = (answers.length - 1) * 150;
    await clock.jump(end - 149);
    const { failures, evidence } = await outcome;
    assertSame(failures, []);
    assert.deepEqual(reports, [end]);
    assert.ok(sockets.every(s => s.destroyed));
    assert.deepEqual([...evidence.diagnostics], [
      ...answers.slice(0, -1).map((tuple, index) => connected(tuple, index + 1)),
      diagnostic(answers.length, 'refused', { code: refused.code }, end),
    ]);
  });
}

for (const [name, answers, repeat, failure] of [
  ['a listener', [], accepted, leak],
  ['a listener on another address', [], { ...self, localAddress: '127.0.0.2' }, leak],
  ['a listener of another family', [], { ...self, remoteFamily: 'IPv6' }, leak],
  ['a connection with a port missing', [], { ...self, remotePort: undefined }, leak],
  ['its own connection, then a listener', [self], accepted, leak],
  ['only its own connection', [], self, inconclusive],
  ['a listener, then only its own connection', [accepted], self, inconclusive],
]) {
  test(`final port probe: ${name} up to the limit fails there, not before`, async () => {
    const drained = drainer();
    const { clock, outcome, sockets, reports } = probe(answers, { repeat });
    await clock.jump(4999);
    await drained();
    assert.deepEqual(reports, []);
    await clock.jump(1);
    await drained();
    assert.deepEqual(reports, [5000]);
    const { failures, evidence } = await outcome;
    assertSame(failures, [{ phase: 'leak', error: failure }]);
    assert.deepEqual(sockets.map(s => s.dialled.at), Array.from({ length: 34 }, (_, index) => index * 150));
    assert.ok(sockets.every(s => s.destroyed));
    assert.deepEqual([...evidence.diagnostics], [
      ...sockets.map((_, index) => connected(answers[index] ?? repeat, index + 1)),
      diagnostic(34, 'deadline', { last: repeat === self ? 'self' : 'accepted' }, 5000),
    ]);
  });
}

test('final port probe: a refusal in the last millisecond passes', async (t) => {
  const last = held(cleanupScope(t));
  const drained = drainer();
  const { clock, sockets, reports, outcome } = probe([...Array.from({ length: 33 }, () => accepted), last.promise]);
  await clock.jump(4999);
  await drained();
  assert.equal(sockets.length, 34);
  assert.deepEqual(reports, []);
  last.resolve(refused);
  assertSame((await outcome).failures, []);
  assert.deepEqual(reports, [4999]);
});

for (const [name, answers] of [['at once', []], ['after its own connection', [self]], ['after a listener', [accepted]]]) {
  test(`final port probe: another socket error ${name} fails as itself`, async () => {
    const { clock, outcome, sockets } = probe([...answers, unreachable]);
    const end = answers.length * 150;
    await clock.jump(end);
    const { failures, evidence } = await outcome;
    assertSame(failures, [{ phase: 'leak', error: unreachable }]);
    assert.equal(sockets.length, answers.length + 1);
    assert.deepEqual([...evidence.diagnostics], [
      ...answers.map((tuple, index) => connected(tuple, index + 1)),
      diagnostic(sockets.length, 'error', { code: unreachable.code }, end),
    ]);
  });
}

// What a dial answered after the limit leaves: one diagnostic marked late, and
// for a listener or a socket error also the late work's own failure.
const lateAnswers = [
  ['listener', accepted, { result: 'accepted', ...accepted }, leak],
  ['own connection', self, { result: 'self', ...self }, null],
  ['refusal', refused, { result: 'refused', code: refused.code }, null],
  ['socket error', unreachable, { result: 'error', code: unreachable.code }, unreachable],
];
const portTimeout = anInstanceOf(WaitTimedOut, { label: `port ${port}`, timeout: 5000 });

for (const before of [[], [accepted]]) {
  for (const [name, answer, { result, ...fields }, failure] of lateAnswers) {
    test(`final port probe: dial ${before.length + 1} unanswered at the limit times out, and a late ${name} changes nothing`, async (t) => {
      const last = held(cleanupScope(t));
      const drained = drainer();
      const { clock, sockets, errors, reports, exits, outcome } = probe([...before, last.promise]);
      await clock.jump(4999);
      await drained();
      assert.deepEqual(reports, []);
      await clock.jump(1);
      await drained();
      assert.deepEqual(reports, [5000]);
      const { failures, evidence } = await outcome;
      // The dial is still open: it is named once beside the timeout.
      assertSame(failures, [{ phase: 'leak', error: portTimeout }, { phase: 'unsettled', error: anInstanceOf(Unsettled) }]);
      assert.deepEqual(failures[1].error.works.map(work => work.name), [`port ${port}`]);
      const attempt = before.length + 1;
      assert.deepEqual([...evidence.diagnostics], [...before.map((tuple, index) => connected(tuple, index + 1)),
        diagnostic(attempt, 'deadline', { last: 'unanswered' }, 5000)]);
      last.resolve(answer);
      await drained();
      assert.equal(sockets.length, attempt, 'nothing dials after the limit');
      assert.ok(sockets.every(s => s.destroyed));
      const late = `diagnostics: ${inspect(diagnostic(attempt, result, { ...fields, late: true }, 5000), { depth: 6 })}\n`;
      const noted = failure === null ? [] : [failure === leak ? String(new Leaked('port', port)) : String(unreachable)];
      assert.deepEqual([errors[0], ...errors.slice(1).map(text => text.split('\n')[0])], [late, ...noted]);
      assert.deepEqual(exits, [1]);
      assert.deepEqual(reports, [5000]);
    });
  }
}

for (const [name, answer, { result, ...fields }, failure] of lateAnswers) {
  test(`final port probe: a late ${name} while another port is waited for joins the report, marked late`, async (t) => {
    const last = held(cleanupScope(t));
    const drained = drainer();
    const { clock, outcome, errors } = probe([last.promise, accepted], { repeat: refused, ports: [port, other] });
    await clock.jump(5100);
    await drained();
    last.resolve(answer);
    await drained();
    await clock.jump(50);
    const { failures, evidence } = await outcome;
    assertSame(failures.map(({ phase, error }) => ({ phase, error })), [{ phase: 'leak', error: portTimeout },
      ...(failure === null ? [] : [{ phase: 'tracked', error: failure }])]);
    assert.deepEqual([...evidence.diagnostics], [
      diagnostic(1, 'deadline', { last: 'unanswered' }, 5000),
      ofOther(connected(accepted, 1), 5000),
      diagnostic(1, result, { ...fields, late: true }, 5100),
      ofOther(diagnostic(2, 'refused', { code: refused.code }, 150), 5000),
    ]);
    assert.deepEqual(errors, []);
  });
}

test('a stale refusal from an earlier socket cannot hide a listener on the next dial', async () => {
  const drained = drainer();
  const { clock, sockets, outcome } = probe([self], { repeat: accepted });
  await drained();
  present(sockets[0], 'first probe socket').emit('error', refused);
  await clock.jump(5000);
  assertSame((await outcome).failures, [{ phase: 'leak', error: leak }]);
});

test('each port has its own limit, counted from its first dial', async () => {
  const drained = drainer();
  const { clock, sockets, reports, outcome } = probe([accepted, refused], { repeat: accepted, ports: [port, other] });
  await clock.jump(5149);
  await drained();
  assert.deepEqual(reports, []);
  await clock.jump(1);
  await drained();
  assert.deepEqual(reports, [5150]);
  const { failures, evidence } = await outcome;
  assertSame(failures, [{ phase: 'leak', error: anInstanceOf(Leaked, { kind: 'port', id: other }) }]);
  const repeated = Array.from({ length: 34 }, (_, index) => index * 150);
  assert.deepEqual(sockets.map(s => s.dialled), [{ port, at: 0 }, { port, at: 150 }, ...repeated.map(at => ({ port: other, at: at + 150 }))]);
  assert.deepEqual([...evidence.diagnostics], [
    connected(accepted, 1), diagnostic(2, 'refused', { code: refused.code }, 150),
    ...repeated.map((_, index) => ofOther(connected(accepted, index + 1), 150)),
    ofOther(diagnostic(34, 'deadline', { last: 'accepted' }, 5000), 150),
  ]);
});

test('the limit of the run\'s end still ends it while a port is waited for', async () => {
  const drained = drainer();
  const { clock, reports, exits, outcome } = probe([], { repeat: accepted, ports: [port, other], teardownMs: 6000 });
  await clock.jump(5999);
  await drained();
  assert.deepEqual([reports, exits], [[], []]);
  await clock.jump(1);
  await drained();
  assert.deepEqual([reports, exits], [[6000], [1]]);
  // A real exit ends the process there; the fake's run goes on and publishes nothing more.
  await clock.jump(4000);
  assertSame((await outcome).failures, [{ phase: 'leak', error: leak }, { phase: 'teardown', error: anInstanceOf(TimedOut, { ms: 6000 }) }]);
  assert.deepEqual([reports, exits], [[6000], [1]]);
});
