// The daemon processes of every start, and the port each daemon bound (Table A
// of the run's design). A daemon is told to listen on port 0 and logs the port
// it bound; a start reads only what its daemon wrote after the start began,
// registers every port as it reads it, and is ready when the newest port it
// read accepts. Every process a start launches is owned from its spawn until a
// stop of it succeeds, and every stop attempt is one evidence entry.
//
// Each start has one scanner: its log cursor, line sequence, candidate and
// unadopted lines belong to it, and every read and offer of the start's log
// runs through its serial queue, so no two operations touch them at once.
//
// What a start launches varies (the seam): an adapter
// `{ name, log, logOrigin(), readLog?(path, from), launch(ctx), ready?(signal), bound?(port, ctx), quit?(ctx) }`.
// - `log` is the file the start's daemon logs to.
// - `logOrigin()` is the byte offset where this start's lines begin, true
//   before the start reads anything: an adapter whose launch would empty the
//   log empties it here, so a failed launch leaves no earlier run's lines.
// - `readLog(path, from)` reads the log's bytes in place of the owner's
//   `files`, for an adapter whose log must prove it is still the one
//   `logOrigin()` measured.
// - `launch(ctx)` starts the processes through `ctx.spawn(name, command, args,
//   options, { critical, stop })`, which owns a process before it returns:
//   `critical` says its exit fails a start still waiting, and `stop(tracked,
//   { mode, target })` is how it is stopped. `ctx.adoptPid(name, pid, options)`
//   owns a process the harness did not spawn, stopped through stopPid.
//   `launch` and every `bound` offered while the start launches and waits get
//   `ctx.signal`, the start's one foreground signal, aborted with the start's
//   cause; the terminal callbacks — `quit(ctx)`, a `bound` offered by a stop,
//   the failing drain or the release — get a `ctx` whose `signal` is
//   `undefined` and run on their own limits. Both contexts reach the same
//   `spawn` and `adoptPid`; a foreground spawn also refuses once the start is
//   cut.
// - `ready(signal)` is the adapter's own readiness, run alongside the log
//   reading until the start's one deadline; it checks `signal` before each
//   action, so nothing it does starts once the start is failing.
// - `bound(port, ctx)` is offered each new listening line until it adopts the
//   daemon that bound it (returns true); an adapter with `bound` is ready only
//   once the newest line's daemon is adopted.
// - `quit(ctx)` runs before the processes are stopped.
import { open, stat } from 'node:fs/promises';
import { createQueue } from '../../shared/queue.ts';
import { failureOf } from '../../shared/wait-all.ts';
import { MINUTE_MS, SECOND_MS } from '../../shared/units.ts';
import { hasExited, spawnTracked, stopPid } from './process-tree.mjs';
import { TimedOut, bounded, pause } from './scope.mjs';

// How often a waiting start reads its log and probes the newest port.
export const DAEMON_POLL_MS = 150;
// How long a failed start waits for the terminal drain queued behind a scan
// that is still open: one `bound` call on a slow app can take that long before
// it answers, and the drain cannot touch the log until that scan lets go.
export const DRAIN_SCAN_MS = 10 * SECOND_MS;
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

// The bytes of the open file `handle` from `from` up to `to`, fewer only when
// the file ends before `to`. One read may give fewer bytes than it asked for,
// so the range is read until it is full or a read gives none.
export async function readRange(handle, from, to) {
  const bytes = Buffer.alloc(Math.max(0, to - from));
  let filled = 0;
  while (filled < bytes.length) {
    const { bytesRead } = await handle.read(bytes, filled, bytes.length - filled, from + filled);
    if (bytesRead === 0) break;
    filled += bytesRead;
  }
  return bytes.subarray(0, filled);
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
      return await readRange(handle, from, (await handle.stat()).size);
    } finally {
      await handle.close();
    }
  },
};

