import assert from 'node:assert/strict';
import test from 'node:test';
import { compactionEligible } from './eligibility.ts';

const agent = {
  archivedAt: null, internal: false, background: false,
  providerUnavailable: false, labels: {}, status: 'idle',
};

test('a live, visible Claude conversation of the user is eligible for compaction', () => {
  assert.equal(compactionEligible(agent, true), true);
  for (const status of ['initializing', 'idle', 'running', 'error'])
    assert.equal(compactionEligible({ ...agent, status }, true), true, status);
  const unset = { labels: {}, status: 'idle' };
  assert.equal(compactionEligible(unset, true), true, 'optional fields left unset');
  assert.equal(compactionEligible({ ...agent, labels: { other: 'x' } }, true), true, 'another label');
});

test('each reason a conversation is not the user\'s live Claude conversation makes it ineligible on its own', () => {
  for (const [why, change] of [
    ['archived', { archivedAt: '2026-12-01T00:00:00.000Z' }],
    ['internal', { internal: true }],
    ['in the background', { background: true }],
    ['its provider unavailable', { providerUnavailable: true }],
    ['a subagent of another conversation', { labels: { 'paseo.parent-agent-id': 'p' } }],
    ['closed', { status: 'closed' }],
  ]) assert.equal(compactionEligible({ ...agent, ...change }, true), false, why);
  assert.equal(compactionEligible(agent, false), false, 'another provider');
});
