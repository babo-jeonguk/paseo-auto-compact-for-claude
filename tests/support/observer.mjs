import assert from 'node:assert/strict';
import { registerObserver } from '../../server/observer/observer-source.mjs';
import { LedgerSchema } from '../../server/observer/observer-ledger.ts';
import { ReceiptSchema } from '../../server/observer/receipt-files.ts';
import { OBSERVER_FILE_MAX_BYTES, parseCheckedState, parseModFaults } from '../../shared/observer.ts';
import { gate } from './gate.ts';
import { modRuntime } from './mod.ts';
import { cleanupScope } from './scope.ts';
import { testClock } from './test-clock.ts';

// The observer's files, as session open lays them out.
export const LEDGER = '/launch/ledger.json';
export const REQUEST = '/launch/request.json';
export const RECEIPTS = '/receipts';
export const receiptPath = id => `${RECEIPTS}/${encodeURIComponent(id)}.json`;

// The observer's fixed texts (design record §2.3 Terms).
export const TEXT = {
  VERIFY: 'Auto Compact could not verify the reservation',
  REOPEN: 'Auto Compact could not read its reservation. Reopen this conversation, then run /compact again.',
  CANCELLED: 'Auto Compact cancelled its pending /compact. Run /compact again to compact manually.',
  NOT_OBSERVED: 'Compaction completion could not be observed',
  NOT_COMPLETED: 'Claude returned without completing compaction',
  SUPERSEDED: 'Another /compact started before this one was observed',
  QUERY_RESTARTED: 'Claude query restarted before compaction ran',
};
export const CONFIRMATION_WINDOW_MS = 10_000;
export const CONFIRMATION_READ_INTERVAL_MS = 500;
export const HEARTBEAT_MS = 5_000;

const usage = { input_tokens: 100, cache_read_input_tokens: 100, cache_creation_input_tokens: 0 };

