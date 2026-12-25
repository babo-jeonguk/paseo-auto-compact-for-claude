import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MOD_FAULT_LIMIT, MOD_FAULT_MESSAGE_MAX, OBSERVER_FILE_MAX_BYTES } from '../../shared/observer.ts';
import { LEDGER, REQUEST, TEXT, observerFixture, receiptPath } from '../support/observer.mjs';
import { present } from '../support/present.ts';

// The observer's restore across generations (design record §2.3 table R), its
// capability failures (table D), the writer and fault recording, and the
// interleaving explorer over every guarded hook (Verification). Each test is
// named by its rows.

async function ready(t, options) {
  const f = observerFixture(t, options);
  await f.start();
  await f.ordinary();
  return f;
}
const outcome = record => record && { id: record.id, status: record.status, reason: record.reason };
const command = { command: 'compact', args: '' };
// A ledger an earlier generation of this launch wrote.
const previous = (overrides = {}) => JSON.stringify({
  version: 1, launchId: 'launch-1', generation: 'previous-generation', checkedPreparation: null, ...overrides,
});
const fault = (stage, overrides = {}) => ({
  id: `fault-${stage}`, generation: 'previous-generation', at: 900_000, stage, kind: 'rejected', message: 'earlier', ...overrides,
});
const started = async (t, ledger) => {
  const f = observerFixture(t, { files: { [LEDGER]: ledger } });
  await f.start();
  return f;
};

test('R1: a ledger that cannot be read leaves the checked state unknown and restores nothing', async (t) => {
  const f = observerFixture(t);
  f.mod.fail(`fs.read ${LEDGER}`, 'EACCES: permission denied');
  await f.start();
  const ledger = f.ledger();
  assert.equal(ledger.checkedUnknown, true);
  assert.equal(ledger.checkedPreparation, null);
  assert.deepEqual(f.faults(), ['restore.read/rejected']);
  assert.equal(ledger.faults[0].message, 'EACCES: permission denied', 'the rejection\'s own message');
  assert.equal(ledger.faultsDroppedSince, ledger.generation);
});

test('R2: a ledger that is not JSON, or not a record, leaves the checked state unknown', async (t) => {
  for (const [text, expected, message] of [
    ['{"launchId":', 'restore.parse/unreadable', 'not valid JSON'],
    ['[]', 'restore.validate/unreadable', 'invalid ledger'],
    ['"ledger"', 'restore.validate/unreadable', 'invalid ledger'],
  ]) {
    const f = await started(t, text);
    assert.equal(f.ledger().checkedUnknown, true, text);
    assert.deepEqual(f.faults(), [expected], text);
    assert.equal(f.ledger().faults[0].message, message, text);
  }
});

test('R3: the placeholder ledger of a first start restores nothing and records nothing', async (t) => {
  const f = await started(t, '{}');
  assert.equal(f.ledger().checkedUnknown, false);
  assert.deepEqual(f.faults(), []);
  assert.equal(f.ledger().faultsDropped, 0);
  assert.equal(f.ledger().faultsDroppedSince, f.ledger().generation);
});

test('R4: a ledger of another launch, or with its launch missing or malformed, leaves the checked state unknown', async (t) => {
  for (const ledger of [previous({ launchId: 'other-launch' }), previous({ launchId: undefined }), previous({ launchId: 7 })]) {
    const f = await started(t, ledger);
    assert.equal(f.ledger().checkedUnknown, true, ledger);
    assert.deepEqual(f.faults(), ['restore.validate/unreadable'], ledger);
    assert.equal(f.ledger().faults[0].message, 'invalid launchId', ledger);
  }
  // R14-B05: a damaged ledger then blocks a prepared manual /compact (A8).
  const f = await started(t, previous({ launchId: undefined }));
  await f.ordinary();
  f.request();
  assert.deepEqual(await f.compact(), { text: TEXT.REOPEN });
});

