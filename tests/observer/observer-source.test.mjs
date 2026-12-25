import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HEARTBEAT_MS, LEDGER, TEXT, observerFixture, receiptPath } from '../support/observer.mjs';

// What the observer keeps doing as before this release: the activity, cache
// and admission behaviour of the hooks outside the tables of the design
// record ("Other hooks keep today's state changes"), and the outcomes the
// tables keep. Row tests are in observer-tables.test.mjs.
test('observer records native ordinary completion, request-time cache evidence and no message text', async (t) => {
  const f = observerFixture(t); await f.start(); await f.ordinary(undefined, 60_000);
  assert.equal(f.ledger().cacheRequest.startedAt, 1_000_000);
  assert.equal(f.ledger().ordinaryEndedAt, 1_060_000);
  assert.equal(f.ledger().ordinaryRevision, 1);
  assert.deepEqual(f.ledger().activeTurns, []);
  assert(!f.mod.files.get(LEDGER).includes('ordinary input'));
});

test('one main turn consumes a batch of task notifications without leaving phantom pending input', async (t) => {
  const f = observerFixture(t); await f.start();
  for (let i = 0; i < 2; i++)
    await f.event('prompt.submit', { text: `task notification ${i}`, origin: { kind: 'task-notification' } });
  await f.event('turn.start', { text: 'batched task notifications', turnId: 'notifications' });
  await f.step('notifications');
  await f.event('turn.complete', { turnId: 'notifications', isAborted: false, reason: 'answer' });
  assert.equal(f.ledger().pendingInputs, 0);
  assert.deepEqual(f.ledger().activeTurns, []);
  assert.equal(f.ledger().ordinaryRevision, f.ledger().revision);
  f.request();
  assert.equal((await f.event('classic.PreCompact', { trigger: 'manual' })).block, undefined);
});

test('child and compact turns cannot consume input waiting for the next main turn', async (t) => {
  const f = observerFixture(t); await f.start(); await f.ordinary();
  await f.event('prompt.submit', { text: 'new user input', origin: { kind: 'sdk' } });
  await f.event('turn.start', { text: 'child work', turnId: 'child', agentId: 'child-1' });
  assert.equal(f.ledger().pendingInputs, 1);
  await f.event('turn.complete', { turnId: 'child', agentId: 'child-1', reason: 'answer' });
  await f.event('turn.start', { text: '/compact', turnId: 'compact' });
  assert.equal(f.ledger().pendingInputs, 1);
  await f.event('turn.complete', { turnId: 'compact', reason: 'answer' });
  f.request();
  assert((await f.event('classic.PreCompact', { trigger: 'manual' })).block);
  await f.event('turn.start', { text: 'new user input', turnId: 'main-2' });
  assert.equal(f.ledger().pendingInputs, 0);
  await f.event('prompt.submit', { text: 'input arriving after the batch started' });
  await f.step('main-2');
  await f.event('turn.complete', { turnId: 'main-2', isAborted: false, reason: 'answer' });
  assert.equal(f.ledger().pendingInputs, 1);
});

test('notifications and peer reports delivered into the active main turn are not queued input', async (t) => {
  for (const kind of ['task-notification', 'peer', 'peer-send-message']) {
    const f = observerFixture(t); await f.start();
    await f.event('prompt.submit', { text: 'initial input', origin: { kind: 'sdk' } });
    await f.event('turn.start', { text: 'initial input', turnId: 'main' });
    await f.step('main');
    const revision = f.ledger().revision;
    await f.event('prompt.submit', { text: 'completed work report', origin: { kind }, turnId: 'main', wait: false });
    assert.equal(f.ledger().pendingInputs, 0, `${kind} is already delivered to this turn`);
    assert.equal(f.ledger().revision, revision + 1);
    assert.equal(f.ledger().cacheRequest, null, 'delivered reports still invalidate prior cache evidence');
    await f.step('main');
    await f.event('turn.complete', { turnId: 'main', reason: 'answer', isAborted: false });
    assert.equal(f.ledger().pendingInputs, 0);
    assert.deepEqual(f.ledger().activeTurns, []);
    assert.equal(f.ledger().ordinaryRevision, f.ledger().revision);
    f.request();
    assert.equal((await f.event('classic.PreCompact', { trigger: 'manual' })).block, undefined);
  }
});