// The observer registered on the fake Mod runtime (tests/support/mod.ts) on
// the shared test clock, with the files session open creates (`{}` for the
// ledger and the request). When the test ends, every ledger and receipt value
// the observer wrote is read with the server's own readers (M7), each
// attributed record leaves `running` once and keeps its result (M3), and no
// timer callback let an error reach the runtime.
export function observerFixture(t, { env = {}, settings = {}, launchId = 'launch-1', files = {} } = {}) {
  const clock = testClock();
  const scope = cleanupScope(t);
  const mod = modRuntime(clock, scope);
  mod.environment(env);
  mod.settings(settings);
  mod.files.set(LEDGER, '{}');
  mod.files.set(REQUEST, '{}');
  for (const [path, text] of Object.entries(files)) mod.files.set(path, text);
  const configuration = { launchId, ledger: LEDGER, request: REQUEST, receipts: RECEIPTS };
  const register = () => registerObserver(mod.on, configuration);
  register();
  scope.defer(() => checkWrites(mod));

  const ledger = () => JSON.parse(mod.files.get(LEDGER));
  const f = {
    clock, mod, configuration,
    ledger,
    // The faults the ledger carries, as `stage/kind`.
    faults: () => (ledger().faults ?? []).map(fault => `${fault.stage}/${fault.kind}`),
    receipt: (id = 'operation-1') => mod.files.has(receiptPath(id)) ? JSON.parse(mod.files.get(receiptPath(id))) : undefined,
    // Publishes a prepared request that matches the observer's state now.
    request(overrides = {}) {
      const state = ledger();
      const now = clock.now();
      mod.files.set(REQUEST, JSON.stringify({ id: 'operation-1', preparation: 'preparation-1', launchId: state.launchId,
        generation: state.generation, sessionId: state.sessionId, revision: state.revision,
        status: 'prepared', requireCache: true, cacheDeadline: now + 3_600_000, clockEpoch: state.clockEpoch,
        preparedAt: now, expiresAt: now + 30_000, ...overrides }));
    },
    writeRequest: value => mod.files.set(REQUEST, typeof value === 'string' ? value : JSON.stringify(value)),
    // Runs a hook and returns its run (tests/support/mod.ts HookRun).
    invoke: (name, input = {}, downstream) => mod.run(name, input, downstream),
    // Runs a hook and waits for its answer, then for the work it started.
    async event(name, input = {}, downstream) {
      const answer = await mod.run(name, input, downstream).answer;
      await clock.drained();
      return answer;
    },
    // Paseo's /compact runs as a command around Claude's compaction and hooks.
    compactRun: (inner = async () => {}) => mod.run('command.run', { command: 'compact', args: '' },
      async () => { await inner(); return {}; }),
    async compact(inner) {
      const answer = await f.compactRun(inner).answer;
      await clock.drained();
      return answer;
    },
    // A model request step of turn `turnId`; `requested` is called as the request starts.
    async step(turnId = 'user-1', requested = () => {}, agentId) {
      const result = await mod.step('turn.step', { turnId, ...(agentId ? { agentId } : {}) },
        async () => { requested(); return { usage }; });
      await clock.drained();
      return result;
    },
    // Moves the time on by `ms`, running every timer due on the way.
    tick: (ms = CONFIRMATION_READ_INTERVAL_MS) => clock.to(clock.timers.now() + ms),
    // Moves the wall clock alone, as a clock correction does.
    advance: ms => clock.stepWall(ms),
    context: tokens => mod.context(tokens),
    failUsage: (count = 1) => mod.fail('session.usage', 'usage unavailable', count),
    // Holds the next context reading; resolves `reached` once it waits.
    holdUsage: () => mod.hold('session.usage'),
    holdNextClock: () => mod.hold('clock.now'),
    // A step the test holds, such as a compaction still running.
    gate: () => gate(scope),
    async start() { await f.event('session.start'); },
    // The next observer generation of the same launch, as when Paseo restarts
    // Claude's query: it registers afresh on the same files and starts.
    async newGeneration() {
      register();
      await f.start();
    },
    async ordinary(reported = usage, responseDelay = 0) {
      await f.event('prompt.submit', { text: 'ordinary input' });
      await f.event('turn.start', { text: 'ordinary input', turnId: 'user-1' });
      await mod.step('turn.step', { turnId: 'user-1' }, async () => {
        if (responseDelay) await clock.to(clock.timers.now() + responseDelay);
        return { usage: reported };
      });
      await clock.drained();
      await f.event('turn.complete', { turnId: 'user-1', isAborted: false, reason: 'answer' });
    },
  };
  return f;
}

// The checks every observer test ends with (design record §2.3 Verification).
function checkWrites(mod) {
  assert.deepEqual(mod.timerFailures, [], 'the observer handles its own timer errors');
  const terminal = new Map();
  for (const { path, text } of mod.writes) {
    assert.ok(Buffer.byteLength(text) <= OBSERVER_FILE_MAX_BYTES, `${path} stays within the file limit`);
    const value = JSON.parse(text);
    if (path === LEDGER) {
      const read = LedgerSchema.safeParse(value);
      assert.ok(read.success, `the server reads every ledger the observer writes: ${read.error?.message}`);
      assert.equal(parseModFaults(value).kind, 'valid', 'its diagnostics are valid');
      assert.equal(parseCheckedState(value).kind, 'valid', 'its checked state is valid');
      const record = value.compact;
      if (record?.id && record.status !== 'running') settledOnce(terminal, record);
    } else {
      const read = ReceiptSchema.safeParse(value);
      assert.ok(read.success, `the server reads every receipt the observer writes: ${read.error?.message}`);
      assert.equal(path, receiptPath(value.id));
      settledOnce(terminal, value);
    }
  }
}

// An attributed record leaves `running` once: every value written for it
// afterwards carries the same result (M3, M4).
function settledOnce(terminal, record) {
  const key = `${record.id}\u0000${record.preparation ?? ''}`;
  const result = { status: record.status, reason: record.reason ?? null, observedAt: record.observedAt };
  const first = terminal.get(key);
  if (!first) terminal.set(key, result);
  else assert.deepEqual(result, first, `operation ${record.id} keeps the result it was settled with`);
}
