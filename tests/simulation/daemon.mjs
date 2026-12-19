// The daemon processes of every start, and the port each daemon bound (Table A
// of the run's design). A daemon is told to listen on port 0 and logs the port
// it bound; a start reads only what its daemon wrote after the start began,
// registers every port as it reads it, and is ready when the newest port it
// read accepts. Every process a start launches is owned from its spawn until a
// stop of it succeeds, and every stop attempt is one evidence entry.
//
// What a start launches varies (the seam): an adapter
// `{ name, log, logOrigin(), launch(ctx), ready?(signal), bound?(port, ctx), quit?(ctx) }`.
// - `log` is the file the start's daemon logs to.
// - `logOrigin()` is the byte offset where this start's lines begin.
// - `launch(ctx)` starts the processes through `ctx.spawn(name, command, args,
//   options, { critical, stop })`, which owns a process before it returns:
//   `critical` says its exit fails a start still waiting, and `stop(tracked,
//   { mode, target })` is how it is stopped. `ctx.adoptPid(name, pid, options)`
//   owns a process the harness did not spawn, stopped through stopPid.
// - `ready(signal)` is the adapter's own readiness, run alongside the log
//   reading until the start's one deadline; it checks `signal` before each
//   action, so nothing it does starts once the start is failing.
// - `bound(port, ctx)` is offered each new listening line until it adopts the
//   daemon that bound it (returns true); an adapter with `bound` is ready only
//   once the newest line's daemon is adopted.
// - `quit(ctx)` runs before the processes are stopped.
import { open, stat } from 'node:fs/promises';
import { failureOf } from '../../shared/wait-all.ts';
import { MINUTE_MS, SECOND_MS } from '../../shared/units.ts';
import { hasExited, spawnTracked, stopPid } from './process-tree.mjs';
import { TimedOut, bounded, pause } from './scope.mjs';

// How often a waiting start reads its log and probes the newest port.
export const DAEMON_POLL_MS = 150;
// How long the adapter's readiness may take to end once a start is failing,
// and how long its quit may take.
const READY_END_MS = 15 * SECOND_MS;
const QUIT_MS = 30 * SECOND_MS;
// How long a probe of a port no daemon was adopted for may take at a stop.
const UNOWNED_PROBE_MS = 5 * SECOND_MS;
// The owner's release: every start's stops, each at its own limits.
const DAEMONS_RELEASE_MS = 5 * MINUTE_MS;

// A start did not become ready: its critical process exited (`exited`) or its
// deadline passed (`deadline`). `lines` are the listening lines it read, in
// order, `accepted` the line whose probe accepted, and `adapterReady` whether
// the adapter said it was ready.
export class DaemonNotReady extends Error {
  name = 'DaemonNotReady';

  constructor(reason) {
    super(reason === 'exited' ? 'The daemon exited before it was ready; inspect its log' : 'The daemon was not ready in time');
    this.reason = reason;
    this.lines = [];
    this.accepted = null;
    this.adapterReady = false;
  }

  // What the start had seen when it failed.
  seen(record) {
    Object.assign(this, { lines: record.lines.slice(), accepted: record.accepted, adapterReady: record.adapterReady });
    return this;
  }
}

// A port a start's log names still accepts at its stop, and no process the
// run owns bound it: the stop cannot tell whose it is, so it fails closed.
export class DaemonUnowned extends Error {
  name = 'DaemonUnowned';

  constructor(port) {
    super(`Port ${port} still accepts connections and no daemon the run owns bound it`);
    this.port = port;
  }
}

// The port a daemon's complete log line says it bound, or null for any other
// line: Paseo logs `Server listening on http://<host>:<port>` with the port.
export function listeningPort(line) {
  if (!line.startsWith('{')) return null;
  let entry;
  try {
    entry = JSON.parse(line);
  } catch (error) {
    // A complete line that is not JSON is another program's text.
    if (error instanceof SyntaxError) return null;
    throw error;
  }
  return typeof entry.msg === 'string' && entry.msg.startsWith('Server listening on http') && Number.isInteger(entry.port)
    ? entry.port : null;
}

// The log through the real file system: its size (0 while it does not exist)
// and its bytes from an offset.
export const logFiles = {
  async size(path) {
    try {
      return (await stat(path)).size;
    } catch (error) {
      if (error.code === 'ENOENT') return 0;
      throw error;
    }
  },
  async read(path, from) {
    let handle;
    try {
      handle = await open(path, 'r');
    } catch (error) {
      if (error.code === 'ENOENT') return Buffer.alloc(0);
      throw error;
    }
    try {
      const { size } = await handle.stat();
      const bytes = Buffer.alloc(Math.max(0, size - from));
      const { bytesRead } = await handle.read(bytes, 0, bytes.length, from);
      return bytes.subarray(0, bytesRead);
    } finally {
      await handle.close();
    }
  },
};