test('R5: this launch\'s ledger restores the checked preparation and the unknown flag', async (t) => {
  for (const checked of [{ checkedPreparation: 'preparation-1' }, { checkedPreparation: null, checkedUnknown: true }]) {
    const f = await started(t, previous(checked));
    assert.equal(f.ledger().checkedPreparation, checked.checkedPreparation, JSON.stringify(checked));
    assert.equal(f.ledger().checkedUnknown, checked.checkedUnknown ?? false, JSON.stringify(checked));
    assert.deepEqual(f.faults(), []);
  }
});

test('R6: invalid checked fields leave the checked state unknown, while valid diagnostics are still restored', async (t) => {
  const earlier = fault('confirm.usage');
  const f = await started(t, previous({ checkedPreparation: 5, faults: [earlier], faultsDropped: 0 }));
  assert.equal(f.ledger().checkedUnknown, true);
  assert.equal(f.ledger().checkedPreparation, null);
  assert.deepEqual(f.faults(), ['confirm.usage/rejected', 'restore.validate/unreadable'], 'R7 applies independently');
  assert.equal(f.ledger().faults[1].message, 'invalid checkedPreparation');
});

test('R7: valid diagnostics are restored ahead of this generation\'s, within the limit, the overflow counted', async (t) => {
  const earlier = Array.from({ length: MOD_FAULT_LIMIT }, (_, index) => fault(`confirm.usage`, { id: `fault-${index}` }));
  const f = await started(t, previous({ faults: earlier, faultsDropped: 2, faultsDroppedSince: 'first-generation' }));
  assert.deepEqual(f.ledger().faults, earlier, 'restored as they were');
  f.mod.fail(`fs.read ${REQUEST}`, 'EACCES: permission denied');
  await f.compact();
  const ledger = f.ledger();
  assert.equal(ledger.faults.length, MOD_FAULT_LIMIT);
  assert.equal(ledger.faults[0].id, 'fault-1', 'the oldest is dropped');
  assert.equal(ledger.faults.at(-1).stage, 'request.read');
  assert.equal(ledger.faults.at(-1).generation, ledger.generation, 'a fault names the generation that recorded it');
  assert.deepEqual([ledger.faultsDropped, ledger.faultsDroppedSince], [3, 'first-generation'], 'the inherited count continues');
  const fresh = await started(t, previous({ faults: [] }));
  assert.equal(fresh.ledger().faultsDroppedSince, fresh.ledger().generation, 'without an origin, the count starts here');
});

test('R8: invalid diagnostics are not restored and are recorded as one invalid-faults fault', async (t) => {
  const f = await started(t, previous({ faults: [{ id: '' }], faultsDropped: 4, faultsDroppedSince: 'first-generation' }));
  assert.deepEqual(f.faults(), ['restore.faults/invalid_faults']);
  assert.equal(f.ledger().faults[0].message, 'invalid faults.id');
  assert.deepEqual([f.ledger().faultsDropped, f.ledger().faultsDroppedSince], [0, f.ledger().generation]);
  assert.equal(f.ledger().checkedUnknown, false, 'R5 applies independently');
});

test('faults are one-line, cut to their limit, stamped by the save that wrote them, and capped with a count', async (t) => {
  const f = await ready(t);
  f.mod.fail(`fs.read ${REQUEST}`, `first line\nsecond line ${'x'.repeat(MOD_FAULT_MESSAGE_MAX)}`);
  await f.compact();
  const [recorded] = f.ledger().faults;
  assert.equal(recorded.message.includes('\n'), false);
  assert.equal(recorded.message.length, MOD_FAULT_MESSAGE_MAX);
  assert.ok(recorded.message.startsWith('first line second line'));
  assert.equal(recorded.at, f.clock.now(), 'stamped with the clock reading of the save that wrote it');
  assert.equal(typeof recorded.id, 'string');
  for (let index = 0; index < MOD_FAULT_LIMIT; index++) {
    f.mod.fail(`fs.read ${REQUEST}`, `fault ${index}`);
    await f.compact();
  }
  assert.equal(f.ledger().faults.length, MOD_FAULT_LIMIT);
  assert.deepEqual([f.ledger().faultsDropped, f.ledger().faultsDroppedSince], [1, f.ledger().generation]);
  assert.equal(new Set(f.ledger().faults.map(entry => entry.id)).size, MOD_FAULT_LIMIT, 'each fault has its own ID');
});

