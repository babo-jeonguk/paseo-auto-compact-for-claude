// The web app's address of one conversation (conversationPath in
// tests/simulation/fixture.mjs): Paseo's agent deep link under the server ID
// the daemon announced, so a runner opens the conversation it holds by its ID
// and never another one with the same title.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NoServerInfo, conversationPath } from './simulation/fixture.mjs';
import { anInstanceOf, sameAs } from './support/same.ts';

test('a conversation opens at Paseo\'s agent deep link under the announced server ID', () => {
  assert.equal(conversationPath({ serverId: 'srv_KWV4zHV9B83i' }, '0b6d3c1e-7f4a-4c2b-9d1e-5a6f7b8c9d0e'),
    '/h/srv_KWV4zHV9B83i/agent/0b6d3c1e-7f4a-4c2b-9d1e-5a6f7b8c9d0e');
});

test('each part of the deep link is encoded as a path segment', () => {
  assert.equal(conversationPath({ serverId: 'srv a/b' }, 'id?#'), '/h/srv%20a%2Fb/agent/id%3F%23');
});

test('a client that has heard no server info yet fails with its own type', () => {
  assert.throws(() => conversationPath(null, 'agent'), sameAs(anInstanceOf(NoServerInfo, { agentId: 'agent' })));
});
