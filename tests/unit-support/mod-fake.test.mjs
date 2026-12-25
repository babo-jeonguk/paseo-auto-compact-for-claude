import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HOOK_BUDGET_MS, ModCapabilityError, modRuntime } from '../support/mod.ts';
import { cleanupScope } from '../support/scope.ts';
import { testClock } from '../support/test-clock.ts';

// The fake Mod runtime keeps the contract measured on Claude Code: these tests
// pin it, so an observer test that passes on the fake passes for the reasons
// the runtime gives.
const fixture = (t) => {
  const clock = testClock();
  return { clock, mod: modRuntime(clock, cleanupScope(t)) };
};

test('a read of a path never written rejects with a code-less error, and every call is recorded at its times', async (t) => {
  const { clock, mod } = fixture(t);
  const missing = await mod.$.fs.read('/ledger').then(() => null, error => error);
  assert.ok(missing instanceof ModCapabilityError);
  assert.equal(Object.hasOwn(missing, 'code'), false, 'the runtime gives no code');
  await mod.$.fs.write('/ledger', '{}');
  assert.equal(await mod.$.fs.read('/ledger'), '{}');
  assert.deepEqual(mod.writes, [{ path: '/ledger', text: '{}', at: 0 }]);
  assert.deepEqual(mod.calls.map(call => call.name), ['fs.read /ledger', 'fs.write /ledger', 'fs.read /ledger']);
  const held = mod.hold('session.usage');
  const reading = clock.watch(mod.$.session.usage());
  await held.reached;
  await clock.to(700);
  assert.equal(reading.settled, false, 'a held reading waits for its release');
  held.release();
  assert.deepEqual(await reading.outcome, { context: { window: 1_000_000, tokens: 100_000 } });
  const usage = mod.calls.find(call => call.name === 'session.usage');
  assert.deepEqual([usage.startedAt, usage.endedAt], [0, 700]);
});

test('an armed fault rejects only the calls it names, as many times as armed', async (t) => {
  const { mod } = fixture(t);
  await mod.$.fs.write('/request', '{}');
  // The observer records a rejection's own message, so the armed one must come through.
  const armed = 'EACCES: permission denied';
  mod.fail('fs.read /request', armed, 2);
  for (let attempt = 0; attempt < 2; attempt++) {
    const error = await mod.$.fs.read('/request').then(() => null, rejected => rejected);
    assert.ok(error instanceof ModCapabilityError);
    assert.equal(error.message, armed);
  }
  assert.equal(await mod.$.fs.read('/request'), '{}');
  mod.fail('clock.now');
  await assert.rejects(mod.$.clock.now(), ModCapabilityError);
  assert.equal(await mod.$.clock.now(), 1_000_000);
  mod.context(undefined);
  assert.deepEqual(await mod.$.session.usage(), { context: { window: 1_000_000 } }, 'a reset context reports no fill');
});

test('a hook delivers its handler result; next runs the downstream once and a later call returns the cached result', async (t) => {
  const { mod } = fixture(t);
  let seen;
  mod.on('classic.PreCompact', async ($, e, next) => {
    const first = await next(e);
    seen = { called: next.called, again: await next(e) };
    return first;
  });
  let ran = 0;
  const run = mod.run('classic.PreCompact', { trigger: 'manual' }, async () => ({ ran: ++ran }));
  assert.deepEqual(await run.answer, { ran: 1 });
  assert.deepEqual(seen, { called: true, again: { ran: 1 } });
  assert.deepEqual([run.nextCalls, run.executions, run.caught], [2, 1, null]);
});

test('a downstream that throws throws again from every later call, and the handler delivers what it rethrows', async (t) => {
  const { mod } = fixture(t);
  const failure = new Error('compaction failed');
  let again;
  mod.on('command.run', { command: 'compact' }, async ($, e, next) => {
    try { return await next(e); } catch (error) {
      again = await next(e).then(() => null, cached => cached);
      throw error;
    }
  });
  const run = mod.run('command.run', { command: 'compact' }, async () => { throw failure; });
  await assert.rejects(run.answer, failure);
  assert.equal(again, failure, 'the cached call throws the downstream error itself');
  assert.equal(run.executions, 1);
});

