// What Paseo and Claude themselves recorded of one dispatched /compact, read
// apart from the plugin: Claude's receipt for the operation ID, and the
// conversation's timeline on the daemon.
import assert from 'node:assert/strict';

export const completedBoundaries = rows => rows.filter(row => row.item.type === 'compaction' && row.item.status === 'completed');

// The operation's /compact in one read of the timeline: the messages carrying
// its ID, every completed compaction, and those in the first message's turn.
export function commandTrace(rows, operationId) {
  const commands = rows.filter(row => row.item.type === 'user_message' && row.item.clientMessageId === operationId);
  const completed = completedBoundaries(rows);
  const turnId = commands[0]?.turnId;
  return { commands, completed, onTurn: turnId ? completed.filter(row => row.turnId === turnId) : [] };
}

// Checks the plugin's outcome (`state`) of an operation it dispatched against
// Claude's receipt for that request and a completed manual compaction boundary
// in the /compact message's own turn. Both mean success; anything less never
// does. The returned evidence says which way it went, for the caller to check,
// with how many completed compactions the conversation has and the trigger of
// each one in the command's own turn.
export async function nativeOutcome(f, agentId, operationId, state) {
  // Claude recorded an outcome for a dispatched command and Paseo one command
  // row. The plugin pre-creates an empty receipt file, which is not a record.
  const receipt = await f.receipt(agentId, operationId);
  assert.equal(receipt.id, operationId, `Claude recorded the request: ${JSON.stringify(receipt)}`);
  assert(['completed', 'failed', 'unknown'].includes(receipt.status), JSON.stringify(receipt));
  const { commands, completed, onTurn } = commandTrace(await f.timeline(agentId), operationId);
  assert.equal(commands.length, 1, '/compact is sent exactly once');
  assert(commands[0].turnId, 'the command row names its turn');
  const turnTriggers = onTurn.map(row => row.item.trigger);
  const evidence = { outcome: state, native: receipt.status, boundary: turnTriggers.includes('manual'),
    boundaries: completed.length, turnTriggers };
  assert.equal(state === 'succeeded', receipt.status === 'completed' && evidence.boundary, JSON.stringify(evidence));
  return { ...evidence, receipt };
}

// Checks that `operation` is the conversation's only compaction, succeeded by
// that evidence, in the session it had before and with one model request.
export async function assertSingleNativeCompaction(f, agentId, operation, { sessionId, requestsBefore, requestsNow }) {
  assert.equal(requestsNow, requestsBefore + 1);
  assert.equal((await f.refresh(agentId)).persistence.sessionId, sessionId);
  assert(sessionId && operation.id, 'the session and the operation are known');
  assert.equal(operation.state, 'succeeded');
  assert.equal((await nativeOutcome(f, agentId, operation.id, operation.state)).boundaries, 1);
}
