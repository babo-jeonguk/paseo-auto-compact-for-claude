// A program the process-helper tests start, as a file so lint checks it like
// any other test code. Each line it prints is `<what> <value>`.
//
//   tree         makes a folder in the system temp directory, starts a
//                grandchild that shares its output, prints both PIDs and the
//                folder, and runs until it is killed
//   orphan       starts a grandchild that shares its output, prints both PIDs
//                and exits 0, leaving the grandchild holding the output open
//                where the platform lets it outlive its parent
//   exit <code>  prints `ran` and exits with that code
//   stay         prints its PID and runs until it is killed, with no child
//   mute         closes the output pipe it was given as fd 3 and runs until it
//                is killed, with no child. Not fds 1 and 2: on Windows, libuv's
//                close leaves fds 0 to 2 open, so their pipes never end
//   held <port>  connects to a test's tether (tests/support/tether.ts) on that
//                port, prints its PID, and runs until the connection closes
//   abandon <port>
//                starts a `held` grandchild that shares its output but is
//                detached, so it is outside the child's process group on
//                POSIX and outside the child's job object on Windows, prints
//                both PIDs and exits 0, leaving the grandchild holding the
//                output open where no tree end reaches it
//   escape <port>
//                does as `abandon`, but keeps running until it is killed
import { spawn } from 'node:child_process';
import { closeSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// A listening socket keeps the process running whatever happens to its input,
// which Node closes when the process that started it exits.
const stay = () => createServer().listen(0, '127.0.0.1');

const [mode, value] = process.argv.slice(2);
// Starts a detached `held` grandchild on the tether at `value` that shares
// this process's output, and prints this PID once the grandchild is held.
const detach = () => new Promise(resolve => {
  const held = spawn(process.execPath, [fileURLToPath(import.meta.url), 'held', value],
    { stdio: ['ignore', 'inherit', 'inherit', 'ipc'], detached: true, windowsHide: true });
  held.once('message', () => {
    console.log(`child ${process.pid}`);
    held.disconnect();
    resolve();
  });
});
if (mode === 'exit') {
  console.log('ran');
  process.exit(Number(value));
} else if (mode === 'tree') {
  console.log(`folder ${await mkdtemp(join(tmpdir(), 'compact-child-made-'))}`);
  spawn(process.execPath, [fileURLToPath(import.meta.url), 'leaf'], { stdio: 'inherit', windowsHide: true });
  console.log(`child ${process.pid}`);
  stay();
} else if (mode === 'orphan') {
  // Exits once the grandchild has printed its PID, so the test sees both.
  const leaf = spawn(process.execPath, [fileURLToPath(import.meta.url), 'leaf'],
    { stdio: ['inherit', 'inherit', 'inherit', 'ipc'], windowsHide: true });
  leaf.once('message', () => {
    console.log(`child ${process.pid}`);
    process.exit(0);
  });
} else if (mode === 'stay') {
  console.log(`child ${process.pid}`);
  stay();
} else if (mode === 'mute') {
  closeSync(3);
  stay();
} else if (mode === 'held') {
  const line = connect(Number(value), '127.0.0.1', () => {
    console.log(`held ${process.pid}`);
    process.send?.('ready');
  });
  line.once('close', () => { process.exit(0); });
  // The test cutting the line may reset it; the close that follows ends this
  // process. Anything else fails it.
  line.on('error', error => { if (error.code !== 'ECONNRESET') throw error; });
} else if (mode === 'abandon') {
  await detach();
  process.exit(0);
} else if (mode === 'escape') {
  await detach();
  stay();
} else if (mode === 'leaf') {
  console.log(`grandchild ${process.pid}`);
  process.send?.('ready');
  stay();
} else {
  throw new Error(`Unknown mode: ${mode}`);
}