test('a user prompt absorbed into a later step of the active main turn is no longer queued', async (t) => {
  const f = observerFixture(t); await f.start();
  await f.event('prompt.submit', { text: 'initial input', origin: { kind: 'sdk' } });
  await f.event('turn.start', { text: 'initial input', turnId: 'main' });
  await f.step('main');
  await f.event('prompt.submit', {
    text: 'follow-up handled by this turn', origin: { kind: 'sdk' }, turnId: 'main', wait: true,
  });
  assert.equal(f.ledger().pendingInputs, 1);
  await f.step('main');
  await f.event('turn.complete', { turnId: 'main', reason: 'answer', isAborted: false });
  assert.equal(f.ledger().pendingInputs, 0);
  assert.deepEqual(f.ledger().activeTurns, []);
  f.request();
  assert.equal((await f.event('classic.PreCompact', { trigger: 'manual' })).block, undefined);
});

test('a later main step absorbs SDK user input while delivered reports do not change its count', async (t) => {
  for (const wait of [false, true]) {
    const f = observerFixture(t); await f.start();
    await f.event('turn.start', { text: 'initial input', turnId: 'main' });
    await f.event('prompt.submit', { text: 'next user request', origin: { kind: 'sdk' }, turnId: 'main', wait });
    await f.event('prompt.submit', { text: 'completed work report', origin: { kind: 'peer' }, turnId: 'main', wait: false });
    assert.equal(f.ledger().pendingInputs, 1, 'only the user request is still queued');
    await f.step('main');
    assert.equal(f.ledger().pendingInputs, 1, 'absorption is committed only by successful completion');
    await f.event('turn.complete', { turnId: 'main', reason: 'answer', isAborted: false });
    assert.equal(f.ledger().pendingInputs, 0);
    f.request();
    assert.equal((await f.event('classic.PreCompact', { trigger: 'manual' })).block, undefined);
  }
});

test('SDK input submitted after the final main step remains queued for the next turn', async (t) => {
  const f = observerFixture(t); await f.start();
  await f.event('turn.start', { text: 'initial input', turnId: 'main' });
  await f.step('main');
  await f.event('prompt.submit', {
    text: 'next user request', origin: { kind: 'sdk' }, turnId: 'main', wait: true,
  });
  await f.event('turn.complete', { turnId: 'main', reason: 'answer', isAborted: false });
  assert.equal(f.ledger().pendingInputs, 1);
  f.request();
  assert((await f.event('classic.PreCompact', { trigger: 'manual' })).block);
});

test('unbound, foreign, waiting and unknown-origin submissions remain pending until a main turn starts', async (t) => {
  for (const delivery of [
    { origin: { kind: 'peer' } },
    { origin: { kind: 'peer' }, turnId: 'other', wait: false },
    { origin: { kind: 'peer' }, turnId: 'main', wait: true },
    { origin: { kind: 'unclassified' }, turnId: 'main', wait: false },
    { origin: { kind: 'plugin', name: 'synthetic' }, turnId: 'main', wait: false },
  ]) {
    const f = observerFixture(t); await f.start();
    await f.event('turn.start', { text: 'initial input', turnId: 'main' });
    await f.event('prompt.submit', { text: 'queued input', ...delivery });
    await f.step('main');
    await f.event('turn.complete', { turnId: 'main', reason: 'answer', isAborted: false });
    assert.equal(f.ledger().pendingInputs, 1);
  }
});

test('a child or finished main turn cannot accept reports on behalf of the active main turn', async (t) => {
  const f = observerFixture(t); await f.start();
  await f.event('turn.start', { text: 'initial input', turnId: 'main' });
  await f.event('turn.start', { text: 'child input', turnId: 'child', agentId: 'agent' });
  await f.event('prompt.submit', { text: 'child report', origin: { kind: 'peer' }, turnId: 'child', wait: false });
  assert.equal(f.ledger().pendingInputs, 1);
  await f.event('turn.complete', { turnId: 'child', agentId: 'agent', reason: 'answer' });
  await f.step('main');
  await f.event('turn.complete', { turnId: 'main', reason: 'answer', isAborted: false });
  await f.event('prompt.submit', { text: 'late report', origin: { kind: 'peer' }, turnId: 'main', wait: false });
  assert.equal(f.ledger().pendingInputs, 2);
});

test('aborted or failed turns cannot discard queued input or publish cache evidence after a delivered report', async (t) => {
  for (const reason of ['aborted', 'error']) {
    const f = observerFixture(t); await f.start();
    await f.event('turn.start', { text: 'initial input', turnId: 'main' });
    await f.event('prompt.submit', { text: 'completed work report', origin: { kind: 'peer' }, turnId: 'main', wait: false });
    await f.event('prompt.submit', { text: 'next user request', origin: { kind: 'sdk' }, turnId: 'main', wait: true });
    await f.step('main');
    await f.event('turn.complete', { turnId: 'main', reason, isAborted: reason === 'aborted' });
    assert.equal(f.ledger().pendingInputs, 1);
    assert.equal(f.ledger().cacheRequest, null);
    assert.equal(f.ledger().ordinaryEndedAt, null);
  }
});

