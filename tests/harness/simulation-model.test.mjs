// The synthetic model (tests/simulation/model.mjs): its replies, and a held
// request (Table C of the run's design) under either owner, a unit test's
// cleanup scope or the run.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { inspect } from 'node:util';
import { HoldAlreadyArmed, ModelRequestFailed, startModel } from '../simulation/model.mjs';
import { MissingDependency, runHarness } from '../simulation/scope.mjs';
import { failureOf } from '../../shared/wait-all.ts';
import { changes } from '../support/changes.ts';
import { anInstanceOf, assertSame, sameAs } from '../support/same.ts';
import { cleanupScope } from '../support/scope.ts';
import { fakeHarnessClock } from '../support/timers.ts';

// A request to the model that resolves with its status and text, or with the
// failure of a connection the model ended unanswered. The whole request, its
// answer read included, is the test's: when the test ends (its timeout aborts
// `signal`) the request rejects with that end, never as an unanswered one, so
// a row waiting on it fails and the driver still ends the owner.
const ask = (url, signal, body = { model: 'claude-sonnet-4-6[1m]', messages: [{ role: 'user', content: 'BASELINE' }] }) =>
  fetch(`${url}/v1/messages`, { method: 'POST', headers: { 'content-type': 'application/json' }, signal,
    body: typeof body === 'string' ? body : JSON.stringify(body) })
    .then(async response => ({ status: response.status, text: await response.text() }), error => {
      if (signal.aborted) throw signal.reason;
      return { error };
    });

// A request through ask whose answer must be a 200: the text of its streamed
// reply.
async function sendMessages(url, signal, messages) {
  const answer = await ask(url, signal, { model: 'claude-sonnet-4-6[1m]', messages });
  assert.equal(answer.status, 200, `the model answered ${inspect(answer)}`);
  const texts = answer.text
    .split('\n')
    .filter(line => line.startsWith('data: '))
    .map(line => JSON.parse(line.slice(6)))
    .filter(event => event.type === 'content_block_delta' && event.delta?.type === 'text_delta')
    .map(event => event.delta.text);
  return texts.join('');
}

test('synthetic model wraps compaction replies in analysis and summary tags, even past 4000 chars', async (t) => {
  const scope = cleanupScope(t);
  const model = await startModel({ owner: scope, clock: fakeHarnessClock(), ports: unprobed });

  const longPrompt = `${'x'.repeat(4200)}\nYour entire response must be plain text: an <analysis> block followed by a <summary> block.\n<summary>detail</summary>`;
  const reply = await sendMessages(model.url, t.signal, [
    { role: 'user', content: [{ type: 'text', text: longPrompt }, { type: 'text', text: '<system-reminder>trailing</system-reminder>' }] },
  ]);
  assert.match(reply, /<analysis>[\s\S]+<\/analysis>\n<summary>SIMULATION_REPLY_1: synthetic summary; no tools or files changed\.<\/summary>/);
});

test('synthetic model keeps ordinary and task-notification replies plain without summary tags', async (t) => {
  const scope = cleanupScope(t);
  const model = await startModel({ owner: scope, clock: fakeHarnessClock(), ports: unprobed });

  const ordinary = await sendMessages(model.url, t.signal, [{ role: 'user', content: 'BASELINE: reply without tools.' }]);
  assert.equal(ordinary, 'SIMULATION_REPLY_1: synthetic summary; no tools or files changed.');

  const notification = await sendMessages(model.url, t.signal, [
    {
      role: 'user',
      content: [
        { type: 'text', text: '<system-reminder>\n[SYSTEM NOTIFICATION - NOT USER INPUT]\n<task-notification><summary>Agent "Synthetic activity check" finished</summary></task-notification>\n</system-reminder>' },
      ],
    },
  ]);
  assert.equal(notification, 'SIMULATION_REPLY_2: synthetic summary; no tools or files changed.');

  const reversedTags = await sendMessages(model.url, t.signal, [{ role: 'user', content: 'literal </summary> before <summary>' }]);
  assert.equal(reversedTags, 'SIMULATION_REPLY_3: synthetic summary; no tools or files changed.');

  const empty = await sendMessages(model.url, t.signal, []);
  assert.equal(empty, 'SIMULATION_REPLY_4: synthetic summary; no tools or files changed.');
});

test('the model stamps a request\'s arrival from the clock it is given', async (t) => {
  const scope = cleanupScope(t);
  const clock = fakeHarnessClock(5_000_000);
  const model = await startModel({ owner: scope, clock, ports: unprobed });
  await clock.tick(250);
  await sendMessages(model.url, t.signal, [{ role: 'user', content: 'BASELINE: reply without tools.' }]);
  assert.equal(model.requests[0].at, 5_000_250);
});