test('D1: a session ID that cannot be read keeps the previous one, and a prepared check then sees a changed session', async (t) => {
  const f = observerFixture(t);
  f.mod.fail('session.id', 'session unavailable');
  await f.start();
  assert.equal(f.ledger().sessionId, null);
  assert.deepEqual(f.faults(), ['session.id/rejected']);
  await f.ordinary();
  f.request({ sessionId: 'native-1' });
  assert.deepEqual(await f.compact(), { text: 'Claude session changed' });
});

test('D2: a save whose clock read fails writes nothing; the next save carries its fault', async (t) => {
  const f = await ready(t);
  const before = f.mod.files.get(LEDGER);
  f.mod.fail('clock.now', 'clock unavailable');
  await f.event('prompt.submit', { text: 'new input' });
  assert.equal(f.mod.files.get(LEDGER), before, 'nothing written by this save');
  await f.event('turn.start', { text: 'new input', turnId: 'user-2' });
  assert.deepEqual(f.faults(), ['save.clock/rejected']);
  assert.equal(f.ledger().revision, 2, 'the change the failed save missed is written by the next');
});

test('D4: a main step without a start time publishes no cache clock; a child step\'s failure leaves the main one', async (t) => {
  const main = observerFixture(t);
  await main.start();
  await main.event('prompt.submit', { text: 'input' });
  await main.event('turn.start', { text: 'input', turnId: 'user-1' });
  main.mod.fail('clock.now', 'clock unavailable');
  await main.step('user-1');
  await main.event('turn.complete', { turnId: 'user-1', isAborted: false, reason: 'answer' });
  assert.equal(main.ledger().cacheRequest, null);
  assert.deepEqual(main.faults(), ['turn.clock/rejected']);

  const child = observerFixture(t);
  await child.start();
  await child.event('prompt.submit', { text: 'input' });
  await child.event('turn.start', { text: 'input', turnId: 'user-1' });
  await child.step('user-1');
  const cacheRequest = child.ledger().cacheRequest;
  assert.notEqual(cacheRequest, null);
  child.mod.fail('clock.now', 'clock unavailable');
  await child.step('child-1', undefined, 'agent-1');
  await child.event('turn.complete', { turnId: 'user-1', isAborted: false, reason: 'answer' });
  assert.deepEqual(child.ledger().cacheRequest, cacheRequest, 'R15-B04: the main reply\'s cache clock stays');
  assert.deepEqual(child.faults(), ['turn.clock/rejected']);
});

test('D5: an ordinary answer whose end time cannot be read records no idle start', async (t) => {
  const f = observerFixture(t);
  await f.start();
  await f.event('prompt.submit', { text: 'input' });
  await f.event('turn.start', { text: 'input', turnId: 'user-1' });
  await f.step('user-1');
  f.mod.fail('clock.now', 'clock unavailable');
  await f.event('turn.complete', { turnId: 'user-1', isAborted: false, reason: 'answer' });
  const ledger = f.ledger();
  assert.deepEqual([ledger.ordinaryEndedAt, ledger.ordinaryRevision, ledger.pendingInputs], [null, null, 0]);
  assert.deepEqual(f.faults(), ['turn.clock/rejected']);
});

test('D8: a cache policy source that fails is recorded and the next source decides', async (t) => {
  const environment = await ready(t, { env: { CLAUDE_CODE_PROMPT_CACHE_TTL: '1h' } });
  environment.mod.fail('env.get', 'environment unavailable');
  await environment.ordinary();
  assert.deepEqual(environment.ledger().cacheRequest.policy, { ttl: '1h', source: 'environment' });
  assert.deepEqual(environment.faults(), ['policy.env/rejected']);
  const settings = await ready(t, { env: { ENABLE_PROMPT_CACHING_1H: '1' }, settings: { promptCacheTtl: '5m' } });
  settings.mod.fail('settings.read', 'settings unavailable');
  await settings.ordinary();
  assert.deepEqual(settings.ledger().cacheRequest.policy, { ttl: '1h', source: 'environment' });
  assert.deepEqual(settings.faults(), ['policy.settings/rejected']);
});