test('observer records effective TTL policy with force/env/settings precedence and no invented usage fields', async (t) => {
  for (const [env, settings, expected] of [
    [{}, {}, { ttl: null, source: 'default' }],
    [{}, { promptCacheTtl: '1h' }, { ttl: '1h', source: 'settings' }],
    [{ CLAUDE_CODE_PROMPT_CACHE_TTL: '1h' }, { promptCacheTtl: '5m' }, { ttl: '1h', source: 'environment' }],
    [{ FORCE_PROMPT_CACHING_5M: '1', CLAUDE_CODE_PROMPT_CACHE_TTL: '1h' }, {}, { ttl: '5m', source: 'environment' }],
    [{ FORCE_PROMPT_CACHING_5M: '0', ENABLE_PROMPT_CACHING_1H: '1' }, {}, { ttl: '1h', source: 'environment' }],
  ]) {
    const f = observerFixture(t, { env, settings }); await f.start(); await f.ordinary();
    assert.deepEqual(f.ledger().cacheRequest.policy, expected);
    assert.equal(f.ledger().cacheRequest.startedAt, 1_000_000);
    assert.equal(f.ledger().cacheDeadline, undefined);
    await f.event('classic.Stop', { transcript_path: '/actual-session.jsonl' });
    assert.equal(f.ledger().transcriptPath, '/actual-session.jsonl');
  }
});

test('native guard blocks expired, cancelled, changed-session and new-activity reservations', async (t) => {
  for (const override of [{ expiresAt: 0 }, { status: 'cancelled' }, { generation: 'old' }, { revision: 0 }]) {
    const f = observerFixture(t); await f.start(); await f.ordinary(); f.request(override);
    const result = await f.event('classic.PreCompact', { trigger: 'manual' });
    assert(result.block);
    assert.equal(f.ledger().compact.status, 'failed');
  }
  const f = observerFixture(t); await f.start(); await f.ordinary(); f.request();
  await f.event('prompt.submit', { text: 'new user input' });
  assert((await f.event('classic.PreCompact', { trigger: 'manual' })).block);
});

test('only native PostCompact completes an operation; overlapping user work makes its result unknown', async (t) => {
  const f = observerFixture(t); await f.start(); await f.ordinary(); f.request();
  await f.event('classic.PreCompact', { trigger: 'manual' });
  assert.equal(f.ledger().compact.status, 'running');
  await f.event('prompt.submit', { text: 'new work' });
  await f.event('classic.PostCompact', { trigger: 'manual' });
  assert.equal(f.ledger().compact.status, 'unknown');
  const clean = observerFixture(t); await clean.start(); await clean.ordinary(); clean.request();
  await clean.event('classic.PreCompact', { trigger: 'manual' });
  await clean.event('classic.PostCompact', { trigger: 'manual' });
  assert.equal(clean.ledger().compact.status, 'completed');
});

test('unrequested compaction cannot produce a requested receipt, and subagent work remains busy', async (t) => {
  const f = observerFixture(t); await f.start(); await f.ordinary();
  await f.event('classic.PreCompact', { trigger: 'manual' });
  await f.event('classic.PostCompact', { trigger: 'manual' });
  assert.equal(f.ledger().compact.id, null);
  await f.event('turn.start', { text: 'child', turnId: 'child-1', agentId: 'child' });
  assert.deepEqual(f.ledger().activeTurns, ['child-1']);
  await f.event('turn.complete', { turnId: 'child-1', agentId: 'child' });
  assert.deepEqual(f.ledger().activeTurns, []);
});

test('delayed heartbeat preserves the request clock; backwards clocks and session end invalidate it', async (t) => {
  const delayed = observerFixture(t); await delayed.start(); await delayed.ordinary();
  delayed.advance(30_000); await delayed.event('turn.complete', { turnId: 'child', agentId: 'child' });
  assert.equal(delayed.ledger().cacheRequest.startedAt, 1_000_000);
  const backwards = observerFixture(t); await backwards.start(); await backwards.ordinary();
  backwards.advance(-10_001); await backwards.event('turn.complete', { turnId: 'child', agentId: 'child' });
  assert.equal(backwards.ledger().cacheRequest, null);
  await delayed.event('session.end');
  assert.equal(delayed.ledger().closed, true);
  assert.equal(delayed.ledger().cacheRequest, null);
});

