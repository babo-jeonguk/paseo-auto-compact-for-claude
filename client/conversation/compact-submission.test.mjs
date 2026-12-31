import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createCompactSubmissions } from './compact-submission.ts';

test('unconfirmed submissions survive remount and keep their ID only for the same input', () => {
  let count = 0;
  const submissions = createCompactSubmissions(() => `request-${++count}`);
  const input = { agentId: 'a', revision: 'rev', target: { sessionId: 'native-a', activityKey: 'activity-1' } };
  const original = submissions.prepare('host-a', input, 'first');
  assert.equal(submissions.ownedBy('first', 'host-a', 'a'), original.operationId);
  assert.deepEqual(submissions.prepare('host-a', structuredClone(input), 'first'), original);
  assert.notEqual(submissions.prepare('host-b', { agentId: 'a', revision: 'rev' }, 'other').operationId, original.operationId);
  assert.notEqual(submissions.prepare('host-a', { agentId: 'b', revision: 'rev' }, 'other').operationId, original.operationId);
  submissions.acknowledge('host-a', 'a', 'foreign');
  assert.equal(submissions.ownedBy('first', 'host-a', 'a'), original.operationId);
  submissions.acknowledge('host-a', 'a', original.operationId);
  assert.equal(submissions.ownedBy('first', 'host-a', 'a'), null);
  assert.notEqual(submissions.prepare('host-a', input, 'first').operationId, original.operationId);
});

test('changed input replaces an unconfirmed submission instead of resending the old one', () => {
  let count = 0;
  const submissions = createCompactSubmissions(() => `request-${++count}`);
  const target = { sessionId: 'native-a', activityKey: 'activity-1' };
  const original = submissions.prepare('host-a', { agentId: 'a', revision: 'rev', target }, 'first');
  for (const changed of [{ revision: 'new-rev', target }, { revision: 'rev', target: { ...target, activityKey: 'activity-2' } },
    { revision: 'rev', target: { ...target, sessionId: 'native-b' } }, { revision: 'rev' }]) {
    const next = submissions.prepare('host-a', { agentId: 'a', ...changed }, 'first');
    assert.notEqual(next.operationId, original.operationId);
    assert.equal(submissions.ownedBy('first', 'host-a', 'a'), next.operationId);
    assert.equal(next.revision, changed.revision);
  }
  submissions.acknowledge('host-a', 'a', original.operationId);
  assert.notEqual(submissions.ownedBy('first', 'host-a', 'a'), null, 'the replaced ID no longer acknowledges the new one');
});

test('retrying from a replacement transfers the pending notice without adding the owner to the request', () => {
  const submissions = createCompactSubmissions(() => 'request');
  const input = { agentId: 'a', revision: 'rev' };
  const first = submissions.prepare('host', input, 'first');
  assert.equal(submissions.ownedBy('first', 'host', 'a'), first.operationId);
  assert.equal(submissions.ownedBy('replacement', 'host', 'a'), null);
  assert.deepEqual(submissions.prepare('host', input, 'replacement'), { ...input, operationId: first.operationId });
  assert.equal(submissions.ownedBy('first', 'host', 'a'), null);
  assert.equal(submissions.ownedBy('replacement', 'host', 'a'), first.operationId);
  submissions.acknowledge('host', 'a', first.operationId);
  assert.equal(submissions.ownedBy('replacement', 'host', 'a'), null);
});