test('D11: a receipt that cannot be written stays pending and is written by the next save', async (t) => {
  const f = await ready(t);
  f.request({ expiresAt: 0 });
  f.mod.fail(`fs.write ${receiptPath('operation-1')}`, 'ENOSPC: no space left on device');
  assert.deepEqual(await f.compact(), { text: 'Reservation expired' });
  assert.equal(f.receipt(), undefined);
  assert.deepEqual(f.faults(), ['save.receipt/rejected'], 'the same save carries it, and the ledger is written');
  assert.equal(f.ledger().compact.status, 'failed');
  await f.event('prompt.submit', { text: 'new input' });
  assert.equal(f.receipt().reason, 'Reservation expired');
  assert.equal(f.receipt().observedAt, f.ledger().compact.observedAt, 'M4: one finalized value for both');
});

test('M4: a save writes the ledger as it stood when the save began, though a hook changes it while a receipt is written', async (t) => {
  const f = await ready(t);
  f.request({ expiresAt: 0 });
  const before = f.ledger();
  const receipt = f.mod.hold(`fs.write ${receiptPath('operation-1')}`);
  const refused = f.compactRun();
  await receipt.reached;
  // A new turn starts while the save that settled the refusal writes its receipt.
  const turn = f.invoke('turn.start', { text: 'new input', turnId: 'user-2' });
  await f.clock.drained();
  receipt.release();
  assert.deepEqual(await refused.answer, { text: 'Reservation expired' });
  await turn.answer;
  await f.clock.drained();
  const ledgers = f.mod.writes.filter(write => write.path === LEDGER).map(write => JSON.parse(write.text));
  const settled = present(ledgers.find(ledger => ledger.compact?.status === 'failed'), 'the save that settled the refusal');
  assert.deepEqual({ revision: settled.revision, activeTurns: settled.activeTurns },
    { revision: before.revision, activeTurns: [] }, 'the turn that started later is the next save\'s');
  assert.deepEqual({ revision: f.ledger().revision, activeTurns: f.ledger().activeTurns },
    { revision: before.revision + 1, activeTurns: ['user-2'] });
});

