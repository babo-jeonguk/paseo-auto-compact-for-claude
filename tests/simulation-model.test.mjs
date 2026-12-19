// The synthetic model (tests/simulation/model.mjs): its replies, and a held
// request (Table C of the run's design) under either owner, a unit test's
// cleanup scope or the run.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { HoldAlreadyArmed, ModelRequestFailed, startModel } from './simulation/model.mjs';
import { runHarness } from './simulation/scope.mjs';
import { anInstanceOf, assertSame } from './support/same.ts';
import { cleanupScope } from './support/scope.ts';
import { fakeHarnessClock } from './support/timers.ts';

async function sendMessages(url, messages) {
  const response = await fetch(`${url}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'claude-sonnet-4-6[1m]', messages }),
  });
  assert.equal(response.status, 200);
  const sse = await response.text();
  const texts = sse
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
  const reply = await sendMessages(model.url, [
    { role: 'user', content: [{ type: 'text', text: longPrompt }, { type: 'text', text: '<system-reminder>trailing</system-reminder>' }] },
  ]);
  assert.match(reply, /<analysis>[\s\S]+<\/analysis>\n<summary>SIMULATION_REPLY_1: synthetic summary; no tools or files changed\.<\/summary>/);
});

test('synthetic model keeps ordinary and task-notification replies plain without summary tags', async (t) => {
  const scope = cleanupScope(t);
  const model = await startModel({ owner: scope, clock: fakeHarnessClock(), ports: unprobed });

  const ordinary = await sendMessages(model.url, [{ role: 'user', content: 'BASELINE: reply without tools.' }]);
  assert.equal(ordinary, 'SIMULATION_REPLY_1: synthetic summary; no tools or files changed.');

  const notification = await sendMessages(model.url, [
    {
      role: 'user',
      content: [
        { type: 'text', text: '<system-reminder>\n[SYSTEM NOTIFICATION - NOT USER INPUT]\n<task-notification><summary>Agent "Synthetic activity check" finished</summary></task-notification>\n</system-reminder>' },
      ],
    },
  ]);
  assert.equal(notification, 'SIMULATION_REPLY_2: synthetic summary; no tools or files changed.');

  const reversedTags = await sendMessages(model.url, [{ role: 'user', content: 'literal </summary> before <summary>' }]);
  assert.equal(reversedTags, 'SIMULATION_REPLY_3: synthetic summary; no tools or files changed.');

  const empty = await sendMessages(model.url, []);
  assert.equal(empty, 'SIMULATION_REPLY_4: synthetic summary; no tools or files changed.');
});

test('the model stamps a request\'s arrival from the clock it is given', async (t) => {
  const scope = cleanupScope(t);
  const clock = fakeHarnessClock(5_000_000);
  const model = await startModel({ owner: scope, clock, ports: unprobed });
  await clock.tick(250);
  await sendMessages(model.url, [{ role: 'user', content: 'BASELINE: reply without tools.' }]);
  assert.equal(model.requests[0].at, 5_000_250);
});

test('the model starts nothing without a clock or an owner', async (t) => {
  await assert.rejects(startModel({ owner: cleanupScope(t) }), TypeError);
  await assert.rejects(startModel({ clock: fakeHarnessClock() }), TypeError);
});

// A request to the model that resolves with its status and text, or with the
// failure of a connection the model ended unanswered.
const ask = (url, body = { model: 'claude-sonnet-4-6[1m]', messages: [{ role: 'user', content: 'BASELINE' }] }) =>
  fetch(`${url}/v1/messages`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body) })
    .then(async response => ({ status: response.status, text: await response.text() }), error => ({ error }));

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
// keeps nothing (tests/harness-ports.test.mjs checks the registration).
const unprobed = { port: () => {} };
// The nested type the model's 500 answers with, so a check tells a failure of
// the synthetic model apart from one of the plugin or of Claude.
const failureType = answer => JSON.parse(answer.text).error?.type;

function underRun(work) {
  return runHarness(root => work(root.run), { clock: fakeHarnessClock(), process: fakeProcess(), signals: [], publish: () => {} });
}

test('C1: a second hold while one is armed throws', async (t) => {
  const model = await startModel({ owner: cleanupScope(t), clock: fakeHarnessClock(), ports: unprobed });
  model.holdNext();
  assert.throws(() => model.holdNext(), HoldAlreadyArmed);
});

test('C2, C4: the request that takes the hold waits for its release, then is answered', async (t) => {
  const model = await startModel({ owner: cleanupScope(t), clock: fakeHarnessClock(), ports: unprobed });
  const hold = model.holdNext();
  assert.equal(hold.requestId, null);
  const answer = ask(model.url);
  await hold.reached;
  assert.equal(hold.requestId, 1);
  assert.equal(model.requests[0].answered, false);
  hold.release();
  assert.equal((await answer).status, 200);
  assert.equal(model.requests[0].answered, true);
});

test('C3: a hold released before any request arrives lets the next request pass at once', async (t) => {
  const model = await startModel({ owner: cleanupScope(t), clock: fakeHarnessClock(), ports: unprobed });
  const hold = model.holdNext();
  hold.release();
  assert.equal((await ask(model.url)).status, 200);
  assert.equal(hold.requestId, 1);
});

test('C5, C9: an armed hold is disarmed by close, and close and release again do nothing', async (t) => {
  const model = await startModel({ owner: cleanupScope(t), clock: fakeHarnessClock(), ports: unprobed });
  const hold = model.holdNext();
  await model.close();
  await model.close();
  hold.release();
  assert.equal(hold.requestId, null);
});

test('C6, C-I1: close ends a held request unanswered', async (t) => {
  const model = await startModel({ owner: cleanupScope(t), clock: fakeHarnessClock(), ports: unprobed });
  const hold = model.holdNext();
  const answer = ask(model.url);
  await hold.reached;
  await model.close();
  assert.ok((await answer).error, 'the connection ended without an answer');
  hold.release();
  assertSame(model.requests.map(({ answered, cancelled }) => ({ answered, cancelled })), [{ answered: false, cancelled: true }]);
});

test('C7: the owner\'s end ends a held request unanswered, and the run passes', async () => {
  let answer, model;
  const outcome = await underRun(async run => {
    model = await startModel({ owner: run, clock: run.clock, ports: run });
    const hold = model.holdNext();
    answer = ask(model.url);
    await hold.reached;
  });
  assert.ok((await answer).error, 'the connection ended without an answer');
  assert.equal(model.requests[0].answered, false);
  assertSame(outcome.failures, []);
});

test('two holds in sequence: each request keeps its own id, whichever is released first', async (t) => {
  const model = await startModel({ owner: cleanupScope(t), clock: fakeHarnessClock(), ports: unprobed });
  const first = model.holdNext();
  const one = ask(model.url);
  await first.reached;
  const second = model.holdNext();
  const two = ask(model.url);
  await second.reached;
  assertSame([first.requestId, second.requestId], [1, 2]);
  second.release();
  assert.match((await two).text, /SIMULATION_REPLY_2/);
  first.release();
  assert.match((await one).text, /SIMULATION_REPLY_1/);
});

test('C11: a body that is not JSON makes no entry and gets a typed 500, and the failure is noted', async () => {
  let answer, model;
  const outcome = await underRun(async run => {
    model = await startModel({ owner: run, clock: run.clock, ports: run });
    answer = await ask(model.url, '{not json');
  });
  assert.equal(answer.status, 500);
  assert.equal(JSON.parse(answer.text).type, 'error');
  assert.equal(failureType(answer), 'simulation_model_failure');
  assert.equal(model.count, 0);
  assertSame(outcome.failures.map(({ phase, error }) => ({ phase, error })),
    [{ phase: 'tracked', error: anInstanceOf(ModelRequestFailed, { request: 'r1' }) }]);
});

test('C8: a fault after the request has its entry fails that entry by its id, gets a typed 500, and is noted', async () => {
  let answer, model;
  const fault = new Error('the hold failed');
  const outcome = await underRun(async run => {
    // The run as the model's owner, except that the test keeps each held
    // step's end, so it can end the step with its own fault.
    const ends = [];
    const owner = Object.create(run, { hold: { value: end => { ends.push(end); } } });
    model = await startModel({ owner, clock: run.clock, ports: run });
    const hold = model.holdNext();
    const answering = ask(model.url);
    await hold.reached;
    assert.equal(model.count, 1, 'the request has its entry');
    for (const end of ends) end(fault);
    answer = await answering;
  });
  assert.equal(answer.status, 500);
  assert.equal(failureType(answer), 'simulation_model_failure');
  assertSame(model.requests.map(({ id, answered, failed }) => ({ id, answered, failed })), [{ id: 1, answered: false, failed: true }]);
  assertSame(outcome.failures.map(({ phase, error }) => ({ phase, error })),
    [{ phase: 'tracked', error: anInstanceOf(ModelRequestFailed, { request: 1, cause: fault }) }]);
});
