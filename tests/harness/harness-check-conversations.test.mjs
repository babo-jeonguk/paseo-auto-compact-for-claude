// Which conversations a failed check explains, and what its report keeps of
// them (tests/simulation/check-conversations.mjs), alone and in the check loop.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { waitAll } from '../../shared/wait-all.ts';
import { diagnoseConversations, useConversations, withinCheckConversations } from '../simulation/check-conversations.mjs';
import { RequiredSkipped } from '../simulation/checks.mjs';
import { scenarios } from '../simulation/scenarios.mjs';
import { fakeProcess, loop } from '../support/check-loop.mjs';
import { gate } from '../support/gate.ts';
import { anInstanceOf, assertSame, sameAs } from '../support/same.ts';
import { cleanupScope } from '../support/scope.ts';

const reply = text => ({ item: { type: 'assistant_message', text } });
const shell = { item: { type: 'tool_call' } };
// A fixture whose reads give what the test sets for a conversation, or throw
// it, and which names each conversation it creates, as the real one does; one
// it is told to refuse gets no name.
function reading({ rows = {}, timelines = {}, refused = {} } = {}) {
  const reads = [];
  const read = (name, values, otherwise) => async id => {
    reads.push(`${name} ${id}`);
    const value = values[id];
    if (value instanceof Error) throw value;
    return value === undefined ? otherwise : value;
  };
  return { reads, row: read('row', rows, { status: 'idle' }), timeline: read('timeline', timelines, []),
    async agent(id) {
      if (refused[id]) throw refused[id];
      useConversations(id);
      return id;
    } };
}
const named = async () => (await diagnoseConversations({ fixture: reading() }))?.conversations.map(({ id }) => id);

test('a check has the conversations named within it, each once, in the order first named', async () => {
  useConversations('setup');
  assert.equal(await named(), undefined);
  assert.equal(await withinCheckConversations(async () => {
    assert.equal(await named(), undefined, 'nothing yet');
    useConversations('b', null, undefined, '', 'a');
    useConversations('b', 'c');
    assert.deepEqual(await named(), ['b', 'a', 'c']);
    return 'the check\'s value';
  }), 'the check\'s value');
  await withinCheckConversations(async () => assert.equal(await named(), undefined, 'another check starts with none'));
});

test('two checks at once keep their own, and work left by an ended check reaches no other', async (t) => {
  const scope = cleanupScope(t);
  const second = gate(scope), leftover = gate(scope);
  let left;
  await waitAll([
    withinCheckConversations(async () => {
      useConversations('first');
      left = (async () => { await leftover.pass(); useConversations('late'); return named(); })();
      await second.pass();
      assert.deepEqual(await named(), ['first']);
    }),
    withinCheckConversations(async () => {
      useConversations('second');
      second.release();
      assert.deepEqual(await named(), ['second']);
    }),
  ]);
  await withinCheckConversations(async () => {
    useConversations('next');
    leftover.release();
    assert.equal(await left, undefined);
    assert.deepEqual(await named(), ['next']);
  });
});

test('a check that throws still ends its list, and throws its own error', async (t) => {
  const failure = new Error('the row never scheduled'), leftover = gate(cleanupScope(t));
  let left;
  await assert.rejects(withinCheckConversations(async () => {
    useConversations('a');
    left = (async () => { await leftover.pass(); useConversations('late'); return named(); })();
    throw failure;
  }), sameAs(failure));
  leftover.release();
  assert.equal(await left, undefined);
});

test('each conversation is read by itself: one that cannot be read keeps its error and hides no other', async () => {
  const gone = new Error('no such session'), cut = new Error('connection lost');
  const fixture = reading({
    rows: { a: gone, b: { status: 'busy' }, c: null, d: { status: 'scheduled' } },
    timelines: { b: cut, c: [reply('one'), reply('two'), shell], d: [shell] },
  });
  await withinCheckConversations(async () => {
    useConversations('a', 'b', 'c', 'd');
    const read = diagnoseConversations({ fixture });
    useConversations('named during the read');
    assertSame(await read, { conversations: [{ id: 'a', error: gone }, { id: 'b', error: cut },
      { id: 'c', row: null, lastAssistant: 'two' }, { id: 'd', row: { status: 'scheduled' }, lastAssistant: undefined }] });
  });
  assert.deepEqual(fixture.reads, ['row a', 'row b', 'timeline b', 'row c', 'timeline c', 'row d', 'timeline d']);
});

test('a failed check reports the conversations it created or took, not those of an earlier check', async (t) => {
  const failure = new Error('the reservation stayed');
  const fixture = reading({ rows: { taken: null }, timelines: { created: [reply('done')] } });
  const order = [];
  const { outcome, report } = await loop(t, {
    setup: async root => { root.add('daemon', () => { order.push('daemon stopped'); }); await fixture.agent('setup'); return { fixture }; },
    diagnose: diagnoseConversations,
    checks: [
      { name: 'passing', run: async ({ fixture: f }) => { await f.agent('earlier'); await f.agent('taken'); } },
      { name: 'failing', run: async ({ fixture: f }, { scope, evidence }) => {
        scope.add('check scope', () => { order.push(...fixture.reads, 'check released'); });
        useConversations('taken');
        await f.agent('created');
        evidence({ requests: 1 });
        throw failure;
      } },
      { name: 'after', run: async () => assert.fail('not run') },
    ],
  });
  assertSame(outcome.failures, [{ phase: 'work', name: 'failing', error: failure }]);
  assert.deepEqual(report.evidence.diagnostics, [{ check: 'failing', read: { conversations: [
    { id: 'taken', row: null }, { id: 'created', row: { status: 'idle' }, lastAssistant: 'done' }] } }]);
  assert.deepEqual(report.checks[1].evidence, { requests: 1 });
  assert.deepEqual(order, ['row taken', 'timeline taken', 'row created', 'timeline created', 'check released', 'daemon stopped']);
});