test('each fault names the operation or preparation it was recorded for, where there is one', async (t) => {
  const attribution = f => f.ledger().faults.map(({ stage, kind, operationId, preparation, called }) =>
    ({ fault: `${stage}/${kind}`, ...(operationId === undefined ? {} : { operationId }),
      ...(preparation === undefined ? {} : { preparation }), ...(called === undefined ? {} : { called }) }));
  const operation = { operationId: 'operation-1', preparation: 'preparation-1' };
  const cases = [
    ['a receipt that cannot be written', async f => {
      f.request({ expiresAt: 0 });
      f.mod.fail(`fs.write ${receiptPath('operation-1')}`, 'ENOSPC: no space left on device');
      await f.compact();
    }, [{ fault: 'save.receipt/rejected', ...operation }]],
    ['a baseline reading that fails', async f => {
      f.request();
      f.mod.fail('session.usage', 'usage unavailable');
      await f.compact();
    }, [{ fault: 'command.usage/rejected', ...operation }]],
    ['a baseline reading of an unexpected shape', async f => {
      f.request();
      f.mod.reading({});
      await f.compact();
    }, [{ fault: 'command.usage/invalid', ...operation }]],
    ['a confirmation reading that fails while the window is open', async f => {
      f.request();
      await f.compact(async () => { f.mod.fail('session.usage', 'usage unavailable'); });
    }, [{ fault: 'confirm.usage/rejected', ...operation }]],
    ['a confirmation reading that fails after a newer admission closed the window', async f => {
      f.request();
      let reading;
      await f.compact(async () => { reading = f.mod.hold('session.usage'); });
      await reading.reached;
      // The user's own /compact supersedes the record being confirmed.
      f.writeRequest({ status: 'settled', id: 'operation-1', preparation: 'preparation-1' });
      await f.compact(async () => {
        await f.event('classic.PreCompact', { trigger: 'manual' });
        await f.event('classic.PostCompact', { trigger: 'manual' });
      });
      reading.fail('usage unavailable');
      await f.clock.drained();
    }, [{ fault: 'confirm.usage/rejected', ...operation }]],
    ['a confirmation window that cannot be armed', async f => {
      f.request();
      f.mod.fail('clock.after', 'cannot arm');
      await f.compact();
    }, [{ fault: 'confirm.arm/threw', ...operation }]],
    ['a prepared request checked without a clock reading', async f => {
      f.request();
      f.mod.fail('clock.now', 'clock unavailable');
      await f.compact();
    }, [{ fault: 'request.clock/rejected', ...operation }]],
    ['a retired request checked without a clock reading', async f => {
      f.writeRequest({ status: 'settled', id: 'operation-1', preparation: 'preparation-1' });
      f.mod.fail('clock.now', 'clock unavailable');
      await f.compact();
    }, [{ fault: 'request.clock/rejected', ...operation }]],
    ['a nested PreCompact whose catch runs', async f => {
      f.request();
      await f.compact(async () => {
        const nested = f.mod.run('classic.PreCompact', { trigger: 'manual' }, async () => ({ nested: true }));
        nested.expire();
        await nested.answer;
      });
    }, [{ fault: 'hook.classic.PreCompact/caught', ...operation, called: true }]],
    ['a command whose catch runs while its compaction runs', async f => {
      f.request();
      const compaction = f.gate();
      const run = f.invoke('command.run', command, async () => { await compaction.pass(); return {}; });
      await compaction.reached;
      run.expire();
      await f.clock.drained();
      compaction.release();
      await run.answer;
      await f.clock.drained();
    }, [{ fault: 'hook.command.run/caught', ...operation, called: true }]],
    // Only a request's identity is copied: a field of its own named like a fault's is not.
    ['a prepared request under an unknown checked state', async f => {
      f.request({ called: true });
      await f.compact();
    }, [{ fault: 'restore.read/rejected' }, { fault: 'request.admit/checked_unknown', ...operation }],
    { [`fs.read ${LEDGER}`]: 'EACCES: permission denied' }],
    ['an unreadable request', async f => {
      f.writeRequest('{ not json');
      await f.compact();
    }, [{ fault: 'request.parse/unreadable' }]],
  ];
  for (const [name, cause, expected, failAtStart = {}] of cases) {
    const f = observerFixture(t);
    for (const [capability, message] of Object.entries(failAtStart)) f.mod.fail(capability, message);
    await f.start();
    await f.ordinary();
    await cause(f);
    assert.deepEqual(attribution(f), expected, name);
  }
});

test('D12: a ledger that cannot be written fails the save; the next save carries its fault', async (t) => {
  const f = await ready(t);
  const before = f.mod.files.get(LEDGER);
  f.mod.fail(`fs.write ${LEDGER}`, 'ENOSPC: no space left on device');
  await f.event('prompt.submit', { text: 'new input' });
  assert.equal(f.mod.files.get(LEDGER), before);
  await f.event('turn.start', { text: 'new input', turnId: 'user-2' });
  assert.deepEqual(f.faults(), ['save.ledger/rejected']);
});

