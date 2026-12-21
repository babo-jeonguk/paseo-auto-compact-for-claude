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
import { Leaked, listenLoopback, runHarness } from './simulation/scope.mjs';
import { anInstanceOf, assertSame, sameAs } from './support/same.ts';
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
