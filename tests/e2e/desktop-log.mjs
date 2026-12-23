// The plugin's log across the launches of the desktop app, which keeps one
// daemon log for all of them and stops its daemons itself. Each launch's part
// of the file is checked once that launch has stopped, so it holds what the
// plugin wrote while stopping too.
import { randomUUID } from 'node:crypto';
import { appendFile, open } from 'node:fs/promises';
import { logFiles } from '../simulation/daemon.mjs';
import { pluginLogEntries, wholeLog } from './common.mjs';

// A launch's part of the log cannot be shown whole, for one `reason`:
// - `origin`: the file no longer holds the launch's boundary, as after a rotation;
// - `unfinished`: the stopped launch's last line never ended;
// - `silent`: the plugin wrote nothing, though each load writes a line;
// - `witness`: the file lacks an entry the running daemon had shown, or no
//   running daemon was asked;
// - `unsealed`: the launch was never checked.
export class DesktopLogLost extends Error {
  name = 'DesktopLogLost';

  constructor(launch, reason) {
    super(`the plugin log of desktop launch ${launch} is not whole: ${reason}`);
    Object.assign(this, { launch, reason });
  }
}

// The log at `path`, in the order the run calls: `open()` before a launch,
// `witness(entries)` with the running daemon's plugin log just before the app
// is closed, `seal()` once its daemon has stopped. `entries()` is then the
// plugin's log of every launch.
export function desktopLog(path) {
  const launches = [];
  // The bytes from `from` on, read from a file that still holds the launch's
  // boundary; one handle serves both, so a file put in its place cannot.
  async function read(from) {
    const { number, boundary, at } = launches.at(-1);
    const handle = await open(path, 'r');
    try {
      const { size } = await handle.stat();
      const part = Buffer.alloc(Math.max(0, size - at));
      const { bytesRead } = await handle.read(part, 0, part.length, at);
      if (!part.subarray(0, boundary.length).equals(boundary)) throw new DesktopLogLost(number, 'origin');
      return part.subarray(from - at, bytesRead);
    } finally {
      await handle.close();
    }
  }
  return {
    // Marks where the next launch's part begins, and gives that offset.
    async open() {
      const number = launches.length + 1;
      const boundary = Buffer.from(`desktop launch ${number} ${randomUUID()}\n`);
      const at = await logFiles.size(path);
      await appendFile(path, boundary);
      launches.push({ number, boundary, at, origin: at + boundary.length, witness: [], entries: null });
      return at + boundary.length;
    },
    read: (_path, from) => read(from),
    witness(entries) { launches.at(-1).witness = entries; },
    async seal() {
      const launch = launches.at(-1);
      const text = (await read(launch.origin)).toString('utf8');
      if (text !== '' && !text.endsWith('\n')) throw new DesktopLogLost(launch.number, 'unfinished');
      const entries = wholeLog(pluginLogEntries(text), launch.number);
      if (entries.length === 0) throw new DesktopLogLost(launch.number, 'silent');
      const kept = ({ sequence, stream, message }) => {
        const entry = entries[sequence - 1];
        return entry?.stream === stream && entry.message === message;
      };
      if (launch.witness.length === 0 || !launch.witness.every(kept)) throw new DesktopLogLost(launch.number, 'witness');
      launch.entries = entries;
    },
    entries() {
      const open = launches.find(launch => launch.entries === null);
      if (open) throw new DesktopLogLost(open.number, 'unsealed');
      return launches.flatMap(launch => launch.entries);
    },
  };
}