test('D17: a ledger over the file limit drops its oldest faults first, then is not written at all', async (t) => {
  const f = await ready(t);
  for (let index = 0; index < MOD_FAULT_LIMIT; index++) {
    f.mod.fail(`fs.read ${REQUEST}`, `fault ${index} ${'x'.repeat(400)}`);
    await f.compact();
  }
  // Each active turn's ID grows the ledger, until no fault left to drop makes it fit.
  const turns = Array.from({ length: 400 }, (_, index) => `turn-${index}-${'t'.repeat(120)}`);
  const started = [];
  let droppedForSize = false, refused = false;
  for (const turnId of turns) {
    const before = f.mod.files.get(LEDGER);
    const faults = f.ledger().faults.length;
    await f.event('turn.start', { text: 'work', turnId });
    started.push(turnId);
    if (f.mod.files.get(LEDGER) === before) { refused = true; break; }
    if (f.ledger().faults.length < faults) {
      droppedForSize = true;
      assert.ok(Buffer.byteLength(f.mod.files.get(LEDGER)) <= OBSERVER_FILE_MAX_BYTES);
    }
  }
  assert.ok(droppedForSize, 'faults are dropped before the ledger is refused');
  assert.ok(refused, 'a ledger too large without any fault is not written');
  for (const turnId of started) await f.event('turn.complete', { turnId, agentId: 'agent' });
  assert.ok(f.faults().includes('ledger.size/too_large'), 'carried by the next save that fits');
});

const ledgerBytes = f => Buffer.byteLength(f.mod.files.get(LEDGER));
// Starts turns until the ledger the observer writes is exactly `target` bytes,
// and returns the last turn's ID. A turn grows the ledger by its ID's length
// and a fixed overhead, measured first on a one-character ID.
async function fillLedger(f, target) {
  for (let index = 0; ledgerBytes(f) < target - 400; index++)
    await f.event('turn.start', { text: 'work', turnId: `turn-${index}-${'t'.repeat(120)}` });
  const before = ledgerBytes(f);
  await f.event('turn.start', { text: 'work', turnId: 'p' });
  const overhead = ledgerBytes(f) - before - 1;
  await f.event('turn.complete', { turnId: 'p', agentId: 'agent' });
  const turnId = 'f'.repeat(target - ledgerBytes(f) - overhead);
  await f.event('turn.start', { text: 'work', turnId });
  assert.equal(ledgerBytes(f), target, 'the ledger lands on the target');
  return turnId;
}
// Replaces the last turn with one whose ID is a character longer: one byte more.
async function oneByteMore(f, turnId) {
  await f.event('turn.complete', { turnId, agentId: 'agent' });
  const before = f.mod.files.get(LEDGER);
  await f.event('turn.start', { text: 'work', turnId: `${turnId}f` });
  return before;
}

test('D17 at the limit: a ledger of exactly the file limit is written whole; a byte more drops the oldest fault', async (t) => {
  const f = await ready(t);
  f.mod.fail(`fs.read ${REQUEST}`, 'earlier fault');
  await f.compact();
  const turnId = await fillLedger(f, OBSERVER_FILE_MAX_BYTES);
  assert.deepEqual(f.faults(), ['request.read/rejected'], 'nothing is dropped at the limit');
  await oneByteMore(f, turnId);
  assert.deepEqual(f.faults(), [], 'one byte over drops the oldest fault');
  assert.equal(f.ledger().faultsDropped, 1);
  assert.ok(f.ledger().activeTurns.includes(`${turnId}f`), 'and the save is written');
});

test('D17 at the limit: with no fault to drop, a ledger one byte over the limit is not written', async (t) => {
  const f = await ready(t);
  const turnId = await fillLedger(f, OBSERVER_FILE_MAX_BYTES);
  assert.deepEqual(f.faults(), []);
  const before = await oneByteMore(f, turnId);
  assert.equal(f.mod.files.get(LEDGER), before, 'the save is refused');
});

