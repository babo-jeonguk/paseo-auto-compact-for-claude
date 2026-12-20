// One lifecycle scenario of Paseo's deferred session reopening and idle-runtime
// cleanup against a real daemon and native Claude, run as one check.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { writeFile, readFile, rm, readdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID, createHash } from 'node:crypto';
import { runChecks } from './checks.mjs';
import { notYetWritten, startFixture, waitFor } from './fixture.mjs';
import { realClock } from './real-clock.mjs';
import { startModel } from './model.mjs';
import { paseoPackages } from './paseo-versions.mjs';
import { MINUTE_MS, SECOND_MS } from '../../shared/units.ts';
const here = dirname(fileURLToPath(import.meta.url)), plugin = resolve(here, '../..');
if (process.argv.includes('--help')) {
  console.log('node --no-maglev tests/simulation/lifecycle.mjs <reload|automatic|cleanup> [--paseo <version>] [--report-dir /results]');
  process.exit(0);
}
const require = createRequire(join(here, 'package.json'));
const option = (name, fallback) => {
  const at = process.argv.indexOf(name);
  return at < 0 ? fallback : process.argv[at + 1];
};
const version = option('--paseo', '0.16.2');
const cliAlias = paseoPackages.get(version);
assert(cliAlias, `Unsupported Paseo lifecycle version: ${version}`);
const scenario = process.argv[2];
assert(new Set(['reload', 'automatic', 'cleanup']).has(scenario),
  'Usage: node --no-maglev tests/simulation/lifecycle.mjs <reload|automatic|cleanup>');