// Each missing dependency on its own, the others given: the model rejects
// naming the one it lacks and binds no port.
for (const missing of ['owner', 'clock', 'ports']) {
  test(`the model starts nothing without its ${missing}`, async (t) => {
    const bound = [];
    const given = { owner: cleanupScope(t), clock: fakeHarnessClock(), ports: { port: port => { bound.push(port); } } };
    delete given[missing];
    await assert.rejects(startModel(given), sameAs(anInstanceOf(MissingDependency, { dependency: missing })));
    assertSame(bound, []);
  });
}


// Waits until the request `answer` takes `hold`, on the state each of them
// leaves. A request that settles first fails the row with what it got, rather
// than waiting for a hold it will never take, and so does one the test's end
// rejected (see ask). The body then throws, so the driver still ends the owner
// and closes the model.
async function heldBy(hold, answer) {
  const seen = changes();
  let took = false, early, broken;
  const failed = error => { broken = error; seen.changed(); };
  hold.reached.then(() => { took = true; seen.changed(); }).catch(failed);
  answer.then(outcome => { early = { outcome }; seen.changed(); }).catch(failed);
  await seen.until(() => {
    if (broken !== undefined) throw broken;
    return took || early !== undefined;
  });
  if (!took) assert.fail(`the request settled before it took the hold: ${inspect(early.outcome)}`);
}

// A process stand-in for a run made in a test: nothing it records ends the test.
function fakeProcess() {
  const host = new EventEmitter();
  Object.assign(host, { exitCode: undefined, exit: () => {} });
  host.stderr = { write: (text, done) => { done?.(); } };
  host.stdout = { write: (text, done) => { done?.(); } };
  return host;
}
// Runs `work(run)` as a whole run on fakes, and gives its outcome.
// These tests check the model, not its port: they give it a port sink that
// keeps nothing (tests/harness/harness-ports.test.mjs checks the registration).
const unprobed = { port: () => {} };
// The nested type the model's 500 answers with, so a check tells a failure of
// the synthetic model apart from one of the plugin or of Claude.
const failureType = answer => JSON.parse(answer.text).error?.type;

function underRun(work) {
  return runHarness(root => work(root.run), { clock: fakeHarnessClock(), process: fakeProcess(), signals: [], publish: () => {} });
}

// The model's work under each of its owners, as one driver: it begins the
// owner, starts the model on it with that owner's clock and ports (the model
// registers its own close with the owner), runs `body`, then ends the owner
// (settling every step still held) whatever `body` did, and gives what the
// owner reported. A cleanup scope is ended here rather than by the test
// runner, so its report can be read; a body that failed fails the test with
// the owner's failures beside it. Under a run, `phases` says how each failure
// reached it.
const owners = {
  'a cleanup scope': async (body, signal) => {
    const ends = [];
    const owner = cleanupScope({ after: end => { ends.push(end); }, diagnostic: () => {} });
    let value, broken = null;
    try {
      value = await body(owner, on => startModel({ owner: on, clock: fakeHarnessClock(), ports: unprobed }), signal);
    } catch (error) {
      broken = error;
    }
    let failures = [];
    for (const end of ends.reverse()) {
      try { await end(); } catch (error) { failures = error instanceof AggregateError ? error.errors : [error]; }
    }
    if (broken !== null) throw failureOf([broken, ...failures]);
    return { value, returned: true, failures };
  },
  'the run': async (body, signal) => {
    let value, returned = false;
    const outcome = await underRun(async run => {
      value = await body(run, on => startModel({ owner: on, clock: run.clock, ports: run }), signal);
      returned = true;
    });
    return { value, returned, failures: outcome.failures.map(({ error }) => error), phases: outcome.failures.map(({ phase }) => phase) };
  },
};