// The interleaving explorer: for each guarded hook and trigger, the hook's
// catch runs at each await point before its claim, with that await resolving
// or rejecting, and after the claim with the compaction resolving, rejecting
// or never settling. Every run checks M1, M2, M5 and M9 here, and M3 and M7
// as every observer test does (tests/support/observer.mjs).
const hooks = [
  { name: 'command.run', input: command, manual: true, refusal: { text: TEXT.VERIFY } },
  { name: 'classic.PreCompact', input: { trigger: 'manual' }, manual: true, refusal: { block: TEXT.VERIFY } },
  { name: 'classic.PreCompact', input: { trigger: 'auto' }, manual: false },
];
// Each await point before the claim, and the one fault its capability's rejection
// records. The restore is awaited first, by a generation that has not saved yet.
const awaits = new Map([
  [`fs.read ${LEDGER}`, 'restore.read/rejected'],
  [`fs.read ${REQUEST}`, 'request.read/rejected'],
  ['clock.now', 'request.clock/rejected'],
  [`fs.write ${LEDGER}`, 'save.ledger/rejected'],
  ['session.usage', 'command.usage/rejected'],
]);

test('explorer: a catch before the claim answers once and leaves no stray work', async (t) => {
  for (const hook of hooks) for (const [point, rejected] of awaits) for (const rejects of [false, true]) {
    if (point === 'session.usage' && hook.name !== 'command.run') continue;
    const label = `${hook.name} ${hook.input.trigger ?? ''} at ${point}${rejects ? ', rejected' : ''}`;
    // A generation whose first step is this hook restores what an earlier one wrote.
    const f = point === `fs.read ${LEDGER}` ? observerFixture(t, { files: { [LEDGER]: previous() } }) : await ready(t);
    f.request();
    const held = f.mod.hold(point);
    const run = f.invoke(hook.name, hook.input, async () => ({ compacted: true }));
    await held.reached;
    run.expire();
    const answer = await run.answer;
    if (rejects) held.fail('capability failed');
    else held.release();
    await f.clock.drained();
    if (hook.manual) {
      assert.deepEqual(answer, hook.refusal, `${label}: F2 refuses`);
      assert.equal(run.executions, 0, `${label}: M9, nothing runs after the answer`);
    } else {
      assert.deepEqual(answer, { compacted: true }, `${label}: F1 runs the compaction`);
      assert.equal(run.executions, 1, `${label}: M2`);
    }
    const attributed = f.mod.writes.some(write => JSON.parse(write.text).compact?.id === 'operation-1' ||
      JSON.parse(write.text).id === 'operation-1');
    assert.equal(f.ledger().checkedPreparation === 'preparation-1', attributed, `${label}: M5`);
    // M8: the catch's fault and, for a rejection, its capability's own, each once.
    assert.deepEqual(f.faults().sort(), [`hook.${hook.name}/caught`, ...(rejects ? [rejected] : [])].sort(), label);
  }
});

test('explorer: a catch after the claim delivers the compaction\'s own outcome, once', async (t) => {
  const failure = new Error('compaction failed');
  for (const hook of hooks) for (const ends of ['resolves', 'rejects', 'never']) {
    const label = `${hook.name} ${hook.input.trigger ?? ''}, compaction ${ends}`;
    const f = await ready(t);
    f.request();
    const held = f.gate();
    const run = f.invoke(hook.name, hook.input, async () => {
      await held.pass();
      if (ends === 'rejects') throw failure;
      return { compacted: true };
    });
    await held.reached;
    run.expire();
    await f.clock.drained();
    assert.equal(run.delivered, false, `${label}: M1, pending while the compaction is`);
    assert.equal(run.caught.kind, 'expired');
    if (ends !== 'never') {
      held.release();
      if (ends === 'rejects') await assert.rejects(run.answer, failure, label);
      else assert.deepEqual(await run.answer, { compacted: true }, label);
    }
    await f.clock.drained();
    assert.equal(run.executions, 1, `${label}: M2`);
    assert.equal(f.ledger().faults.filter(entry => entry.stage === `hook.${hook.name}`).length, 1, label);
    assert.equal(f.ledger().faults[0].called, true, label);
    if (hook.manual) assert.deepEqual(outcome(f.ledger().compact),
      { id: 'operation-1', status: 'unknown', reason: TEXT.NOT_OBSERVED }, `${label}: C7`);
  }
});
