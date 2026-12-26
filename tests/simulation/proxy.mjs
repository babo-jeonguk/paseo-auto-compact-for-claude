import { createServer, request } from 'node:http';
import { connect } from 'node:net';
import { failureOf } from '../../shared/wait-all.ts';
import { peerGone } from './peer-gone.mjs';
import { listenLoopback } from './scope.mjs';

// Whether a connection was cut or its other end went away. The scenarios cut
// connections and restart the daemon on purpose, so these are an outcome the
// client under test must handle, not a failure of the proxy.
const connectionEnded = error => peerGone(error) || error.code === 'ERR_STREAM_PREMATURE_CLOSE';

// A forwarding proxy to the daemon whose endpoint `target()` gives when a
// request or an upgrade comes in, so a client stays on its URL across a
// daemon restart that bound another port; while `target()` gives null (no
// daemon is ready) it still listens, answers a request with 503 and closes an
// upgrade's connection. Cutting its sockets leaves the daemon reachable by the
// fixture's own client, so the state can change while the proxy's client is
// offline.
export async function connectionProxy(ports, target) {
  let online = true, disconnects = 0;
  const sockets = new Set(), tunnels = new Set();
  // Any other error of a connection is kept, and fails the proxy's close.
  const failures = [];
  const ended = error => { if (!connectionEnded(error)) failures.push(error); };
  // The daemon's host and port now, or null when there is none.
  const endpoint = () => {
    const current = target();
    if (current === null) return null;
    const at = current.lastIndexOf(':');
    return { host: current.slice(0, at), port: Number(current.slice(at + 1)) };
  };
  const server = createServer((incoming, outgoing) => {
    const daemon = endpoint();
    if (!online || !daemon) { outgoing.writeHead(503).end(); return; }
    const { host, port } = daemon;
    const forward = request({ hostname: host, port, method: incoming.method, path: incoming.url,
      headers: incoming.headers }, response => {
      outgoing.writeHead(response.statusCode, response.headers); response.pipe(outgoing);
    });
    forward.on('error', error => { ended(error); outgoing.destroy(); }); incoming.pipe(forward);
  });
  server.on('error', error => failures.push(error));
  server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  server.on('upgrade', (req, socket, head) => {
    const daemon = endpoint();
    if (!online || !daemon) { socket.destroy(); return; }
    const upstream = connect(daemon.port, daemon.host, () => {
      upstream.write(`${req.method} ${req.url} HTTP/${req.httpVersion}\r\n` +
        Object.entries(req.headers).map(([key, value]) => `${key}: ${value}\r\n`).join('') + '\r\n');
      if (head.length) upstream.write(head);
      socket.pipe(upstream); upstream.pipe(socket);
    });
    tunnels.add(upstream); upstream.on('close', () => tunnels.delete(upstream));
    upstream.on('error', error => { ended(error); socket.destroy(); });
    socket.on('error', error => { ended(error); upstream.destroy(); });
    socket.on('close', () => upstream.destroy());
  });
  await listenLoopback(ports, server, 'connection proxy');
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    get disconnects() { return disconnects; },
    offline() { online = false; disconnects++; for (const socket of [...sockets, ...tunnels]) socket.destroy(); },
    online() { online = true; },
    async close() {
      for (const socket of [...sockets, ...tunnels]) socket.destroy();
      await new Promise(done => { server.close(error => { if (error) failures.push(error); done(); }); });
      if (failures.length > 0) throw failureOf(failures);
    },
  };
}