const reportDir = resolve(option('--report-dir', join(plugin, 'test-results', `lifecycle-${version}`, scenario)));
// The run's clock: every wait and stamp of this run reads it.
const clock = realClock;
// How long a check waits for one step of the daemon, Claude or the plugin
// when the step names no limit of its own: seconds on a loaded CI runner, so
// this only bounds a step that hangs.
const STEP_MS = 45 * SECOND_MS;
// How long a native compaction may take from its request to its recorded
// outcome: Claude's compaction request, its summary turn and the plugin's
// settle, on a loaded CI runner.
const COMPACTION_MS = 2 * MINUTE_MS;
// How long a one-minute reservation may take to come due and be acted on by
// the periodic pass: its minute, the pass's period, and the action itself.
const AUTOMATIC_MS = 100 * SECOND_MS;
// How long the daemon start may take: the cleanup scenario starts the daemon
// through an experimental module loader (lifecycle-loader.mjs), which slows a
// fresh start on a loaded CI runner; every scenario takes the same limit.
const DAEMON_READY_MS = 3 * MINUTE_MS;
// The runner's own report fields, filled as the run learns them.
const extra = { version, scenario, requests: [] };
const scheduled = (fixture, id) => waitFor(async () => { const row = await fixture.row(id); return row.status === 'scheduled' && row.dueAt ? row : null; }, 'scheduled', STEP_MS, fixture.waits);
// Each check keeps what it saw at each step as its evidence.
const checks = {
  reload: {
    name: 'a plugin reload refuses a stale manual compact unsent, and the next reply compacts in the same session',
    async run({ fixture, model }, { evidence }) {
     const seen = {}; evidence(seen);
      const id = await fixture.agent(); await fixture.turn(id, 'RELOAD_READY: reply without tools.');
      const beforeRow = await scheduled(fixture, id), old = await fixture.ledger(id), session = (await fixture.refresh(id)).persistence.sessionId;
      const before = model.count, operationId = randomUUID();
      assert.equal((await fixture.client.reloadPlugin('auto-compact-for-claude')).status,'running');
      const afterReload = await fixture.ledger(id);
      // The plugin sees the session must resume, so it refuses the request instead of accepting it.
      const blocked = await fixture.rpc('now',{agentId:id, revision:beforeRow.revision, target:beforeRow.target, operationId});
      const blockedRow = await fixture.row(id);
      assert.equal(blocked.status, 'blocked'); assert.equal(blocked.code, 'blocked'); assert.equal(blocked.operation, null);
      assert.equal(blockedRow.status, 'blocked'); assert.equal(blockedRow.blockedReason, 'resume_required');
      assert.equal(blocked.reason, 'resume_required');
      const timeline = await fixture.timeline(id);
      // No receipt file is a valid outcome to report; any other failure of the read is not.
      let receipt = null; try { receipt = await fixture.receipt(id, operationId); } catch (error) { if (error.code !== 'ENOENT') throw error; }
      const unchanged = await fixture.ledger(id);
      seen['reload refused'] = {old,afterReload,unchanged,session,requestDelta:model.count-before,blocked,blockedRow,receipt,timeline};
      assert.equal(model.count,before); assert.equal(receipt,null);
      assert.equal(timeline.filter(e=>e.item.type==='user_message' && e.item.clientMessageId===operationId).length,0);
      assert.equal(timeline.filter(e=>e.item.type==='compaction').length,0);
      assert.equal(unchanged.launchId,old.launchId); assert.equal(unchanged.generation,old.generation);
      assert.equal((await fixture.refresh(id)).persistence.sessionId,session);
      const duplicate = await fixture.rpc('now',{agentId:id, revision:beforeRow.revision, target:beforeRow.target, operationId});
      assert.equal(duplicate.status,'blocked'); assert.equal(model.count,before);
      await fixture.turn(id,'AFTER_RELOAD: reply without tools.');
      const fresh = await scheduled(fixture, id), reopened = await fixture.ledger(id);
      // The session keeps its observer folder; whether Paseo reopened it (a new generation) is the host's choice.
      assert.equal(reopened.launchId,old.launchId); seen['reload generation'] = {before:old.generation,after:reopened.generation};
      assert.equal((await fixture.refresh(id)).persistence.sessionId,session);
      assert.equal(model.count,before+1);
      const nextId = randomUUID(), preCompact = model.count;
      const next = await fixture.rpc('now',{agentId:id, revision:fresh.revision, target:fresh.target, operationId:nextId});
      assert.equal(next.status,'running');
      const completed = await waitFor(async () => { const op = (await fixture.rpc('operation',{operationId:nextId})).operation; return op?.state === 'succeeded' ? op : null; }, 'fresh compact succeeds', COMPACTION_MS, fixture.waits);
      const nextTimeline = await fixture.timeline(id), commands = nextTimeline.filter(e=>e.item.type==='user_message' && e.item.clientMessageId===nextId);
      const boundaries = nextTimeline.filter(e=>e.item.type==='compaction' && e.item.status==='completed');
      const nextReceipt = await fixture.receipt(id,nextId);
      seen['reload recovery'] = {fresh,reopened,completed,commands,boundaries,receipt:nextReceipt,requestDelta:model.count-preCompact};
      assert.equal(model.count,preCompact+1); assert.equal(commands.length,1); assert(commands[0].turnId);
      assert.equal(boundaries.length,1); assert.equal(boundaries[0].turnId,commands[0].turnId);
      assert.equal(nextReceipt.id,nextId); assert.equal(nextReceipt.status,'completed');
      assert.equal(nextReceipt.launchId,reopened.launchId); assert.equal(nextReceipt.generation,reopened.generation);
      assert.equal(nextReceipt.sessionId,session); assert.equal((await fixture.refresh(id)).persistence.sessionId,session);
      const repeat = await fixture.rpc('now',{agentId:id, revision:fresh.revision, target:fresh.target, operationId:nextId});
      assert.equal(repeat.operation.state,'succeeded'); assert.equal(model.count,preCompact+1);
      await fixture.rpc('toggle',{agentId:id,enabled:false});
    },
  },
  automatic: {
    name: 'an automatic reservation due after a plugin reload blocks unsent, and the next reply schedules afresh',
    async run({ fixture, model }, { evidence }) {
     const seen = {}; evidence(seen);
     await fixture.settings({idleMinutes:1});
      const id = await fixture.agent(); await fixture.turn(id,'AUTOMATIC_RELOAD_READY: reply without tools.');
      const reserved = await scheduled(fixture, id), old = await fixture.ledger(id), session = (await fixture.refresh(id)).persistence.sessionId;
      const before = model.count;
      assert(reserved.dueAt > clock.wallNow(), 'reservation must still be due in the future');
      assert(reserved.dueAt < clock.wallNow() + MINUTE_MS);
      assert.equal((await fixture.client.reloadPlugin('auto-compact-for-claude')).status,'running');
      const unchanged = await fixture.ledger(id);
      assert.equal(unchanged.launchId,old.launchId); assert.equal(unchanged.generation,old.generation);
      // Reconnect the plugin's host via the public row RPC, as opening its UI does.
      await fixture.row(id);
      const statePath = join(fixture.home,'plugin-data/auto-compact-for-claude/state.json');
      const persisted = await waitFor(async () => {
        if (clock.wallNow() < reserved.dueAt) return null;
        const state = JSON.parse(await readFile(statePath,'utf8'));
        const job = state.jobs.find(entry=>entry.agentId===id);
        return job?.status === 'blocked' && job.blockedReason === 'resume_required' ? {job,state} : null;
      }, 'automatic due tick blocks stale observer', AUTOMATIC_MS, fixture.waits);
      const row = await fixture.row(id), timeline = await fixture.timeline(id);
      const receiptDir = join(fixture.home,'plugin-data/auto-compact-for-claude/observers',createHash('sha256').update(id).digest('hex'),'receipts');
      const receipts = await readdir(receiptDir).catch(error=> { if (error.code === 'ENOENT') return []; throw error; });
      assert.equal(model.count,before); assert.equal(persisted.state.operations.filter(op=>op.agentId===id).length,0);
      assert.equal(timeline.filter(e=>e.item.type==='user_message' && e.item.text==='/compact').length,0);
      assert.equal(timeline.filter(e=>e.item.type==='compaction').length,0); assert.deepEqual(receipts,[]);
      assert.equal(row.status,'blocked'); assert.equal(row.blockedReason,'resume_required');
      seen['automatic blocked'] = {reserved,old,unchanged,job:persisted.job,row,requestDelta:model.count-before,receipts,timeline};
      await fixture.turn(id,'AUTOMATIC_AFTER_RELOAD: reply without tools.');
      const fresh = await scheduled(fixture, id), reopened = await fixture.ledger(id);
      assert.equal(reopened.launchId,old.launchId); seen['automatic generation'] = {before:old.generation,after:reopened.generation};
      assert.equal((await fixture.refresh(id)).persistence.sessionId,session);
      assert.notEqual(fresh.revision,reserved.revision); assert.equal(model.count,before+1);
      seen['automatic resumed'] = {fresh,reopened,session,requestDelta:model.count-before};
      await fixture.rpc('toggle',{agentId:id,enabled:false});
    },
  },
  cleanup: {
    name: 'idle-runtime cleanup closes the observer and invalidates its reservation, and the next turn resumes the session',
    async run({ fixture, model, marker }, { evidence }) {
     const seen = {}; evidence(seen);
      const cleanupId = await fixture.agent(); await fixture.turn(cleanupId,'CLEANUP_READY: reply without tools.');
      const reservation = await scheduled(fixture, cleanupId), oldCleanup = await fixture.ledger(cleanupId), cleanupSession = (await fixture.refresh(cleanupId)).persistence.sessionId;
      await writeFile(marker,'go');
      const closed = await waitFor(async () => { const l = await fixture.ledger(cleanupId); return l.closed ? l : null; }, 'cleanup observer closed', STEP_MS, { ...fixture.waits, retry: notYetWritten });
      await rm(marker);
      const statePath = join(fixture.home, 'plugin-data/auto-compact-for-claude/state.json');
      const invalidated = await waitFor(async () => { const state = JSON.parse(await readFile(statePath, 'utf8')); const job = state.jobs.find(job => job.agentId === cleanupId); return job?.status === 'skipped' ? job : null; }, 'closed lifecycle invalidates reservation', STEP_MS, fixture.waits);
      const cleanupLog = await readFile(join(reportDir, 'daemon-1.log'), 'utf8');
      assert(cleanupLog.includes('Collected idle agent runtime'));
      const closedRow = await fixture.row(cleanupId); const closedAgent = await fixture.refresh(cleanupId);
      assert.equal(closedRow, null); assert.equal(closedAgent.status, 'closed'); assert.equal(invalidated.revision, reservation.revision); assert.equal(invalidated.skipCause, 'changed');
      seen['cleanup closed'] = {reservation,oldCleanup,closed,invalidated,closedRow,closedAgent};
      const requests = model.count;
      await fixture.turn(cleanupId,'AFTER_CLEANUP: reply without tools.');
      const fresh = await scheduled(fixture, cleanupId), reopened = await fixture.ledger(cleanupId), reopenedAgent = await fixture.refresh(cleanupId);
      seen['cleanup resumed'] = {fresh,reopened,reopenedAgent,requestDelta:model.count-requests};
      // The resumed process writes a new generation into the same observer folder.
      assert.equal(reopened.launchId,oldCleanup.launchId); assert.notEqual(reopened.generation,oldCleanup.generation); assert.equal(reopenedAgent.persistence.sessionId,cleanupSession);
      assert.notEqual(fresh.revision,reservation.revision); assert.equal(model.count,requests+1);
    },
  },
};
await runChecks({
  name: `lifecycle ${scenario}`, reportDir, clock, extra, rootPrefix: 'paseo-lifecycle-',
  async setup(scope, { temp, packaged }) {
    // The tools are found here, inside the loop, so one that is missing is
    // this run's setup failure in its report.
    const cliPackage = require.resolve(`${cliAlias}/package.json`);
    const binary = join(dirname(require.resolve(`@anthropic-ai/claude-code-${process.platform}-${process.arch}/package.json`)), process.platform === 'win32' ? 'claude.exe' : 'claude');
    const marker = join(temp, 'cleanup');
    const model = await startModel({ owner: scope.run, clock, ports: scope.run });
    extra.requests = model.requests;
    const fixture = await startFixture({ scope, root: temp, packaged, cliPackage, appVersion: version, binary, model, reportDir, readyTimeoutMs: DAEMON_READY_MS,
      daemonEnv: scenario !== 'cleanup' ? {} : { NODE_OPTIONS: `--experimental-loader=${join(here, 'lifecycle-loader.mjs')}`, LIFECYCLE_CLEANUP_MARKER: marker } });
    await fixture.settings({ idleMinutes: 50 });
    return { fixture, model, marker };
  },
  checks: [checks[scenario]],
});
