import assert from 'node:assert/strict';
import test from 'node:test';
import { compactionEligible } from '../shared/eligibility.ts';

const providers = { claude: {}, 'claude-work': { extends: 'claude' }, codex: {} };
const agent = {
  provider: 'claude', archivedAt: null, internal: false, background: false,
  providerUnavailable: false, labels: {}, status: 'idle',
};

test('a live, visible Claude conversation of the user is eligible for compaction', () => {
  assert.equal(compactionEligible(agent, providers), true);
  assert.equal(compactionEligible({ ...agent, provider: 'claude-work' }, providers), true, 'a provider that extends Claude');
  for (const status of ['initializing', 'idle', 'running', 'error'])
    assert.equal(compactionEligible({ ...agent, status }, providers), true, status);
  const unset = { provider: 'claude', labels: {}, status: 'idle' };
  assert.equal(compactionEligible(unset, providers), true, 'optional fields left unset');
  assert.equal(compactionEligible({ ...agent, labels: { other: 'x' } }, providers), true, 'another label');
});

test('each reason a conversation is not the user\'s live Claude conversation makes it ineligible on its own', () => {
  for (const [why, change] of [
    ['another provider', { provider: 'codex' }],
    ['a provider the host does not configure', { provider: 'unknown' }],
    ['archived', { archivedAt: '2026-12-01T00:00:00.000Z' }],
    ['internal', { internal: true }],
    ['in the background', { background: true }],
    ['its provider unavailable', { providerUnavailable: true }],
    ['a subagent of another conversation', { labels: { 'paseo.parent-agent-id': 'p' } }],
    ['closed', { status: 'closed' }],
  ]) assert.equal(compactionEligible({ ...agent, ...change }, providers), false, why);
});

test('a provider chain that loops never reaches Claude', () => {
  assert.equal(compactionEligible({ ...agent, provider: 'a' }, { a: { extends: 'b' }, b: { extends: 'a' } }), false);
});