// Table C, one row set for both owners: `body(owner, start, signal)` drives the model
// (`signal` is the test's, for every request it makes)
// and may give a value for `afterEnd(value)`, checked once the owner has ended; `failures` is
// what the owner must report.
const rows = [
  { name: 'C1: a second hold while one is armed throws', failures: [], async body(owner, start) {
    const model = await start(owner);
    model.holdNext();
    assert.throws(() => model.holdNext(), HoldAlreadyArmed);
  } },
  { name: 'C2, C4: the request that takes the hold waits for its release, then is answered', failures: [], async body(owner, start, signal) {
    const model = await start(owner);
    const hold = model.holdNext();
    assert.equal(hold.requestId, null);
    const answer = ask(model.url, signal);
    await heldBy(hold, answer);
    assert.equal(hold.requestId, 1);
    assert.equal(model.requests[0].answered, false);
    hold.release();
    assert.equal((await answer).status, 200);
    assert.equal(model.requests[0].answered, true);
  } },
  { name: 'C3: a hold released before any request arrives lets the next request pass at once', failures: [], async body(owner, start, signal) {
    const model = await start(owner);
    const hold = model.holdNext();
    hold.release();
    assert.equal((await ask(model.url, signal)).status, 200);
    assert.equal(hold.requestId, 1);
  } },
  { name: 'C5, C9: an armed hold is disarmed by close, and close and release again do nothing', failures: [], async body(owner, start) {
    const model = await start(owner);
    const hold = model.holdNext();
    await model.close();
    await model.close();
    hold.release();
    assert.equal(hold.requestId, null);
  } },
  { name: 'C6, C-I1: close ends a held request unanswered', failures: [], async body(owner, start, signal) {
    const model = await start(owner);
    const hold = model.holdNext();
    const answer = ask(model.url, signal);
    await heldBy(hold, answer);
    await model.close();
    assert.ok((await answer).error, 'the connection ended without an answer');
    hold.release();
    assertSame(model.requests.map(({ answered, cancelled }) => ({ answered, cancelled })), [{ answered: false, cancelled: true }]);
  } },
  { name: 'C7: the owner\'s end ends a held request unanswered', failures: [], async body(owner, start, signal) {
    const model = await start(owner);
    const hold = model.holdNext();
    const answer = ask(model.url, signal);
    await heldBy(hold, answer);
    return { model, answer };
  }, async afterEnd({ model, answer }) {
    assert.ok((await answer).error, 'the connection ended without an answer');
    assert.equal(model.requests[0].answered, false);
  } },
  { name: 'two holds in sequence: each request keeps its own id, whichever is released first', failures: [], async body(owner, start, signal) {
    const model = await start(owner);
    const first = model.holdNext();
    const one = ask(model.url, signal);
    await heldBy(first, one);
    const second = model.holdNext();
    const two = ask(model.url, signal);
    await heldBy(second, two);
    assertSame([first.requestId, second.requestId], [1, 2]);
    second.release();
    assert.match((await two).text, /SIMULATION_REPLY_2/);
    first.release();
    assert.match((await one).text, /SIMULATION_REPLY_1/);
  } },
  { name: 'C11: a body that is not JSON makes no entry and gets a typed 500, and the failure is noted',
    failures: [anInstanceOf(ModelRequestFailed, { request: 'r1' })], async body(owner, start, signal) {
      const model = await start(owner);
      const answer = await ask(model.url, signal, '{not json');
      assert.equal(answer.status, 500);
      assert.equal(JSON.parse(answer.text).type, 'error');
      assert.equal(failureType(answer), 'simulation_model_failure');
      assert.equal(model.count, 0);
    } },
  (() => {
    const fault = new Error('the held step failed');
    return { name: 'C8: a fault in the held step, on a live model, fails that entry by its id with a typed 500; the next request is answered',
      failures: [anInstanceOf(ModelRequestFailed, { request: 1, cause: fault })], async body(owner, start, signal) {
        // The owner as it is, except that the one hold holdNext() registers is
        // kept by the test, so it can fail that step while the model is live.
        let keep = false;
        const stepEnds = [];
        const seam = Object.create(owner, { hold: { value: end => { if (keep) stepEnds.push(end); else owner.hold(end); } } });
        const model = await start(seam);
        keep = true;
        const hold = model.holdNext();
        keep = false;
        const answering = ask(model.url, signal);
        await heldBy(hold, answering);
        assert.equal(hold.requestId, 1);
        assert.equal(stepEnds.length, 1, 'only the step\'s hold is kept');
        stepEnds[0](fault);
        const answer = await answering;
        assert.equal(answer.status, 500);
        assert.equal(failureType(answer), 'simulation_model_failure');
        assertSame(model.requests.map(({ id, answered, failed }) => ({ id, answered, failed })), [{ id: 1, answered: false, failed: true }]);
        assert.equal((await ask(model.url, signal)).status, 200, 'the model still answers');
      } };
  })(),
];

for (const [ownerName, drive] of Object.entries(owners)) {
  for (const row of rows) {
    test(`${row.name}, under ${ownerName}`, async (t) => {
      const { value, returned, failures, phases } = await drive(row.body, t.signal);
      // The checks after the end run only on what the body returned, and each
      // failure is kept beside the owner's report rather than instead of it.
      const checks = [];
      const check = async step => { try { await step(); } catch (error) { checks.push(error); } };
      if (row.afterEnd && returned) await check(() => row.afterEnd(value));
      await check(() => assertSame(failures, row.failures));
      // Every failure the model makes is a tracked work's, noted to the run (Table W7).
      if (phases) await check(() => assertSame(phases, row.failures.map(() => 'tracked')));
      if (checks.length > 0) throw failureOf(checks);
    });
  }
}
