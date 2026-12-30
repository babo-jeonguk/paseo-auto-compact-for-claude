// The compactions an upgrade run follows from the release that made them
// through every later install: what the first release did with a Compact now
// (`capture`), and that each later one still says so and repeated nothing
// (`retained`).
import assert from 'node:assert/strict';
import { commandTrace, completedBoundaries } from '../simulation/native-compaction-evidence.mjs';
import { waitFor } from '../simulation/scope.mjs';

// Released pairs measured to end an accepted Compact now unsent. Each entry is
// one commit on one Paseo version, both measured: any other pair must compact.
// v1.3.2 sends on the connection of the request that asked, which Paseo 0.23.0
// closes once the request is answered.
const UNSENT = [
  { limitation: 'v1.3.2 on Paseo 0.23.0 lets an accepted Compact now expire unsent',
    revision: '778b088b7974d36e4a8fe01249eec71a21fcd09f', paseo: '0.23.0' },
];

// The accepted operation ended in a way its release is not known for.
export class UnexpectedOutcome extends Error {
  name = 'UnexpectedOutcome';

  constructor({ id, state, result }) {
    super(`Compact now ${id} ended ${state} (${result?.code ?? 'no result'}, ${result?.reason ?? 'no reason'})`);
    Object.assign(this, { operationId: id, state, code: result?.code, reason: result?.reason });
  }
}

const isCommand = ({ item }) => item.type === 'user_message' && item.text === '/compact';
const PENDING = ['requested', 'dispatching', 'observing'];
const ROW_STATUS = { completed: 'completed', 'expired-unsent': 'expired' };
// A stored record as the operation RPC shows it. The fields are written out
// here, as the releases' own contract, so a changed one fails the run.
const shown = ({ id, requestId, agentId, revision, target, kind, state, createdAt, updatedAt, result }) =>
  ({ id: requestId ?? id, agentId, revision, target, kind, state, createdAt, updatedAt, result });

// How `operation` ended, given the release it ran on ({ revision, status,
// paseo }: the installed commit, what its check against the source found, and
// the Paseo version).
function outcomeOf(operation, release) {
  const { state, result } = operation;
  if (state === 'succeeded' && result?.code === 'completed') return { outcome: 'completed', limitation: null };
  const known = release.status === 'verified' &&
    UNSENT.find(({ revision, paseo }) => revision === release.revision && paseo === release.paseo);
  if (known && state === 'expired' && result?.code === 'expired_before_dispatch' && result.reason === 'expired')
    return { outcome: 'expired-unsent', limitation: known.limitation };
  throw new UnexpectedOutcome(operation);
}