// The ports of the complete lines written to `path` since `offset`, a read at
// a time: a line still being written is read once it ends.
function logReader(files, path, offset) {
  let at = offset;
  return async () => {
    const fresh = await files.read(path, at);
    const end = fresh.lastIndexOf(0x0a);
    if (end < 0) return [];
    at += end + 1;
    return fresh.subarray(0, end).toString('utf8').split('\n').map(line => listeningPort(line.replace(/\r$/, ''))).filter(port => port !== null);
  };
}

// The owner of every daemon start of one fixture or launcher. It registers
// one release on `scope`, which stops every process still owned; a caller
// registers its own release after it, so that one runs first. `probe(port,
// signal)` answers whether a port's daemon accepts: true, null for not yet,
// or its own failure. `files` reads the log (logFiles by default).
export function daemonOwner(scope, { probe, files = logFiles }) {
  const run = scope.run;
  const clock = run.clock;
  // Each start's way to stop what it still owns, in the order of the starts.
  const releases = [];
  let count = 0;
  scope.add('daemons', async () => {
    const failures = [];
    for (const release of releases.slice().reverse()) {
      try {
        await release();
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length > 0) throw failureOf(failures);
  }, { ms: DAEMONS_RELEASE_MS });

  // Stops each process of `owned` not yet stopped, newest first; each attempt
  // is one evidence entry, and a process whose stop failed stays owned.
  async function stopOwned(start, owned, mode, target) {
    const failures = [];
    for (const entry of owned.slice().reverse()) {
      if (entry.stopped || !await entry.spawned) continue;
      entry.attempts += 1;
      const attempt = { start, process: entry.name, attempt: entry.attempts, mode };
      try {
        const outcome = await entry.stop({ mode, target });
        run.evidence.daemonStops.push({ ...attempt, outcome });
        entry.stopped = true;
      } catch (error) {
        run.evidence.daemonStops.push({ ...attempt, error });
        failures.push(error);
      }
    }
    return failures;
  }

  async function start(adapter, { readyMs }) {
    if (typeof adapter.logOrigin !== 'function')
      throw new TypeError(`start of ${adapter.name} needs its adapter's logOrigin`);
    run.signal.throwIfAborted();
    const number = ++count;
    const record = { start: number, adapter: adapter.name, lines: [], accepted: null, adapterReady: false,
      superseded: [], replacedAfterReady: [], unadopted: [] };
    run.evidence.daemonStarts.push(record);
    const owned = [];
    // The start's own signal: aborted when it fails, whatever the cause; and
    // the signal of its critical processes ending, which aborts it at once.
    const controller = new AbortController();
    const exits = new AbortController();
    let phase = 'launching';
    let candidate = null;
    // Lines `bound` has yet to adopt the daemon of.
    const unadopted = [];
    let quitDone = false;

    const ctx = {
      spawn(name, command, args, options, { critical = false, stop }) {
        if (run.signal.aborted) return Promise.reject(run.signal.reason);
        if (controller.signal.aborted) return Promise.reject(controller.signal.reason);
        // spawnTracked spawns before it first awaits, so the process is owned
        // in the same step it starts in.
        const spawning = spawnTracked(run, name, command, args, options);
        const entry = { name, critical, tracked: null, attempts: 0, stopped: false, stop: how => stop(entry.tracked, how) };
        entry.spawned = spawning.then(tracked => {
          entry.tracked = tracked;
          if (critical) {
            tracked.exited.then(() => {
              if (phase === 'launching' || phase === 'waiting')
                exits.abort(new DaemonNotReady('exited').seen(record));
            });
          }
          return true;
        }, error => {
          owned.splice(owned.indexOf(entry), 1);
          run.evidence.daemonStops.push({ start: number, process: name, spawned: false, error });
          return false;
        });
        owned.push(entry);
        return spawning;
      },
      adoptPid(name, pid, options) {
        owned.push({ name, critical: false, tracked: { pid }, attempts: 0, stopped: false, spawned: Promise.resolve(true),
          stop: () => stopPid(run, name, pid, options) });
      },
    };
    // Where this start's lines begin, read inside the start's deadline and
    // before its launch empties a reused log.
    let readLines = null;
    // Reads the lines written since the last read: each port is registered at
    // once, and while the start waits the newest line is the candidate. A start
    // that failed before its origin was read has no lines to read.
    const newLines = async () => {
      if (!readLines) return;
      for (const port of await readLines()) {
        run.port(port, `daemon start ${number}`);
        const line = { seq: record.lines.length + 1, port };
        record.lines.push(line);
        if (phase === 'launching' || phase === 'waiting') candidate = line;
        else if (phase === 'ready' || phase === 'stopping') record.replacedAfterReady.push(port);
        if (adapter.bound) unadopted.push(line);
      }
    };
    // Offers each line whose daemon is not adopted yet to `bound`, once a poll.
    const offer = async () => {
      for (const line of unadopted.slice()) {
        if (await adapter.bound(line.port, ctx)) unadopted.splice(unadopted.indexOf(line), 1);
      }
    };
    const adopted = line => !adapter.bound || !unadopted.includes(line);
    const criticalExited = () => owned.some(entry => entry.critical && entry.tracked && hasExited(entry.tracked.child));

    let readiness = null, readyOutcome = null, readinessWait = null;
    const waiting = async signal => {
      signal.addEventListener('abort', () => { controller.abort(signal.reason); }, { once: true });
      readLines = logReader(files, adapter.log, await adapter.logOrigin());
      controller.signal.throwIfAborted();
      await adapter.launch(ctx);
      controller.signal.throwIfAborted();
      phase = 'waiting';
      if (adapter.ready) {
        readinessWait = new AbortController();
        const started = run.start(`readiness of ${adapter.name}`, () => adapter.ready(controller.signal));
        readiness = started.wait({ ms: Infinity, clock, signal: readinessWait.signal }).then(
          () => { record.adapterReady = true; readyOutcome = { ok: true }; return { ok: true }; },
          error => { readyOutcome = { ok: false, error }; return { ok: false, error }; });
      }
      for (;;) {
        if (readyOutcome && !readyOutcome.ok) throw readyOutcome.error;
        if (criticalExited()) throw new DaemonNotReady('exited').seen(record);
        await newLines();
        await offer();
        if (candidate && record.accepted !== candidate.seq) {
          const tested = candidate;
          const answer = await probe(tested.port, controller.signal);
          await newLines();
          if (candidate !== tested) record.superseded.push(tested.seq);
          else if (answer) record.accepted = tested.seq;
        }
        if (candidate && record.accepted === candidate.seq && adopted(candidate) && (!adapter.ready || record.adapterReady)) {
          const chosen = candidate;
          await newLines();
          if (criticalExited()) throw new DaemonNotReady('exited').seen(record);
          if (readyOutcome && !readyOutcome.ok) throw readyOutcome.error;
          if (candidate === chosen && record.accepted === chosen.seq && adopted(chosen)) return chosen;
        }
        await pause(DAEMON_POLL_MS, { signal: controller.signal, clock });
      }
    };

    // Quits, stops what is still owned and reads the log one last time, then
    // stops what that last read adopted; the failures of each, none instead of
    // another.
    const wind = async (mode, target) => {
      const failures = [];
      if (adapter.quit && !quitDone) {
        try {
          await bounded(`quit of ${adapter.name}`, () => adapter.quit(ctx), { ms: QUIT_MS, clock, owner: run });
          quitDone = true;
        } catch (error) {
          failures.push(error);
        }
      }
      failures.push(...await stopOwned(number, owned, mode, target));
      const beforeRead = owned.length;
      try {
        await newLines();
        await offer();
      } catch (error) {
        failures.push(error);
      }
      failures.push(...await stopOwned(number, owned.slice(beforeRead), mode, target));
      return failures;
    };

    const deadline = new DaemonNotReady('deadline');
    const startSignal = AbortSignal.any([run.signal, exits.signal]);
    let chosen;
    try {
      chosen = await bounded(`start ${number} of ${adapter.name}`, waiting, { ms: readyMs, signal: startSignal, clock, owner: run, deadline });
    } catch (cause) {
      phase = 'failing';
      if (cause === deadline) deadline.seen(record);
      controller.abort(cause);
      const failures = [];
      if (readiness) {
        const timer = clock.setTimeout(() => {
          readinessWait.abort(new TimedOut(`readiness of ${adapter.name}`, READY_END_MS));
        }, READY_END_MS);
        const outcome = await readiness;
        clock.clearTimeout(timer);
        if (!outcome.ok && outcome.error !== cause && outcome.error !== controller.signal.reason) failures.push(outcome.error);
      }
      failures.push(...await wind({}, null));
      record.error = cause;
      releases.push(async () => {
        const left = await stopOwned(number, owned, {}, null);
        if (left.length > 0) throw failureOf(left);
      });
      throw failures.length > 0 ? failureOf([cause, ...failures]) : cause;
    }
    phase = 'ready';
    const target = `127.0.0.1:${chosen.port}`;
    record.target = target;
    let stopping = null;
    const stopInstance = async mode => {
      phase = 'stopping';
      const failures = await wind(mode, target);
      for (const line of unadopted) {
        record.unadopted.push(line.port);
        try {
          if (await bounded(`probe of port ${line.port}`, signal => probe(line.port, signal), { ms: UNOWNED_PROBE_MS, clock, owner: run }))
            failures.push(new DaemonUnowned(line.port));
        } catch (error) {
          failures.push(error);
        }
      }
      unadopted.length = 0;
      if (failures.length > 0) throw failureOf(failures);
    };
    const instance = {
      target, port: chosen.port,
      // A stop that comes while one is running joins it; after a failed one,
      // the next stop retries only what is still owned.
      stop(mode = {}) {
        stopping ??= stopInstance(mode).finally(() => { stopping = null; });
        return stopping;
      },
    };
    releases.push(() => (owned.some(entry => !entry.stopped) || stopping ? instance.stop() : undefined));
    return instance;
  }

  return { start };
}