test('a check whose second creation is refused reports the first conversation alone', async (t) => {
  const refusal = new Error('creation refused');
  const { outcome } = await loop(t, {
    setup: async () => ({ fixture: reading({ refused: { second: refusal } }) }),
    diagnose: diagnoseConversations,
    checks: [{ name: 'two at once', run: async ({ fixture: f }) => { await f.agent('first'); await f.agent('second'); } }],
  });
  assertSame(outcome.failures, [{ phase: 'work', name: 'two at once', error: refusal }]);
  assert.deepEqual(outcome.evidence.diagnostics.map(({ read }) => read.conversations.map(({ id }) => id)), [['first']]);
});

test('a conversation whose reads fail is reported with its error, beside the check\'s own failure', async (t) => {
  const failure = new Error('the restart failed'), down = new TypeError('no daemon');
  const { outcome, report } = await loop(t, {
    setup: async () => ({ fixture: reading({ rows: { a: down, b: down } }) }),
    diagnose: diagnoseConversations,
    checks: [{ name: 'restarting', run: async () => { useConversations('a', 'b'); throw failure; } }],
  });
  assertSame(outcome.failures, [{ phase: 'work', name: 'restarting', error: failure }]);
  assertSame(outcome.evidence.diagnostics, [{ check: 'restarting', read: { conversations: [{ id: 'a', error: down }, { id: 'b', error: down }] } }]);
  const [{ read }] = report.evidence.diagnostics;
  assert.ok(read.conversations.every(({ error }) => error.includes(down.message)), 'an error is text in the report');
});

test('a check about no conversation, or one cut short by an interrupt, adds no diagnostic and reads nothing', async (t) => {
  const fixture = reading();
  const about = async (options, run) => {
    const { report } = await loop(t, { setup: async () => ({ fixture }), diagnose: diagnoseConversations,
      checks: [{ name: 'passing', run: async () => { useConversations('earlier'); } }, { name: 'failing', run }], ...options });
    return report.evidence.diagnostics;
  };
  assert.deepEqual(await about({}, async () => { throw new Error('the log holds an undeclared report'); }), []);
  const host = fakeProcess();
  assert.deepEqual(await about({ process: host, signals: ['SIGINT'] },
    async () => { useConversations('a'); host.emit('SIGINT'); throw new Error('cut short'); }), []);
  assert.deepEqual(fixture.reads, []);
});

test('a skip the host had to exercise is diagnosed as a failure, and any other skip is not', async (t) => {
  const run = async () => { useConversations('a'); return { skipped: 'no persistence' }; };
  const { outcome } = await loop(t, {
    setup: async () => ({ fixture: reading() }),
    diagnose: diagnoseConversations,
    required: new Set(['session.persistence']),
    checks: [{ name: 'optional', run }, { name: 'required', capability: 'session.persistence', run }],
  });
  assertSame(outcome.failures[0].error, anInstanceOf(RequiredSkipped, { check: 'required' }));
  assert.deepEqual(outcome.evidence.diagnostics.map(({ check, read }) => [check, read.conversations.map(({ id }) => id)]), [['required', ['a']]]);
});

test('a runner with a diagnosis of its own reports that, and no conversation is read', async (t) => {
  const fixture = reading(), screen = { screenshot: 'page.png' };
  const { outcome } = await loop(t, {
    setup: async () => ({ fixture }),
    diagnose: async () => screen,
    checks: [{ name: 'browser', run: async ({ fixture: f }) => { await f.agent('a'); throw new Error('no pill'); } }],
  });
  assertSame(outcome.evidence.diagnostics, [{ check: 'browser', read: screen }]);
  assert.deepEqual(fixture.reads, []);
});

// What the shared context holds beside the conversations earlier checks left in it.
const notConversations = { baseline: { dueAt: 0 }, sessionId: 'session', expectedReports: [] };

test('a scenario that takes an earlier conversation has named it by the time its first step fails', async () => {
  const down = new Error('the daemon is down');
  // A fixture without a daemon: each call to it, and each value a wait or a
  // path would need of it, throws.
  const fail = () => { throw down; };
  const client = new Proxy({}, { get: () => fail });
  const unavailable = new Proxy({}, {
    get: (_known, key) => (key === 'client' ? client : ['waits', 'clock', 'home', 'root'].includes(key) ? fail() : fail),
  });
  const took = [];
  for (const { name, run } of scenarios) {
    const taken = [];
    const context = new Proxy({ ...notConversations, fixture: unavailable, model: { count: 0, requests: [], setTtl() {} } }, {
      get(known, key) {
        if (key in known) return known[key];
        taken.push(`its ${key}`);
        return `its ${key}`;
      },
    });
    await withinCheckConversations(async () => {
      await assert.rejects(async () => run(context, { scope: { add() {} }, evidence() {} }), sameAs(down), name);
      assert.deepEqual(await named() ?? [], taken, name);
    });
    took.push(taken.length);
  }
  assert.equal(Math.max(...took), 4, 'the overdue scenario takes four');
});