// `requests()` counts the model's requests so far, and `readState()` reads the
// plugin's state file.
export function compactionHistory({ fixture, requests, readState, waitMs }) {
  const native = async (agentId) => {
    const { persistence } = await fixture.refresh(agentId);
    const rows = await fixture.timeline(agentId);
    // By its text: Claude's history need not keep the message ID after a restart.
    const commands = rows.filter(isCommand).length;
    return { sessionId: persistence.sessionId, boundaries: completedBoundaries(rows).length, commands, rows };
  };
  const recordsOf = (state, agentId) => (state.operations ?? []).filter(entry => entry.agentId === agentId);
  return {
    // What the conversation had before Compact now is asked for from its
    // scheduled `row`. Its last prompt shows later that the timeline was read.
    async baseline(agentId, row) {
      const { sessionId, boundaries, commands, rows } = await native(agentId);
      const prompt = rows.findLast(({ item }) => item.type === 'user_message' && item.text)?.item.text;
      assert(sessionId && row.revision && prompt, 'the session, the row and an ordinary turn are known');
      // An older release's row names no target; one that does names Paseo's session.
      if (row.target?.sessionId !== undefined) assert.equal(row.target.sessionId, sessionId, 'the row\'s session');
      return { agentId, sessionId, boundaries, commands, prompt, requests: requests(),
        work: { revision: row.revision, target: { sessionId, ...row.target } } };
    },
    // What `release` did with the Compact now that got `answer`. It is watched
    // on disk: a request to the plugin could lend the operation a connection
    // to send on.
    async capture(before, answer, release) {
      const { agentId, sessionId, work } = before;
      let record = null, ending = { outcome: 'completed', limitation: null };
      // v1.0.2 answers once it has compacted, and keeps no operation.
      if (answer.status !== 'completed' || answer.code !== undefined) {
        assert.equal(answer.code, 'accepted', JSON.stringify(answer));
        assert(answer.operationId, 'the accepted operation is named');
        record = await waitFor(async () => (await readState()).operations?.find(entry =>
          shown(entry).id === answer.operationId && !PENDING.includes(entry.state)), `the end of Compact now ${answer.operationId}`, waitMs, fixture.waits);
        assert.deepEqual([record.agentId, record.kind], [agentId, 'manual'], 'the operation is this request\'s');
        // An operation keeps its whole target; only an older row leaves some of it unsaid.
        assert.equal(record.revision, work.revision, 'the revision');
        assert.deepEqual(record.target, { ...record.target, ...work.target }, 'the target');
        ending = outcomeOf(record, release);
      }
      // What a later release without operations, or after one, goes by.
      const job = (await readState()).jobs.find(entry => entry.agentId === agentId) ?? null;
      if (!record) {
        assert(job, 'the job is stored');
        assert.equal(job.revision, work.revision, 'the revision');
        // The job of a release without operations can leave these out.
        for (const key of ['sessionId', 'activityKey'])
          if (job[key] !== undefined && work.target[key] !== undefined) assert.equal(job[key], work.target[key], key);
      }
      const sent = ending.outcome === 'completed' ? 1 : 0;
      const after = await native(agentId);
      assert(after.rows.some(({ item }) => item.type === 'user_message' && item.text === before.prompt), 'the timeline still has the turn before the request');
      assert.deepEqual({ sessionId: after.sessionId, requests: requests(), boundaries: after.boundaries, commands: after.commands },
        { sessionId, requests: before.requests + sent, boundaries: before.boundaries + sent, commands: before.commands + sent }, ending.outcome);
      // Without an operation, the newest command is the one just counted. Every
      // release sends it under an ID, and finds its boundary by that message's turn.
      const commandId = record?.id ?? after.rows.findLast(isCommand).item.clientMessageId;
      assert(commandId, 'the command has an ID');
      const { commands, onTurn } = commandTrace(after.rows, commandId);
      assert.deepEqual([commands.length, onTurn.map(row => row.item.trigger)], [sent, sent ? ['manual'] : []], 'the command and its boundary');
      if (record) assert.equal(record.evidence?.dispatchStartedAt !== undefined, sent === 1, 'the dispatch marker');
      return { agentId, sessionId, boundaries: after.boundaries, commands: after.commands, ...ending,
        // The operation's own ID, which its command and receipt carry, can differ from the one shown.
        operation: record && shown(record), ownId: record?.id ?? null, dispatchStartedAt: record?.evidence?.dispatchStartedAt,
        job: job && { revision: job.revision, sessionId: job.sessionId, activityKey: job.activityKey } };
    },
    // Checks the running release against `witness`. `as` is what that release
    // holds of it: the `operation` itself; only the finished `job`, under a
    // release without operations; or a `legacy` operation rebuilt from that job.
    async retained(witness, as) {
      const { agentId, sessionId, outcome, operation, job } = witness;
      const now = await native(agentId);
      assert.equal(now.sessionId, sessionId);
      // A restarted daemon need not show all of the earlier history, so only more of it counts.
      assert(now.boundaries <= witness.boundaries && now.commands <= witness.commands, 'the session has no other compaction');
      const row = await fixture.row(agentId);
      assert.equal(row.status, ROW_STATUS[outcome], row.detail);
      if (as === 'job') return row;
      const records = recordsOf(await readState(), agentId);
      assert.equal(records.length, 1, 'one operation, neither lost nor repeated');
      const kept = shown(records[0]);
      if (as === 'operation') {
        assert.deepEqual(kept, operation);
        assert.equal(records[0].id, witness.ownId, 'the operation\'s own ID');
        assert.equal(records[0].evidence?.dispatchStartedAt, witness.dispatchStartedAt, 'the dispatch marker');
      } else {
        assert.equal(outcome, 'completed', 'only a finished compaction is rebuilt');
        assert.deepEqual([kept.kind, kept.state, kept.result?.code], ['legacy', 'succeeded', 'legacy_outcome']);
        assert.match(kept.id, /^legacy-/);
        assert(job, 'the job it is rebuilt from is known');
        // Exactly the job's work: what it left out is null, and never made up.
        assert.deepEqual([kept.revision, kept.target],
          [job.revision, { sessionId: job.sessionId ?? null, activityKey: job.activityKey ?? null }], 'the job\'s work');
        assert([null, sessionId].includes(kept.target.sessionId), 'the session');
      }
      assert.deepEqual((await fixture.rpc('operation', { operationId: kept.id })).operation, kept);
      assert.deepEqual(row.latestOperation, kept);
      return row;
    },
  };
}