// WSL2 steps its wall clock back by a second or two (observed: -1.8 s) when
// the host corrects drift. Those steps are not a rollback of the request.
test('a WSL clock step back keeps the cache clock; a step beyond the tolerance still invalidates it', async (t) => {
  const stepped = observerFixture(t); await stepped.start(); await stepped.ordinary();
  const before = stepped.ledger();
  stepped.advance(-1_800); await stepped.event('turn.complete', { turnId: 'child', agentId: 'child' });
  assert.deepEqual(stepped.ledger().cacheRequest, before.cacheRequest);
  assert.equal(stepped.ledger().ordinaryEndedAt, before.ordinaryEndedAt);
  assert.equal(stepped.ledger().clockEpoch, before.clockEpoch);
  stepped.advance(-10_000); await stepped.event('turn.complete', { turnId: 'child', agentId: 'child' });
  assert.equal(stepped.ledger().clockEpoch, before.clockEpoch, 'tolerance applies to each step from the last save');
  const rolled = observerFixture(t); await rolled.start(); await rolled.ordinary();
  const epoch = rolled.ledger().clockEpoch;
  rolled.advance(-10_001); await rolled.event('turn.complete', { turnId: 'child', agentId: 'child' });
  assert.equal(rolled.ledger().clockEpoch, epoch + 1);
});

test('Compact now admits a request prepared just before a WSL clock step back', async (t) => {
  // Reproduces e6ee93ba: Paseo prepared at 04.414, then Claude read 03.491.
  for (const run of [cmd => cmd.compact(async () => {}), cmd => cmd.event('classic.PreCompact', { trigger: 'manual' })]) {
    const f = observerFixture(t); await f.start(); await f.ordinary();
    f.request({ requireCache: false, preparedAt: 1_000_000 + 1_800 });
    const result = await run(f);
    assert.equal(result.text, undefined);
    assert.equal(result.block, undefined);
    assert.equal(f.ledger().compact.status, 'running');
  }
  const automatic = observerFixture(t); await automatic.start(); await automatic.ordinary();
  automatic.request({ preparedAt: 1_000_000 + 10_000 });
  assert.equal((await automatic.event('classic.PreCompact', { trigger: 'manual' })).block, undefined);
  assert.equal(automatic.ledger().compact.status, 'running');
});

test('a request prepared beyond the clock-step tolerance is still refused as expired', async (t) => {
  const f = observerFixture(t); await f.start(); await f.ordinary();
  f.request({ requireCache: false, preparedAt: 1_000_000 + 10_001 });
  const result = await f.compact(async () => { throw new Error('must not compact'); });
  assert.match(result.text, /Reservation expired/);
  assert.equal(f.ledger().compact.reason, 'Reservation expired');
});

test('a no-op compact or local slash command cannot leave the observer permanently busy', async (t) => {
  const f = observerFixture(t); await f.start(); await f.ordinary();
  await f.compact(() => f.event('classic.PreCompact', { trigger: 'manual' }));
  assert.equal(f.ledger().compact.status, 'failed');
  await f.event('prompt.submit', { text: '/help' });
  assert.equal(f.ledger().pendingInputs, 0);
});

test('the /compact command guards a reservation even when policy plugins skip PreCompact', async (t) => {
  for (const override of [{ expiresAt: 0 }, { status: 'cancelled' }, { generation: 'old' }, { revision: 0 }]) {
    const f = observerFixture(t); await f.start(); await f.ordinary(); f.request(override);
    let ran = false;
    const result = await f.compact(async () => { ran = true; });
    assert(result.text, 'the command answers with the refusal instead of compacting');
    assert.equal(ran, false);
    assert.equal(f.ledger().compact.status, 'failed');
  }
});

test('with classic hooks delivered, the command keeps one guard and PostCompact completes it', async (t) => {
  const f = observerFixture(t); await f.start(); await f.ordinary(); f.request();
  await f.compact(async () => {
    assert.equal((await f.event('classic.PreCompact', { trigger: 'manual' })).block, undefined);
    assert.equal(f.ledger().compact.status, 'running');
    await f.event('classic.PostCompact', { trigger: 'manual' });
  });
  const { id, status, revision, reason } = f.ledger().compact;
  assert.deepEqual({ id, status, revision, reason }, { id: 'operation-1', status: 'completed', revision: 1, reason: null });
});

test('with classic hooks skipped by an organization policy, a reset context window completes the receipt', async (t) => {
  const f = observerFixture(t); await f.start(); await f.ordinary(); f.request();
  await f.compact();
  assert.equal(f.ledger().compact.status, 'running', 'a returning command alone is not completion');
  await f.tick();
  assert.equal(f.ledger().compact.status, 'running');
  f.context(undefined);
  await f.tick();
  const { id, status, revision, reason } = f.ledger().compact;
  assert.deepEqual({ id, status, revision, reason }, { id: 'operation-1', status: 'completed', revision: 1, reason: null });
});

test('with classic hooks skipped, an unchanged context window fails', async (t) => {
  const f = observerFixture(t); await f.start(); await f.ordinary(); f.request();
  await f.compact();
  for (let i = 0; i < 19; i++) await f.tick();
  assert.equal(f.ledger().compact.status, 'running');
  await f.tick();
  assert.equal(f.ledger().compact.status, 'failed');
  assert.equal(f.ledger().compact.reason, 'Claude returned without completing compaction');
});

