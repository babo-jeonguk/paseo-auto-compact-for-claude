import assert from 'node:assert/strict';
import test from 'node:test';
import { conversationMode } from './eligibility.ts';

const agent = {
  archivedAt: null, internal: false, background: false,
  providerUnavailable: false, labels: {}, status: 'idle',
};

test('a live, visible Claude conversation of the user is eligible for compaction', () => {
  assert.equal(conversationMode(agent, true), 'live');
  for (const status of ['initializing', 'idle', 'running', 'error'])
    assert.equal(conversationMode({ ...agent, status }, true), 'live', status);
  const unset = { labels: {}, status: 'idle' };
  assert.equal(conversationMode(unset, true), 'live', 'optional fields left unset');
  assert.equal(conversationMode({ ...agent, labels: { other: 'x' } }, true), 'live', 'another label');
});

test('each reason a conversation is not the user\'s live Claude conversation makes it ineligible on its own', () => {
  for (const [why, change] of [
    ['archived', { archivedAt: '2026-12-01T00:00:00.000Z' }],
    ['internal', { internal: true }],
    ['in the background', { background: true }],
    ['its provider unavailable', { providerUnavailable: true }],
    ['a subagent of another conversation', { labels: { 'paseo.parent-agent-id': 'p' } }],
  ]) {
    for (const status of ['idle', 'closed'])
      assert.equal(conversationMode({ ...agent, status, ...change }, true), null, why);
  }
  for (const status of ['idle', 'closed'])
    assert.equal(conversationMode({ ...agent, status }, false), null, 'another provider');
});

test('a visible closed Claude conversation offers history only', () => {
  assert.equal(conversationMode({ ...agent, status: 'closed' }, true), 'closed');
});