test('a handler that throws runs its catch at once with the throw and whether next was called', async (t) => {
  const { mod } = fixture(t);
  const arguments_ = [];
  mod.on('command.run', { command: 'compact' }, async ($, e, next) => {
    if (e.args === 'after') await next(e);
    throw new Error(`thrown ${e.args}`);
  }).catch(async ($, e, next) => {
    arguments_.push({ called: next.called, error: next.error });
    return next.called ? await next(e) : { text: 'refused' };
  });
  const before = mod.run('command.run', { command: 'compact', args: 'before' }, async () => ({ ran: true }));
  assert.deepEqual(await before.answer, { text: 'refused' });
  assert.equal(before.executions, 0);
  const after = mod.run('command.run', { command: 'compact', args: 'after' }, async () => ({ ran: true }));
  assert.deepEqual(await after.answer, { ran: true }, 'the catch delivers the cached downstream result');
  assert.equal(after.executions, 1);
  assert.deepEqual(arguments_, [
    { called: false, error: { kind: 'throw', message: 'thrown before', budget: HOOK_BUDGET_MS } },
    { called: true, error: { kind: 'throw', message: 'thrown after', budget: HOOK_BUDGET_MS } },
  ]);
});

test('an expired budget runs the catch, whose answer is delivered; the handler\'s later result is discarded', async (t) => {
  const { mod } = fixture(t);
  const held = mod.hold('fs.read /request');
  await mod.$.fs.write('/request', '{}');
  mod.on('classic.PreCompact', async ($) => {
    await $.fs.read('/request');
    await $.fs.write('/resumed', '');
    return { block: 'late' };
  }).catch(async ($, e, next) => ({ block: `${next.error.kind} ${next.called}` }));
  const run = mod.run('classic.PreCompact', { trigger: 'manual' });
  await held.reached;
  run.expire();
  assert.deepEqual(await run.answer, { block: 'expired false' });
  held.release();
  await mod.started('fs.read /request');
  run.expire();
  assert.deepEqual(await run.answer, { block: 'expired false' }, 'the catch runs once');
  assert.equal(run.caught.kind, 'expired');
  await mod.started('fs.write /resumed');
  assert.deepEqual(await run.answer, { block: 'expired false' }, 'the handler resumed; its answer was not delivered');
});

test('a hook that already answered runs no catch when its budget expires, and a hook without a catch delivers its throw', async (t) => {
  const { mod } = fixture(t);
  mod.on('classic.PreCompact', async ($, e, next) => next(e)).catch(async ($, e, next) => next(e));
  const answered = mod.run('classic.PreCompact', { trigger: 'auto' }, async () => ({ ran: true }));
  assert.deepEqual(await answered.answer, { ran: true });
  answered.expire();
  assert.equal(answered.caught, null);
  const failure = new Error('no catch');
  mod.on('session.end', async () => { throw failure; });
  await assert.rejects(mod.run('session.end', {}).answer, failure);
});

test('a hook runs the newest registration whose filter matches, and a hook nothing matches runs its downstream', async (t) => {
  const { mod } = fixture(t);
  mod.on('command.run', { command: 'compact' }, async () => ({ text: 'first generation' }));
  mod.on('command.run', { command: 'compact' }, async () => ({ text: 'second generation' }));
  assert.deepEqual(await mod.run('command.run', { command: 'compact' }).answer, { text: 'second generation' });
  const other = mod.run('command.run', { command: 'help' }, async () => ({ text: 'help' }));
  assert.deepEqual(await other.answer, { text: 'help' });
  assert.equal(other.executions, 1);
});

test('a generator hook delegates to the model request and returns its result', async (t) => {
  const { mod } = fixture(t);
  const order = [];
  mod.on('turn.step', async function* ($, e, next) {
    order.push('before');
    const result = yield* next(e);
    order.push('after');
    return { ...result, seen: true };
  });
  const result = await mod.step('turn.step', { turnId: 'user-1' }, async () => { order.push('request'); return { usage: {} }; });
  assert.deepEqual(result, { usage: {}, seen: true });
  assert.deepEqual(order, ['before', 'request', 'after']);
});

test('timer callback errors reach the runtime list, where a test checks the observer handled its own', async (t) => {
  const { clock, mod } = fixture(t);
  const failure = new Error('callback');
  const { after } = mod.$.clock;
  after(10, () => { throw failure; });
  await clock.to(10);
  assert.deepEqual(mod.timerFailures, [failure]);
});