// Paseo 0.16.2 and later deliver input steered into a compaction right after
// the command returns. Submitting it does not refill the context; the next
// model response does.
test('with classic hooks skipped, a context already reset when the command returns completes despite steered input', async (t) => {
  const f = observerFixture(t); await f.start(); await f.ordinary(); f.request();
  await f.compact(async () => f.context(undefined));
  // The steered input is answered before the first 500 ms poll.
  await f.event('prompt.submit', { text: 'steered input', origin: { kind: 'sdk' } });
  await f.event('turn.start', { text: 'steered input', turnId: 'user-2' });
  await f.step('user-2');
  await f.tick();
  const { id, status, reason } = f.ledger().compact;
  assert.deepEqual({ id, status, reason }, { id: 'operation-1', status: 'completed', reason: null });
  assert.equal(JSON.parse(f.mod.files.get(receiptPath('operation-1'))).status, 'completed');
});

test('with classic hooks skipped, input submitted after the command does not stop a later reset from counting', async (t) => {
  const f = observerFixture(t); await f.start(); await f.ordinary(); f.request();
  await f.compact();
  await f.event('prompt.submit', { text: 'steered input', origin: { kind: 'sdk' } });
  assert.equal(f.ledger().compact.status, 'running');
  f.context(undefined);
  await f.tick();
  assert.equal(f.ledger().compact.status, 'completed');
});

test('with classic hooks skipped, a later model request before any reset leaves completion unknown', async (t) => {
  const f = observerFixture(t); await f.start(); await f.ordinary(); f.request();
  await f.compact();
  await f.event('prompt.submit', { text: 'steered input', origin: { kind: 'sdk' } });
  await f.event('turn.start', { text: 'steered input', turnId: 'user-2' });
  await f.step('user-2');
  // A refill cannot be told apart from a compaction that did nothing.
  assert.equal(f.ledger().compact.status, 'unknown');
  f.context(undefined);
  for (let i = 0; i < 21; i++) await f.tick();
  assert.equal(f.ledger().compact.status, 'unknown');
});

test('with classic hooks skipped, a reading that ends after the operation was superseded records nothing', async (t) => {
  for (const [name, supersede] of [
    ['session end', f => f.event('session.end')],
    ['model switch', f => f.event('classic.PostModelSwitch', { to_model: 'another-model' })],
    ['later model request', async f => {
      await f.event('turn.start', { text: 'steered input', turnId: 'user-2' });
      await f.step('user-2');
    }],
  ]) {
    const f = observerFixture(t); await f.start(); await f.ordinary(); f.request();
    await f.compact();
    const reading = f.holdUsage();
    await f.tick();
    await reading.reached;
    await supersede(f);
    f.context(undefined);
    reading.release();
    await f.clock.drained();
    assert.equal(f.ledger().compact.status, 'unknown', name);
  }
});

test('with classic hooks skipped, a reading in flight never rewrites a result already recorded', async (t) => {
  const f = observerFixture(t); await f.start(); await f.ordinary(); f.request();
  await f.compact();
  for (let i = 0; i < 18; i++) await f.tick();
  assert.equal(f.ledger().compact.status, 'running');
  await f.event('turn.start', { text: 'steered input', turnId: 'user-2' });
  // A reading of the window is held while the steered input's model request
  // starts and records its own result, and then reports a reset.
  const reading = f.holdUsage();
  await f.tick();
  await reading.reached;
  await f.step('user-2');
  const recorded = f.ledger().compact.status;
  assert.notEqual(recorded, 'running');
  f.context(undefined);
  reading.release();
  await f.clock.drained();
  assert.equal(f.ledger().compact.status, recorded, 'a terminal result is never rewritten');
});

test('with classic hooks skipped, a reading that ends after the operation was replaced records nothing for it', async (t) => {
  const f = observerFixture(t); await f.start(); await f.ordinary(); f.request();
  await f.compact();
  const reading = f.holdUsage();
  await f.tick();
  await reading.reached;
  // Claude's own automatic compaction supersedes the observer's current operation.
  await f.event('classic.PreCompact', { trigger: 'auto' });
  f.context(undefined);
  reading.release();
  await f.clock.drained();
  assert.equal(f.receipt().status, 'unknown', 'the replaced operation keeps the result it was superseded with');
  assert.deepEqual({ id: f.ledger().compact.id, status: f.ledger().compact.status }, { id: null, status: 'running' });
});

