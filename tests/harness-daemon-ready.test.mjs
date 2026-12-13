// The simulation fixture's readiness probe (accepting in
// tests/simulation/fixture.mjs): a daemon that is not taking WebSocket
// connections yet is "not yet" (null), so the fixture's wait polls it again.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:net';
import { once } from 'node:events';
import WebSocket from 'ws';
import { accepting } from './simulation/fixture.mjs';
import { cleanupScope } from './support/scope.ts';

// A TCP server on a free local port, closed when the test ends.
async function listening(scope, onConnection) {
  const server = createServer(onConnection);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  scope.defer(() => new Promise(resolve => server.close(() => resolve())));
  return server.address().port;
}

test('a connection the port accepts and then resets is not yet a daemon that accepts', async (t) => {
  // Windows does this to a connection that reaches a force-stopped daemon's
  // listener while it is torn down, or a daemon still starting.
  const port = await listening(cleanupScope(t), socket => socket.resetAndDestroy());
  assert.equal(await accepting(`ws://127.0.0.1:${port}/ws`, WebSocket, new AbortController().signal), null);
});

test('a port nothing listens on is not yet a daemon that accepts', async () => {
  // A port just released by a server of this test refuses.
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise(resolve => server.close(() => resolve()));
  assert.equal(await accepting(`ws://127.0.0.1:${port}/ws`, WebSocket, new AbortController().signal), null);
});
