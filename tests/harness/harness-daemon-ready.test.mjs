// The simulation fixture's readiness probe (accepting in
// tests/simulation/fixture.mjs): a daemon that is not taking WebSocket
// connections yet is "not yet" (null), so the fixture's wait polls it again;
// any other failure is the probe's own.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer, Socket } from 'node:net';
import { once } from 'node:events';
import WebSocket from 'ws';
import { accepting } from '../simulation/fixture.mjs';
import { sameAs } from '../support/same.ts';
import { cleanupScope } from '../support/scope.ts';

const coded = (code) => Object.assign(new Error(code), { code });

// The real WebSocket, whose connection fails with `error` before any answer,
// as a port's refusal or another connect failure reaches it: the socket it
// connects through is destroyed with that error, which Node reports once the
// request listens for it.
const failingWith = (error) => class extends WebSocket {
  constructor(url) {
    super(url, { createConnection: () => new Socket().destroy(error) });
  }
};

test('a connection the port accepts and then resets is not yet a daemon that accepts', async (t) => {
  // Windows does this to a connection that reaches a force-stopped daemon's
  // listener while it is torn down, or a daemon still starting. A real
  // socket, so the code is the one Node reports, which depends on whether the
  // reset arrives before the request is written.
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

test('a connection found gone by the request\'s write is not yet a daemon that accepts', async () => {
  // macOS reports a reset that arrives before the write this way.
  assert.equal(await accepting('ws://127.0.0.1:1/ws', failingWith(coded('EPIPE')), new AbortController().signal), null);
});

test('any other connect failure is the probe\'s own', async () => {
  const failure = coded('EACCES');
  await assert.rejects(accepting('ws://127.0.0.1:1/ws', failingWith(failure), new AbortController().signal),
    error => error === failure);
});

test('a probe whose signal has already aborted rejects with its reason and opens no socket', async () => {
  let opened = 0;
  const Counting = class extends failingWith(coded('ECONNREFUSED')) {
    constructor(url) { super(url); opened += 1; }
  };
  const controller = new AbortController();
  const reason = new Error('the start is failing');
  controller.abort(reason);
  await assert.rejects(accepting('ws://127.0.0.1:1/ws', Counting, controller.signal), sameAs(reason));
  assert.equal(opened, 0);
});
