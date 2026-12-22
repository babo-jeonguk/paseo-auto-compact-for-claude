// Every port a run binds is registered for its leak check in the step it is
// bound (tests/simulation/scope.mjs): the run's own `port`, and the one helper
// the harness's in-process listeners bind through.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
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

test('a port the run registered that still accepts at its end is a leak', async (t) => {
  const scope = cleanupScope(t);
  const server = createServer();
  scope.defer(async () => {
    if (!server.listening) return;
    await new Promise((done, failed) => { server.close(error => (error ? failed(error) : done())); });
  });
  const host = Object.assign(new EventEmitter(), { exitCode: undefined, exits: [], exit(code) { host.exits.push(code); },
    stderr: { write: (text, done) => { done?.(); } }, stdout: { write: (text, done) => { done?.(); } } });
  let port;
  const outcome = await runHarness(async root => { port = await listenLoopback(root.run, server, 'left open'); },
    { clock: fakeTimers(), process: host, publish: () => {} });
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

// A held socket waits for the test to supply its connect event after the deadline.
function probe(...answers) {
  const clock = fakeTimers(), sockets = [], errors = [], reports = [];
  const host = Object.assign(new EventEmitter(), { exit() {},
    stderr: { write(text, done) { if (text) errors.push(text); done?.(); } },
    stdout: { write(text, done) { done?.(); } } });
  function connect(options) {
    assert.deepEqual(options, { host: '127.0.0.1', port });
    assert.ok(sockets.every(s => s.destroyed));
    const answer = present(answers[sockets.length], `answer for port probe attempt ${sockets.length + 1}`);
    const socket = Object.assign(new EventEmitter(), {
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
  const outcome = runHarness(async root => { root.run.port(port, 'daemon start 2'); },
    { clock, process: host, connect, publish() { reports.push(clock.now()); } });
  return { clock, sockets, errors, reports, host, outcome };
}

function diagnostic(attempt, result, fields, at = 0) {
  return { what: 'daemon start 2', port, attempt, at, result, ...fields };
}

const leak = anInstanceOf(Leaked, { kind: 'port', id: port });
for (const [name, answers, failure] of [
  ['refusal', [refused], null],
  ['self then refusal', [self, refused], null],
  ['self then listener', [self, accepted], leak],
  ['self twice', [self, self], anInstanceOf(InconclusivePortProbe, { port })],
  ['listener', [accepted], leak],
  ['other address', [{ ...self, localAddress: '127.0.0.2' }], leak],
  ['other family', [{ ...self, remoteFamily: 'IPv6' }], leak],
  ['missing port', [{ ...self, remotePort: undefined }], leak],
  ['network error', [unreachable], unreachable],
  ['self then network error', [self, unreachable], unreachable],
]) {
  test(`final port probe: ${name}`, async () => {
    const { outcome, sockets } = probe(...answers);
    const { failures, evidence } = await outcome;
    assertSame(failures, failure ? [{ phase: 'leak', error: failure }] : []);
    assert.equal(sockets.length, answers.length);
    assert.ok(sockets.every(s => s.destroyed));
    const expected = [];
    if (answers[0] === self) expected.push(diagnostic(1, 'self', self));
    const last = answers.at(-1);
    if (last === unreachable) expected.push(diagnostic(answers.length, 'error', { code: unreachable.code }));
    else if (last === refused) {
      if (answers.length === 2) expected.push(diagnostic(2, 'refused', { code: refused.code }));
    } else expected.push(diagnostic(answers.length, last === self ? 'inconclusive' : 'leaked', last));
    assert.deepEqual([...evidence.diagnostics], expected);
  });
}

for (const retry of [false, true]) {
  test(`the original deadline covers the probe and redial, late ${retry ? 'listener fails' : 'self cannot redial'}`, async (t) => {
    const scope = cleanupScope(t), first = held(scope), second = held(scope);
    const drained = drainer();
    const { clock, sockets, errors, reports, host, outcome } = probe(first.promise, second.promise);
    await drained();
    await clock.tick(4999);
    await drained();
    assert.deepEqual(reports, []);
    if (retry) {
      first.resolve(self);
      await drained();
      assert.equal(sockets.length, 2);
    }
    assert.deepEqual(reports, []);
    await clock.tick(1);
    await drained();
    assert.deepEqual(reports, [5000]);
    const { failures } = await outcome;
    const timeout = present(failures[0], 'probe timeout');
    assert.equal(timeout.phase, 'leak');
    assert.ok(timeout.error instanceof TimedOut);
    if (retry) second.resolve(accepted);
    else first.resolve(self);
    await drained();
    assert.equal(sockets.length, retry ? 2 : 1);
    assert.ok(sockets.every(s => s.destroyed));
    // Late evidence writes one diagnostic. Only a listener also reports a tracked failure.
    const late = retry ? diagnostic(2, 'leaked', accepted, 5000) : diagnostic(1, 'self', self, 5000);
    assert.equal(errors[0], `diagnostics: ${inspect(late, { depth: 6 })}\n`);
    assert.equal(errors.length, retry ? 2 : 1);
    if (retry) assert.equal(present(errors[1], 'late failure').split('\n')[0], String(new Leaked('port', port)));
    assert.equal(host.exitCode, 1);
    assert.deepEqual(reports, [5000]);
  });
}

test('a stale refusal from the self-connected socket cannot hide a listener on redial', async (t) => {
  const second = held(cleanupScope(t));
  const drained = drainer();
  const { sockets, outcome } = probe(self, second.promise);
  await drained();
  assert.equal(sockets.length, 2);
  present(sockets[0], 'first probe socket').emit('error', refused);
  second.resolve(accepted);
  assertSame((await outcome).failures, [{ phase: 'leak', error: leak }]);
});
