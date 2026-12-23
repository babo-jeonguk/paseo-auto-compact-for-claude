// The plugin's log across the launches of the desktop app, which keeps one
// daemon log for all of them and stops its daemons itself. Each launch's part
// of the file is checked once that launch has stopped, so it holds what the
// plugin wrote while stopping too.
import { randomUUID } from 'node:crypto';
import { appendFile, open } from 'node:fs/promises';
import { logFiles, readRange } from '../simulation/daemon.mjs';
import { pluginLogEntries, wholeLog } from './common.mjs';

// A launch's part of the log cannot be shown whole, for one `reason`:
// - `origin`: the file no longer holds the launch's boundary, as after a rotation;
// - `shortened`: the file ends before bytes it was seen to hold;
// - `unfinished`: the stopped launch's last line never ended;
// - `malformed`: an entry of the plugin lacks what a plugin log entry holds;
// - `silent`: the plugin wrote nothing, though each load writes a line;
// - `worker`: more than one daemon worker wrote the entries;
// - `witness`: the file lacks an entry the running daemon had shown, or that
//   daemon showed none;
// - `unsealed`: the launch was never checked.
export class DesktopLogLost extends Error {
  name = 'DesktopLogLost';

  constructor(launch, reason) {
    super(`the plugin log of desktop launch ${launch} is not whole: ${reason}`);
    Object.assign(this, { launch, reason });
  }
}

// A plugin entry as Paseo's daemon writes it, with the worker that wrote it.
const recorded = ({ sequence, stream, message, pid }) => Number.isInteger(sequence) &&
  (stream === 'stdout' || stream === 'stderr') && typeof message === 'string' && Number.isInteger(pid);

// The log at `path`. The run calls `open()` before a launch and `ending()` to
// stop it; a launch opens only once the one before it is sealed. `entries()` is
// then the plugin's log of every launch. `openFile` is the file system's open.
export function desktopLog(path, { openFile = open } = {}) {
  const launches = [];
  const unsealed = () => launches.find(launch => launch.entries === null);
  // The bytes of `launch` from `from` to the end the file has now, read from a
  // file that still holds its boundary; one handle serves both, so a file put in
  // its place cannot.
  async function read({ number, boundary, at, origin }, from) {
    const handle = await openFile(path, 'r');
    try {
      const { size } = await handle.stat();
      if (!(await readRange(handle, at, origin)).equals(boundary)) throw new DesktopLogLost(number, 'origin');
      const part = await readRange(handle, from, size);
      if (from + part.length !== size) throw new DesktopLogLost(number, 'shortened');
      return part;
    } finally {
      await handle.close();
    }
  }
  // Checks the part of a launch whose daemon has stopped, against the entries
  // that daemon showed while it ran, and keeps its entries.
  async function seal(launch, witness) {
    const lost = reason => new DesktopLogLost(launch.number, reason);
    const text = (await read(launch, launch.origin)).toString('utf8');
    if (text !== '' && !text.endsWith('\n')) throw lost('unfinished');
    const entries = pluginLogEntries(text);
    if (entries.length === 0) throw lost('silent');
    if (!entries.every(recorded)) throw lost('malformed');
    if (entries.some(({ pid }) => pid !== entries[0].pid)) throw lost('worker');
    wholeLog(entries, launch.number);
    const kept = ({ sequence, stream, message }) => {
      const entry = entries[sequence - 1];
      return entry?.stream === stream && entry.message === message;
    };
    if (witness.length === 0 || !witness.every(kept)) throw lost('witness');
    launch.entries = entries;
  }
  return {
    // Marks where the next launch's part begins, and gives that offset.
    async open() {
      if (unsealed()) throw new DesktopLogLost(unsealed().number, 'unsealed');
      const number = launches.length + 1;
      const boundary = Buffer.from(`desktop launch ${number} ${randomUUID()}\n`);
      const at = await logFiles.size(path);
      await appendFile(path, boundary);
      const origin = at + boundary.length;
      launches.push({ number, boundary, at, origin, entries: null });
      return origin;
    },
    read: (_path, from) => read(launches.at(-1), from),
    // Ends the running launch: `live()` gives the running daemon's plugin log,
    // then `stop(seal)` stops the daemon and calls `seal` once it has stopped,
    // before anything else writes to the log.
    async ending(live, stop) {
      const launch = launches.at(-1);
      const witness = await live();
      await stop(() => seal(launch, witness));
      if (launch.entries === null) throw new DesktopLogLost(launch.number, 'unsealed');
    },
    entries() {
      if (unsealed()) throw new DesktopLogLost(unsealed().number, 'unsealed');
      return launches.flatMap(launch => launch.entries);
    },
  };
}
