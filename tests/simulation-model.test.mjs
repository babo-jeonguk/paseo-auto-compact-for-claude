import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startModel } from './simulation/model.mjs';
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
  const model = await startModel({ scope, clock: fakeHarnessClock() });

  const longPrompt = `${'x'.repeat(4200)}\nYour entire response must be plain text: an <analysis> block followed by a <summary> block.\n<summary>detail</summary>`;
  const reply = await sendMessages(model.url, [
    { role: 'user', content: [{ type: 'text', text: longPrompt }, { type: 'text', text: '<system-reminder>trailing</system-reminder>' }] },
  ]);
  assert.match(reply, /<analysis>[\s\S]+<\/analysis>\n<summary>SIMULATION_REPLY_1: synthetic summary; no tools or files changed\.<\/summary>/);
});

test('synthetic model keeps ordinary and task-notification replies plain without summary tags', async (t) => {
  const scope = cleanupScope(t);
  const model = await startModel({ scope, clock: fakeHarnessClock() });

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
  const model = await startModel({ scope, clock });
  await clock.tick(250);
  await sendMessages(model.url, [{ role: 'user', content: 'BASELINE: reply without tools.' }]);
  assert.equal(model.requests[0].at, 5_000_250);
});

test('the model starts nothing without a clock', async (t) => {
  await assert.rejects(startModel({ scope: cleanupScope(t) }), TypeError);
});