// The ports of the complete lines written to `path` since `offset`, a read at
// a time: a line still being written is read once it ends.
function logReader(read, path, offset) {
  let at = offset;
  return async () => {
    const fresh = await read(path, at);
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
  async function stopOwned(start, owned, mode, target, { retryOwn = false, ownOnly = false } = {}) {
    const failures = [];
    for (const entry of owned.slice().reverse()) {
      if (ownOnly && !entry.stopWork) continue;
      // A process with a stop of its own (a late adoption, K5) has that one
      // stop: it is joined, never run beside it, and its failure reaches the
      // owner through that stop. Only the owner's release tries it again.
      if (entry.stopWork) {
        await entry.stopWork.join({ ms: Infinity, clock });
        if (!retryOwn) continue;
      }
      if (entry.stopped || !await entry.spawned) continue;
      const error = await attemptStop(start, entry, mode, target);
      if (error !== null) failures.push(error);
    }
    return failures;
  }

  // One stop attempt of one entry, as one evidence entry: its failure, or null.
  // A process whose stop failed stays owned.
  async function attemptStop(start, entry, mode, target) {
    entry.attempts += 1;
    const attempt = { start, process: entry.name, attempt: entry.attempts, mode };
    try {
      const outcome = await entry.stop({ mode, target });
      run.evidence.daemonStops.push({ ...attempt, outcome });
      entry.stopped = true;
      return null;
    } catch (error) {
      run.evidence.daemonStops.push({ ...attempt, error });
      return error;
    }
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
    // Lines `bound` has yet to adopt the daemon of, keyed by their sequence.
    const unadopted = new Map();
    let quitDone = false;
    let released = false;
    // The stop a wind is running now, so an adoption during it takes that
    // wind's mode and target.
    let windContext = null;
    // Where this start's lines begin, read inside the start's deadline and
    // before its launch empties a reused log.
    let readLines = null;

    const pollName = `poll scan of start ${number} of ${adapter.name}`;
    const rereadName = `reread of start ${number} of ${adapter.name}`;
    const readyName = `ready recheck of start ${number} of ${adapter.name}`;
    const drainName = `drain of start ${number} of ${adapter.name}`;

    const lateAdoption = () => phase === 'failing' || phase === 'stopping' || released;

    // Stops one entry as its own attempt and rejects with its failures.
    async function stopEntry(entry, mode, target) {
      if (!await entry.spawned) return;
      const error = await attemptStop(number, entry, mode, target);
      if (error !== null) throw error;
    }

    // An adoption that lands while the start is failing or stopping, or after
    // its release, owns its process: it gets its own tracked stop at once, and
    // a wind in progress joins it (K5).
    function ownStop(entry) {
      if (entry.stopWork) return;
      const { mode, target } = windContext ?? { mode: {}, target: null };
      entry.stopWork = run.start(`stop of ${entry.name}`, () => stopEntry(entry, mode, target));
    }

    const spawnProcess = (name, command, args, options, { critical = false, stop }) => {
      if (run.signal.aborted) return Promise.reject(run.signal.reason);
      // spawnTracked spawns before it first awaits, so the process is owned
      // in the same step it starts in.
      const spawning = spawnTracked(run, name, command, args, options);
      const entry = { name, critical, tracked: null, attempts: 0, stopped: false, stopWork: null,
        stop: how => stop(entry.tracked, how) };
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
      if (lateAdoption()) ownStop(entry);
      return spawning;
    };
    // A foreground spawn is cut with the start's own signal; the terminal
    // context has no foreground signal, so only the run's interrupt cuts it.
    const spawnOn = foreground => (name, command, args, options, stops) => {
      if (run.signal.aborted) return Promise.reject(run.signal.reason);
      if (foreground && controller.signal.aborted) return Promise.reject(controller.signal.reason);
      return spawnProcess(name, command, args, options, stops);
    };
    const adoptProcess = (name, pid, options) => {
      const entry = { name, critical: false, tracked: { pid }, attempts: 0, stopped: false, stopWork: null,
        spawned: Promise.resolve(true), stop: () => stopPid(run, name, pid, options) };
      owned.push(entry);
      if (lateAdoption()) ownStop(entry);
    };
    // The foreground context reaches the adapter while the start launches and
    // waits: its signal aborts with the start's cause.
    const foregroundCtx = { signal: controller.signal, spawn: spawnOn(true), adoptPid: adoptProcess };
    // The terminal callbacks get no foreground signal: their own limits bound
    // them, not a start that has already ended.
    const terminalCtx = { signal: undefined, spawn: spawnOn(false), adoptPid: adoptProcess };

    // The start's one scanner: its exclusive queue keeps every read and offer
    // of the log from touching the cursor, sequence or unadopted lines at the
    // same time (A-I6). `openOperation` names the one running, for the terminal
    // drain's limit.
    const scans = createQueue();
    let openOperation = null;
    const exclusive = (name, work) => scans.run(async () => {
      openOperation = name;
      try {
        return await work();
      } finally {
        openOperation = null;
      }
    });
    // Reads the lines written since the last read: each port is registered at
    // once, and while the start waits the newest line is the candidate. A
    // start that failed before its origin was read has no lines to read.
    const readNewLines = async () => {
      if (!readLines) return;
      for (const port of await readLines()) {
        run.port(port, `daemon start ${number}`);
        const line = { seq: record.lines.length + 1, port };
        record.lines.push(line);
        if (phase === 'launching' || phase === 'waiting') candidate = line;
        else if (phase === 'ready' || phase === 'stopping') record.replacedAfterReady.push(port);
        if (adapter.bound) unadopted.set(line.seq, line);
      }
    };
    // Offers each unadopted line once, in sequence order; a line stays
    // unadopted until `bound` says it adopted it.
    // A `bound` that fails for one line is that line's failure: the later
    // lines are still offered, and every failure is kept (K1, A-I7).
    const offerUnadopted = async ctx => {
      if (!adapter.bound) return;
      const failures = [];
      for (const line of [...unadopted.values()].sort((a, b) => a.seq - b.seq)) {
        try {
          if (await adapter.bound(line.port, ctx)) unadopted.delete(line.seq);
        } catch (error) {
          failures.push(error);
        }
      }
      if (failures.length > 0) throw failureOf(failures);
    };
    // A scan reads new complete lines, then offers each unadopted line once.
    const scan = (name, ctx) => exclusive(name, async () => {
      await readNewLines();
      await offerUnadopted(ctx);
    });
    // The reread after a probe and the ready recheck read under the same
    // scanner without offering again: offers belong to a scan, and these reads
    // only confirm or invalidate the candidate (S13).
    const reread = name => exclusive(name, readNewLines);
    const adopted = line => !adapter.bound || !unadopted.has(line.seq);
    const criticalExited = () => owned.some(entry => entry.critical && entry.tracked && hasExited(entry.tracked.child));

    // Records and probes every line no daemon was adopted for, at a start's
    // end: refusing is fine, accepting is a daemon this start does not own,
    // and a probe failure is its own. An unidentified process is never stopped.
    const probeUnadopted = async () => {
      const failures = [];
      const lines = [...unadopted.values()].sort((a, b) => a.seq - b.seq);
      unadopted.clear();
      for (const line of lines) {
        record.unadopted.push(line.port);
        try {
          if (await bounded(`probe of port ${line.port}`, signal => probe(line.port, signal),
            { ms: UNOWNED_PROBE_MS, clock, owner: run }))
            failures.push(new DaemonUnowned(line.port));
        } catch (error) {
          failures.push(error);
        }
      }
      return failures;
    };
    // The unadopted-line drain shared by a failed start's end and a stop:
    // scan once, offering each unadopted line once, then record and probe what
    // is still unadopted.
    const drainLines = async (name, ctx) => {
      const failures = [];
      try {
        await scan(name, ctx);
      } catch (error) {
        failures.push(error);
      }
      failures.push(...await probeUnadopted());
      return failures;
    };
    // Quits through the terminal context, once: its failure is its own.
    const quitOnce = async () => {
      if (!adapter.quit || quitDone) return [];
      try {
        await bounded(`quit of ${adapter.name}`, () => adapter.quit(terminalCtx), { ms: QUIT_MS, clock, owner: run });
        quitDone = true;
        return [];
      } catch (error) {
        return [error];
      }
    };
    // Quits, stops what is known, drains the log once more through the
    // scanner and joins any stop a late adoption started during that scan.
    // Each failure is kept, none instead of another.
    const wind = async (mode, target) => {
      const failures = [];
      windContext = { mode, target };
      try {
        failures.push(...await quitOnce());
        failures.push(...await stopOwned(number, owned, mode, target));
        failures.push(...await drainLines(drainName, terminalCtx));
        for (const entry of owned.slice()) {
          if (entry.stopWork) await entry.stopWork.join({ ms: Infinity, clock });
        }
      } finally {
        windContext = null;
      }
      return failures;
    };

    let readiness = null, readyOutcome = null, readinessWait = null;
    const assertWaiting = () => {
      if (phase !== 'waiting') throw controller.signal.reason;
      controller.signal.throwIfAborted();
    };
    const waiting = async signal => {
      signal.addEventListener('abort', () => { controller.abort(signal.reason); }, { once: true });
      readLines = logReader(adapter.readLog ?? files.read, adapter.log, await adapter.logOrigin());
      controller.signal.throwIfAborted();
      await adapter.launch(foregroundCtx);
      controller.signal.throwIfAborted();
      phase = 'waiting';
      assertWaiting();
      if (adapter.ready) {
        readinessWait = new AbortController();
        const started = run.start(`readiness of ${adapter.name}`, () => adapter.ready(controller.signal));
        readiness = started.wait({ ms: Infinity, clock, signal: readinessWait.signal }).then(
          () => { record.adapterReady = true; readyOutcome = { ok: true }; return { ok: true }; },
          error => { readyOutcome = { ok: false, error }; return { ok: false, error }; });
      }
      for (;;) {
        assertWaiting();
        if (readyOutcome && !readyOutcome.ok) throw readyOutcome.error;
        if (criticalExited()) throw new DaemonNotReady('exited').seen(record);
        await scan(pollName, foregroundCtx);
        assertWaiting();
        if (candidate && record.accepted !== candidate.seq) {
          const tested = candidate;
          const answer = await probe(tested.port, controller.signal);
          assertWaiting();
          await reread(rereadName);
          assertWaiting();
          if (candidate?.seq !== tested.seq) record.superseded.push(tested.seq);
          else if (answer) record.accepted = tested.seq;
        }
        if (candidate && record.accepted === candidate.seq && adopted(candidate) && (!adapter.ready || record.adapterReady)) {
          const chosen = candidate;
          await reread(readyName);
          // No await between these checks and the return: a failure that
          // landed while the reread ran is not committed over.
          if (phase !== 'waiting') throw controller.signal.reason;
          controller.signal.throwIfAborted();
          if (criticalExited()) throw new DaemonNotReady('exited').seen(record);
          if (readyOutcome && !readyOutcome.ok) throw readyOutcome.error;
          if (candidate?.seq === chosen.seq && record.accepted === chosen.seq && adopted(chosen)
            && (!adapter.ready || record.adapterReady))
            return chosen;
        }
        await pause(DAEMON_POLL_MS, { signal: controller.signal, clock });
      }
    };

    const deadline = new DaemonNotReady('deadline');
    const startSignal = AbortSignal.any([run.signal, exits.signal]);
    let chosen;
    try {
      chosen = await bounded(`start ${number} of ${adapter.name}`, waiting, { ms: readyMs, signal: startSignal, clock, owner: run, deadline });
    } catch (cause) {
      // The foreground is revoked first: nothing can commit to ready after
      // this, and the foreground signal aborts with the cause.
      phase = 'failing';
      if (cause === deadline) deadline.seen(record);
      controller.abort(cause);
      const failures = [];
      failures.push(...await quitOnce());
      failures.push(...await stopOwned(number, owned, {}, null));
      if (readiness) {
        const timer = clock.setTimeout(() => {
          readinessWait.abort(new TimedOut(`readiness of ${adapter.name}`, READY_END_MS));
        }, READY_END_MS);
        const outcome = await readiness;
        clock.clearTimeout(timer);
        if (!outcome.ok && outcome.error !== cause && outcome.error !== controller.signal.reason) failures.push(outcome.error);
      }
      // The terminal drain waits behind any scan still open, as one named
      // tracked work; on its limit the open scan is named and evidence kept.
      const drainLimit = new TimedOut(openOperation ?? drainName, DRAIN_SCAN_MS);
      const drainWork = run.start(drainName, async signal => {
        const drainFailures = await drainLines(drainName, terminalCtx);
        if (drainFailures.length === 0) return [];
        if (signal.aborted) throw failureOf(drainFailures);
        return drainFailures;
      });
      try {
        failures.push(...await drainWork.wait({ ms: DRAIN_SCAN_MS, clock, deadline: drainLimit }));
      } catch (error) {
        failures.push(error === drainLimit ? drainLimit : error);
      }
      record.error = cause;
      releases.push(async () => {
        released = true;
        // A late adoption's own stop is joined first, so no process gets two
        // stop attempts at once; one that failed is tried again here (I6).
        const left = await stopOwned(number, owned, {}, null, { retryOwn: true });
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
    releases.push(async () => {
      released = true;
      if (!owned.some(entry => !entry.stopped) && !stopping) return;
      // Whether the release joins a stop already running: only then may it
      // try again what that stop left owned (I5, I6). A stop it starts itself
      // is its one attempt. A late adoption whose own stop failed was never
      // tried by the release, so it always gets the release's one attempt
      // (I6, K5).
      const joining = stopping !== null;
      let failed = null;
      try {
        await instance.stop();
      } catch (error) {
        failed = { error };
      }
      const retryAll = failed !== null && joining;
      // One separately tracked attempt keeps the stop's failure beside its own.
      const retry = await run.start(`release retry of start ${number} of ${adapter.name}`,
        () => stopOwned(number, owned, {}, null, { retryOwn: true, ownOnly: !retryAll })).wait({ ms: Infinity, clock });
      const failures = [...(failed === null ? [] : [failed.error]), ...retry];
      if (failures.length > 0) throw failureOf(failures);
    });
    return instance;
  }

  return { start };
}
