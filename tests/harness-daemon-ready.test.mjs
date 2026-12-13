// The simulation fixture's readiness probe (accepting in
// tests/simulation/fixture.mjs): a daemon that is not taking WebSocket
// connections yet is "not yet" (null), so the fixture's wait polls it again;
// any other failure is the probe's own.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:net';
import { EventEmitter, once } from 'node:events';
import WebSocket from 'ws';
import { accepting } from './simulation/fixture.mjs';
import { cleanupScope } from './support/scope.ts';

const coded = (code) => Object.assign(new Error(code), { code });

// A WebSocket whose connection fails with `error` before any answer, as the
// socket reports a port's refusal or another connect failure. It reports the
// failure as soon as the probe listens for it, so the test waits on nothing.
const failingWith = (error) => class extends EventEmitter {
  on(event, listener) {
    super.on(event, listener);
    if (event === 'error') this.emit('error', error);
    return this;
  }
  terminate() {}
};

test('a connection the port accepts and then resets is not yet a daemon that accepts', async (t) => {
  // Windows does this to a connection that reaches a force-stopped daemon's
  // listener while it is torn down, or a daemon still starting. A real
  // socket, so the code is the one Node reports.
  const scope = cleanupScope(t);
  const server = createServer(socket => socket.resetAndDestroy());
  // Registered before the listen, so a test that ends during it still closes the server.
  scope.defer(async () => {
    if (!server.listening) return;
    await new Promise((resolve, reject) => server.close(error => { if (error) reject(error); else resolve(); }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = `ws://127.0.0.1:${server.address().port}/ws`;
  assert.equal(await accepting(url, WebSocket, new AbortController().signal), null);
});

test('a port that refuses is not yet a daemon that accepts', async () => {
  assert.equal(await accepting('ws://127.0.0.1:1/ws', failingWith(coded('ECONNREFUSED')), new AbortController().signal), null);
});

test('any other connect failure is the probe\'s own', async () => {
  const failure = coded('EACCES');
  await assert.rejects(accepting('ws://127.0.0.1:1/ws', failingWith(failure), new AbortController().signal),
    error => error === failure);
});