test('with classic hooks skipped, the window is read every 500 ms after the command returns', async (t) => {
  const f = observerFixture(t); await f.start(); await f.ordinary(); f.request();
  await f.compact();
  const returned = f.clock.timers.now();
  await f.tick(); await f.tick();
  const readings = f.mod.startsOf('session.usage').filter(at => at >= returned);
  assert.deepEqual(readings, [returned, returned, returned + 500, returned + 1_000],
    'the baseline before /compact, one reading as it returns, then one every 500 ms');
});

test('with classic hooks skipped, a context reading that fails is retried, and the 10-second limit still applies', async (t) => {
  // The first reading, as the command returns, fails; a later one sees the reset.
  const g = observerFixture(t); await g.start(); await g.ordinary(); g.request();
  await g.compact(async () => { g.context(undefined); g.failUsage(1); });
  assert.equal(g.ledger().compact.status, 'running');
  await g.tick();
  assert.equal(g.ledger().compact.status, 'completed');
  // Readings that keep failing end at the limit as not observed, not a stuck operation.
  const h = observerFixture(t); await h.start(); await h.ordinary(); h.request();
  await h.compact(async () => h.failUsage(1_000));
  for (let i = 0; i < 19; i++) await h.tick();
  assert.equal(h.ledger().compact.status, 'running');
  await h.tick();
  assert.deepEqual([h.ledger().compact.status, h.ledger().compact.reason], ['unknown', TEXT.NOT_OBSERVED],
    'without one reading, the window cannot say compaction did nothing');
});

test('with classic hooks skipped, a context reading that never settles holds neither the command nor the 10-second limit', async (t) => {
  const f = observerFixture(t); await f.start(); await f.ordinary(); f.request();
  let reading;
  // The command returns while the reading it starts stays pending.
  await f.compact(async () => { reading = f.holdUsage(); });
  // Each tick ends although the reading it found still runs.
  for (let i = 0; i < 19; i++) await f.tick();
  assert.equal(f.ledger().compact.status, 'running');
  await f.tick();
  assert.equal(f.ledger().compact.status, 'unknown', 'no reading came back within 10 seconds');
  f.context(undefined);
  reading.release();
  await f.clock.drained();
  assert.equal(f.ledger().compact.status, 'unknown', 'a late reading cannot change it');
});

test('with classic hooks skipped, a reading still pending at the 10-second limit does not defer the failure', async (t) => {
  const f = observerFixture(t); await f.start(); await f.ordinary(); f.request();
  await f.compact();
  for (let i = 0; i < 18; i++) await f.tick();
  // The reading the 9.5-second tick starts is still pending when the limit passes.
  const reading = f.holdUsage();
  await f.tick();
  assert.equal(f.ledger().compact.status, 'running');
  await f.tick();
  assert.equal(f.ledger().compact.status, 'failed');
  // A model request after the limit does not turn the failure into unknown.
  await f.event('turn.start', { text: 'steered input', turnId: 'user-2' });
  reading.release();
  await f.step('user-2');
  assert.equal(f.ledger().compact.status, 'failed');
});

test('with classic hooks skipped, a model request a millisecond before the limit keeps unknown', async (t) => {
  const f = observerFixture(t); await f.start(); await f.ordinary(); f.request();
  await f.compact();
  const returned = f.clock.timers.now();
  await f.clock.to(returned + 9_999);
  await f.event('turn.start', { text: 'steered input', turnId: 'user-2' });
  await f.step('user-2');
  await f.clock.to(returned + 10_000);
  assert.equal(f.ledger().compact.status, 'unknown', 'the limit never rewrites a recorded result');
});

test('without a context reading before /compact, completion stays unknown rather than guessed', async (t) => {
  const f = observerFixture(t); await f.start(); await f.ordinary(); f.request();
  f.context(undefined);
  await f.compact();
  assert.equal(f.ledger().compact.status, 'unknown');
});

test('a model switch invalidates an old reservation without reusing the previous model cache clock', async (t) => {
  const f = observerFixture(t); await f.start(); await f.ordinary(); f.request();
  await f.event('classic.PostModelSwitch', { to_model: 'another-model' });
  assert.equal(f.ledger().ordinaryRevision, null);
  assert.equal(f.ledger().cacheRequest, null);
  assert((await f.event('classic.PreCompact', { trigger: 'manual' })).block);
});

