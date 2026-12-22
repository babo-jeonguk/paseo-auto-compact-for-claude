// Every port a run binds is registered for its leak check in the step it is
// bound (tests/simulation/scope.mjs): the run's own `port`, and the one helper
// the harness's in-process listeners bind through.
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { createServer } from 'node:http';
import { createConnection } from 'node:net';
import { test } from 'node:test';
import { refusingProxy } from './e2e/common.mjs';
import { startModel } from './simulation/model.mjs';
import { connectionProxy } from './simulation/proxy.mjs';
import { InconclusivePortProbe, Leaked, TimedOut, listenLoopback, runHarness } from './simulation/scope.mjs';
import { anInstanceOf, assertSame, sameAs } from './support/same.ts';
import { inspect } from 'node:util';
import { held } from './support/gate.ts';
import { present } from './support/present.ts';
import { drainer } from './support/drained.ts';
import { cleanupScope } from './support/scope.ts';
import { fakeHarnessClock, fakeTimers } from './support/timers.ts';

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
  const clock = fakeTimers(), dials = new EventEmitter();
  const connect = options => createConnection(options).once('close', () => { dials.emit('closed'); });
  const firstDial = once(dials, 'closed');
  let port;
  const ending = runHarness(async root => { port = await listenLoopback(root.run, server, 'left open'); },
    { clock, process: host, connect, publish: () => {} });
  await firstDial;
  await clock.tick(5000);
  const outcome = await ending;
  assertSame(outcome.failures, [{ phase: 'leak', error: anInstanceOf(Leaked, { kind: 'port', id: port }) }]);
});

test('the E2E refusing proxy registers the port it bound', async (t) => {
  const ports = recorder();
  const proxy = await refusingProxy(ports, []);
  cleanupScope(t).defer(() => proxy.close());
  assert.deepEqual(ports.ports.map(({ port }) => port), [proxy.port]);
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

const port = 56758;
const self = { localAddress: '127.0.0.1', localFamily: 'IPv4', localPort: port,
  remoteAddress: '127.0.0.1', remoteFamily: 'IPv4', remotePort: port };
const accepted = { ...self, localPort: port + 1 };
const refused = Object.assign(new Error(), { code: 'ECONNREFUSED' });
const unreachable = Object.assign(new Error(), { code: 'ENETUNREACH' });

// Dials are answered in order from `answers`, then each with `repeat`; a dial
// neither covers fails the test. A held answer comes when the test settles it.
function probe(answers, { repeat, ports = [port], teardownMs } = {}) {
  const clock = fakeTimers(), sockets = [], errors = [], reports = [];
  const host = Object.assign(new EventEmitter(), { exit() {},
    stderr: { write(text, done) { if (text) errors.push(text); done?.(); } },
    stdout: { write(text, done) { done?.(); } } });
  function connect(options) {
    assert.equal(options.host, '127.0.0.1');
    assert.ok(sockets.every(s => s.destroyed));
    const answer = present(answers[sockets.length] ?? repeat, `answer for port probe attempt ${sockets.length + 1}`);
    const socket = Object.assign(new EventEmitter(), {
      dialled: { port: options.port, at: clock.now() },
      destroy() { this.destroyed = true; this.localPort = undefined; },
      accept(tuple) { Object.assign(this, tuple); this.emit('connect'); },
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
  return { clock, sockets, errors, reports, host, outcome };
}

function diagnostic(attempt, result, fields, at = 0) {
  return { what: 'daemon start 2', port, attempt, at, elapsedMs: at, result, ...fields };
}
const connected = (tuple, attempt) => diagnostic(attempt, tuple === self ? 'self' : 'accepted', tuple, (attempt - 1) * 150);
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
    const { failures, evidence } = await outcome;
    assertSame(failures, [{ phase: 'leak', error: failure }]);
    assert.deepEqual(reports, [5000]);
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
  const { clock, outcome } = probe([...Array.from({ length: 33 }, () => accepted), last.promise]);
  await clock.jump(4999);
  last.resolve(refused);
  assertSame((await outcome).failures, []);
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

for (const before of [[], [accepted]]) {
  for (const [name, answer, late, leaks] of [
    ['listener', accepted, { result: 'accepted', ...accepted }, true],
    ['own connection', self, { result: 'self', ...self }, false],
    ['refusal', refused, { result: 'refused', code: refused.code }, false],
    ['socket error', unreachable, { result: 'error', code: unreachable.code }, true],
  ]) {
    test(`final port probe: dial ${before.length + 1} unanswered at the limit times out, and a late ${name} changes nothing`, async (t) => {
      const last = held(cleanupScope(t));
      const drained = drainer();
      const { clock, sockets, errors, reports, host, outcome } = probe([...before, last.promise]);
      await clock.jump(4999);
      await drained();
      assert.deepEqual(reports, []);
      await clock.jump(1);
      await drained();
      assert.deepEqual(reports, [5000]);
      const { failures, evidence } = await outcome;
      const timeout = present(failures[0], 'probe timeout');
      assert.equal(timeout.phase, 'leak');
      assert.ok(timeout.error instanceof TimedOut);
      const attempt = before.length + 1;
      assert.deepEqual(evidence.diagnostics.at(-1), diagnostic(attempt, 'deadline', { last: 'unanswered' }, 5000));
      last.resolve(answer);
      await drained();
      assert.equal(sockets.length, attempt, 'nothing dials after the limit');
      assert.ok(sockets.every(s => s.destroyed));
      // Late evidence is one line; a listener or an error is also the late work's own failure.
      const { result, ...fields } = late;
      assert.equal(errors[0], `diagnostics: ${inspect(diagnostic(attempt, result, fields, 5000), { depth: 6 })}\n`);
      assert.equal(errors.length, leaks ? 2 : 1);
      assert.equal(host.exitCode, 1);
      assert.deepEqual(reports, [5000]);
    });
  }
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
  const other = port + 7;
  const { clock, sockets, reports, outcome } = probe([accepted, refused], { repeat: accepted, ports: [port, other] });
  await clock.jump(5150);
  assertSame((await outcome).failures, [{ phase: 'leak', error: anInstanceOf(Leaked, { kind: 'port', id: other }) }]);
  assert.deepEqual(sockets.slice(0, 3).map(s => s.dialled), [{ port, at: 0 }, { port, at: 150 }, { port: other, at: 150 }]);
  assert.deepEqual(reports, [5150]);
});

test('the limit of the run\'s end still ends it while a port is waited for', async () => {
  const other = port + 7;
  const { clock, reports, host, outcome } = probe([], { repeat: accepted, ports: [port, other], teardownMs: 6000 });
  await clock.jump(6000);
  assert.deepEqual(reports, [6000]);
  assert.equal(host.exitCode, 1);
  await clock.jump(4000);
  const { failures } = await outcome;
  assertSame(failures.slice(0, 2), [{ phase: 'leak', error: leak }, { phase: 'teardown', error: anInstanceOf(TimedOut, { ms: 6000 }) }]);
  assert.deepEqual(reports, [6000]);
});