test('a cancelled reservation blocks one late /compact, then the user can compact manually', async (t) => {
  const f = observerFixture(t); await f.start(); await f.ordinary();
  f.writeRequest({ id: 'operation-1', status: 'cancelled' });
  f.advance(3 * 3_600_000);
  await f.ordinary();
  let ran = false;
  const late = await f.compact(async () => { ran = true; });
  assert.match(late.text, /Run \/compact again/);
  assert.equal(ran, false);
  const { id, status, revision, reason } = f.ledger().compact;
  assert.deepEqual({ id, status, revision, reason }, { id: 'operation-1', status: 'failed', revision: 2,
    reason: 'Reservation cancelled' });
  await f.compact(async () => { ran = true; });
  assert.equal(ran, true, 'the user\'s own /compact is no longer blocked');
  assert.equal(f.ledger().compact.id, null);
  const classic = observerFixture(t); await classic.start(); await classic.ordinary();
  classic.writeRequest({ id: 'operation-1', status: 'cancelled' });
  assert((await classic.event('classic.PreCompact', { trigger: 'manual' })).block);
  assert.equal((await classic.event('classic.PreCompact', { trigger: 'manual' })).block, undefined);
});

test('a repeated session start keeps a single heartbeat', async (t) => {
  const f = observerFixture(t); await f.start(); await f.start();
  assert.equal(f.clock.timers.pending, 1);
});


test('operation receipts survive later ordinary activity and session closure', async (t) => {
  const f = observerFixture(t); await f.start(); await f.ordinary(); f.request();
  await f.compact(async () => {
    await f.event('classic.PreCompact', { trigger: 'manual' });
    await f.event('classic.PostCompact');
  });
  const completed = JSON.parse(f.mod.files.get(receiptPath('operation-1')));
  assert.equal(completed.status, 'completed');
  assert.equal(completed.sessionId, 'native-1');
  await f.ordinary(); await f.event('session.end');
  const retained = JSON.parse(f.mod.files.get(receiptPath('operation-1')));
  assert.equal(retained.status, 'completed');
  assert.equal(retained.revision, completed.revision);
  assert.equal(retained.generation, completed.generation);
});

test('the heartbeat rewrites the ledger every five seconds from the session start, not before', async (t) => {
  const f = observerFixture(t); await f.start();
  const started = f.clock.timers.now();
  const ledgerWrites = () => f.mod.writes.filter(write => write.path === LEDGER).length;
  const before = ledgerWrites();
  await f.clock.to(started + HEARTBEAT_MS - 1); await f.clock.drained();
  assert.equal(ledgerWrites(), before);
  await f.clock.to(started + HEARTBEAT_MS); await f.clock.drained();
  assert.equal(ledgerWrites(), before + 1);
  await f.clock.to(started + 2 * HEARTBEAT_MS - 1); await f.clock.drained();
  assert.equal(ledgerWrites(), before + 1);
  await f.clock.to(started + 2 * HEARTBEAT_MS); await f.clock.drained();
  assert.equal(ledgerWrites(), before + 2);
});

test('heartbeat and session closure do not recreate a successfully written expired receipt', async (t) => {
  const f = observerFixture(t); await f.start(); await f.ordinary(); f.request();
  await f.compact(async () => {
    await f.event('classic.PreCompact', { trigger: 'manual' });
    await f.event('classic.PostCompact');
  });
  assert(f.mod.files.has(receiptPath('operation-1')));
  f.mod.files.delete(receiptPath('operation-1'));
  await f.tick(2 * HEARTBEAT_MS); await f.ordinary(); await f.event('session.end');
  assert.equal(f.mod.files.has(receiptPath('operation-1')), false);
  assert.equal(f.ledger().closed, true);
});

test('a new generation in the same launch and session records an attributable query-restart refusal', async (t) => {
  for (const mode of ['command', 'precompact']) {
    const f = observerFixture(t); await f.start();
    const prepared = { launchId: 'launch-1', generation: 'prior-generation', sessionId: 'native-1', revision: 3 };
    f.request(prepared);
    let ran = false;
    const outcome = mode === 'command'
      ? await f.compact(async () => { ran = true; })
      : await f.event('classic.PreCompact', { trigger: 'manual' }, async () => { ran = true; return {}; });
    assert.equal(ran, false, `${mode}: compaction must be blocked`);
    assert.match(mode === 'command' ? outcome.text : outcome.block, /query restarted/i, mode);
    const compact = f.ledger().compact;
    assert.equal(compact.id, 'operation-1', mode);
    assert.equal(compact.status, 'failed', mode);
    assert.equal(compact.refusal, 'query_restarted', mode);
    assert.deepEqual(compact.prepared, prepared, mode);
    assert.match(compact.reason, /query restarted/i, mode);
    const receipt = JSON.parse(f.mod.files.get(receiptPath('operation-1')));
    assert.equal(receipt.id, 'operation-1', mode);
    assert.equal(receipt.launchId, 'launch-1', mode);
    assert.notEqual(receipt.generation, prepared.generation, mode);
    assert.equal(receipt.sessionId, 'native-1', mode);
    assert.equal(receipt.status, 'failed', mode);
    assert.equal(receipt.refusal, 'query_restarted', mode);
    assert.deepEqual(receipt.prepared, prepared, mode);
    // A subsequent manual /compact in the new generation runs unblocked and preserves the refusal receipt.
    await f.compact(async () => { ran = true; });
    assert.equal(ran, true, `${mode}: later manual compact is not blocked`);
    assert.equal(f.ledger().compact.id, null, mode);
    assert.deepEqual(JSON.parse(f.mod.files.get(receiptPath('operation-1'))), receipt, mode);
  }
});

test('different launch, different session or generic cancellation never records a query-restart refusal', async (t) => {
  for (const [name, overrides] of [
    ['different launch', { launchId: 'other-launch', generation: 'prior-generation' }],
    ['different session', { sessionId: 'other-session', generation: 'prior-generation' }],
    ['generic cancellation', { status: 'cancelled', generation: 'prior-generation' }],
  ]) {
    const f = observerFixture(t); await f.start();
    if (overrides.status === 'cancelled')
      f.writeRequest({ id: 'operation-1', status: 'cancelled' });
    else
      f.request(overrides);
    const outcome = await f.compact(async () => { throw new Error('must not compact'); });
    assert(outcome.text, name);
    const receipt = JSON.parse(f.mod.files.get(receiptPath('operation-1')));
    assert.equal(receipt.status, 'failed', name);
    assert.equal(receipt.refusal, undefined, name);
    assert.equal(receipt.prepared, undefined, name);
  }
});

test('a request left prepared causes at most one refusal, whatever commands and compactions follow', async (t) => {
  // Requests from this release carry a preparation identity; earlier ones do not.
  for (const preparation of ['preparation-1', undefined]) {
    const f = observerFixture(t); await f.start(); await f.ordinary();
    f.request({ expiresAt: 0, preparation });
    let runs = 0;
    const manual = () => f.compact(async () => { runs++; });
    assert.match((await manual()).text, /expired/i, `${preparation}: the first command is checked and refused`);
    await manual();
    await f.ordinary();
    await manual();
    assert.equal((await f.event('classic.PreCompact', { trigger: 'manual' })).block, undefined, `${preparation}`);
    assert.equal(runs, 2, `${preparation}: every later command runs as the user's own`);
    assert.equal(f.ledger().compact.id, null, `${preparation}`);
  }
});

test('another preparation of the same operation is checked on its own', async (t) => {
  // An earlier server's requests name no preparation and are told apart by
  // their operation ID only, as the earlier observer did.
  const f = observerFixture(t); await f.start(); await f.ordinary();
  f.request({ expiresAt: 0, preparation: 'first' });
  assert.match((await f.compact()).text, /expired/i);
  f.request({ preparation: 'second' });
  await f.compact(async () => {
    await f.event('classic.PreCompact', { trigger: 'manual' });
    await f.event('classic.PostCompact');
  });
  const compact = f.ledger().compact;
  assert.equal(compact.id, 'operation-1', "admitted as the plugin's request");
  assert.equal(compact.status, 'completed');
  const receipt = JSON.parse(f.mod.files.get(receiptPath('operation-1')));
  assert.equal(receipt.status, 'completed');
  assert.equal(receipt.preparation, 'second', 'the receipt names the preparation it settles');
});

test('the next generation of a launch remembers which preparation was already checked', async (t) => {
  const f = observerFixture(t); await f.start(); await f.ordinary();
  f.request({ expiresAt: 0, preparation: 'left' });
  assert.match((await f.compact()).text, /expired/i);
  await f.newGeneration();
  let ran = false;
  await f.compact(async () => { ran = true; });
  assert.equal(ran, true, 'a request already refused is not refused again after a query restart');
  assert.equal(f.ledger().compact.id, null);
});

test('a refusal of a cancelled request names the preparation it was checked against', async (t) => {
  const f = observerFixture(t); await f.start(); await f.ordinary();
  f.writeRequest({ id: 'operation-1', preparation: 'p', status: 'cancelled' });
  assert.match((await f.compact()).text, /cancelled/i);
  assert.equal(f.ledger().compact.preparation, 'p');
  assert.equal(JSON.parse(f.mod.files.get(receiptPath('operation-1'))).preparation, 'p');
});

test('a request an earlier server prepared, without a preparation, is checked once across its retirement', async (t) => {
  const f = observerFixture(t); await f.start(); await f.ordinary();
  // No preparation identity: the operation ID stands in for one.
  f.request({ expiresAt: 0, preparation: undefined });
  assert.match((await f.compact()).text, /expired/i);
  // Retired as an earlier server writes it: the ID and status only.
  f.writeRequest({ id: 'operation-1', status: 'cancelled' });
  let ran = false;
  await f.compact(async () => { ran = true; });
  assert.equal(ran, true, 'the same request is not refused again once it is cancelled');
});
