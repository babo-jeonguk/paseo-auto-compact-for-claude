import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, mkdir, writeFile, readFile, rm, readdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { randomUUID, createHash } from 'node:crypto';
import { inspect } from 'node:util';
import { notYetWritten, startFixture, waitFor } from './fixture.mjs';
import { realClock } from './real-clock.mjs';
import { runHarness } from './scope.mjs';
import { startModel } from './model.mjs';
import { paseoPackages } from './paseo-versions.mjs';
const here = dirname(fileURLToPath(import.meta.url)), plugin = resolve(here, '../..');
if (process.argv.includes('--help')) {
  console.log('node --no-maglev tests/simulation/lifecycle.mjs <reload|automatic|cleanup> [--paseo <version>]');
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
const cliPackage = require.resolve(`${cliAlias}/package.json`);
const binary = join(dirname(require.resolve(`@anthropic-ai/claude-code-${process.platform}-${process.arch}/package.json`)), process.platform === 'win32' ? 'claude.exe' : 'claude');
const scenario = process.argv[2];
assert(new Set(['reload', 'automatic', 'cleanup']).has(scenario),
  'Usage: node --no-maglev tests/simulation/lifecycle.mjs <reload|automatic|cleanup>');
const root = await mkdtemp(join(tmpdir(), 'paseo-lifecycle-'));
const reportDir = join(root, 'logs'); await mkdir(reportDir);
const marker = join(root, 'cleanup');
// The run's clock: every wait and stamp of this run reads it.
const clock = realClock;
// How long a check waits for one step of the daemon, Claude or the plugin
// when the step names no limit of its own: seconds on a loaded CI runner, so
// this only bounds a step that hangs.
const STEP_MS = 45_000;
let lifecycleFixture;
const scheduled = id => waitFor(async () => { const row = await lifecycleFixture.row(id); return row.status === 'scheduled' && row.dueAt ? row : null; }, 'scheduled', STEP_MS, lifecycleFixture.waits);
await runHarness(async scope => {
 const model = await scope.use('model', () => startModel({ clock }), started => started.close());
 lifecycleFixture = await startFixture({scope, root, plugin, cliPackage, appVersion:version, binary, model, reportDir, readyTimeoutMs:180_000,
   daemonEnv:scenario !== 'cleanup' ? {} : {NODE_OPTIONS:`--experimental-loader=${join(here,'lifecycle-loader.mjs')}`, LIFECYCLE_CLEANUP_MARKER:marker}});
 await lifecycleFixture.settings({idleMinutes:50});
 if (scenario === 'reload') {
 const id = await lifecycleFixture.agent(); await lifecycleFixture.turn(id, 'RELOAD_READY: reply without tools.');
 const beforeRow = await scheduled(id), old = await lifecycleFixture.ledger(id), session = (await lifecycleFixture.refresh(id)).persistence.sessionId;
 const before = model.count, operationId = randomUUID();
 assert.equal((await lifecycleFixture.client.reloadPlugin('auto-compact-for-claude')).status,'running');
 const afterReload = await lifecycleFixture.ledger(id);
 // The plugin sees the session must resume, so it refuses the request instead of accepting it.
 const blocked = await lifecycleFixture.rpc('now',{agentId:id, revision:beforeRow.revision, target:beforeRow.target, operationId});
 const blockedRow = await lifecycleFixture.row(id);
 assert.equal(blocked.status, 'blocked'); assert.equal(blocked.code, 'blocked'); assert.equal(blocked.operation, null);
 assert.equal(blockedRow.status, 'blocked'); assert.equal(blockedRow.blockedReason, 'resume_required');
 assert.equal(blocked.reason, 'resume_required');
 const timeline = await lifecycleFixture.timeline(id);
 // No receipt file is a valid outcome to report; any other failure of the read is not.
 let receipt = null; try { receipt = await lifecycleFixture.receipt(id, operationId); } catch (error) { if (error.code !== 'ENOENT') throw error; }
 const unchanged = await lifecycleFixture.ledger(id);
 console.log('reload refused', JSON.stringify({old,afterReload,unchanged,session,requestDelta:model.count-before,blocked,blockedRow,receipt,timeline}));
 assert.equal(model.count,before); assert.equal(receipt,null);
 assert.equal(timeline.filter(e=>e.item.type==='user_message' && e.item.clientMessageId===operationId).length,0);
 assert.equal(timeline.filter(e=>e.item.type==='compaction').length,0);
 assert.equal(unchanged.launchId,old.launchId); assert.equal(unchanged.generation,old.generation);
 assert.equal((await lifecycleFixture.refresh(id)).persistence.sessionId,session);
 const duplicate = await lifecycleFixture.rpc('now',{agentId:id, revision:beforeRow.revision, target:beforeRow.target, operationId});
 assert.equal(duplicate.status,'blocked'); assert.equal(model.count,before);
 await lifecycleFixture.turn(id,'AFTER_RELOAD: reply without tools.');
 const fresh = await scheduled(id), reopened = await lifecycleFixture.ledger(id);
 // The session keeps its observer folder; whether Paseo reopened it (a new generation) is the host's choice.
 assert.equal(reopened.launchId,old.launchId); console.log('reload generation', JSON.stringify({before:old.generation,after:reopened.generation}));
 assert.equal((await lifecycleFixture.refresh(id)).persistence.sessionId,session);
 assert.equal(model.count,before+1);
 const nextId = randomUUID(), preCompact = model.count;
 const next = await lifecycleFixture.rpc('now',{agentId:id, revision:fresh.revision, target:fresh.target, operationId:nextId});
 assert.equal(next.status,'running');
 const completed = await waitFor(async () => { const op = (await lifecycleFixture.rpc('operation',{operationId:nextId})).operation; return op?.state === 'succeeded' ? op : null; }, 'fresh compact succeeds', 60000, lifecycleFixture.waits);
 const nextTimeline = await lifecycleFixture.timeline(id), commands = nextTimeline.filter(e=>e.item.type==='user_message' && e.item.clientMessageId===nextId);
 const boundaries = nextTimeline.filter(e=>e.item.type==='compaction' && e.item.status==='completed');
 const nextReceipt = await lifecycleFixture.receipt(id,nextId);
 console.log('reload recovery',JSON.stringify({fresh,reopened,completed,commands,boundaries,receipt:nextReceipt,requestDelta:model.count-preCompact}));
 assert.equal(model.count,preCompact+1); assert.equal(commands.length,1); assert(commands[0].turnId);
 assert.equal(boundaries.length,1); assert.equal(boundaries[0].turnId,commands[0].turnId);
 assert.equal(nextReceipt.id,nextId); assert.equal(nextReceipt.status,'completed');
 assert.equal(nextReceipt.launchId,reopened.launchId); assert.equal(nextReceipt.generation,reopened.generation);
 assert.equal(nextReceipt.sessionId,session); assert.equal((await lifecycleFixture.refresh(id)).persistence.sessionId,session);
 const repeat = await lifecycleFixture.rpc('now',{agentId:id, revision:fresh.revision, target:fresh.target, operationId:nextId});
 assert.equal(repeat.operation.state,'succeeded'); assert.equal(model.count,preCompact+1);
 await lifecycleFixture.rpc('toggle',{agentId:id,enabled:false});
 }
 else if (scenario === 'automatic') {
 await lifecycleFixture.settings({idleMinutes:1});
 const id = await lifecycleFixture.agent(); await lifecycleFixture.turn(id,'AUTOMATIC_RELOAD_READY: reply without tools.');
 const reserved = await scheduled(id), old = await lifecycleFixture.ledger(id), session = (await lifecycleFixture.refresh(id)).persistence.sessionId;
 const before = model.count;
 assert(reserved.dueAt > clock.wallNow(), 'reservation must still be due in the future');
 assert(reserved.dueAt < clock.wallNow()+60_000);
 assert.equal((await lifecycleFixture.client.reloadPlugin('auto-compact-for-claude')).status,'running');
 const unchanged = await lifecycleFixture.ledger(id);
 assert.equal(unchanged.launchId,old.launchId); assert.equal(unchanged.generation,old.generation);
 // Reconnect the plugin's host via the public row RPC, as opening its UI does.
 await lifecycleFixture.row(id);
 const statePath = join(lifecycleFixture.home,'plugin-data/auto-compact-for-claude/state.json');
 const persisted = await waitFor(async () => {
   if (clock.wallNow() < reserved.dueAt) return null;
   const state = JSON.parse(await readFile(statePath,'utf8'));
   const job = state.jobs.find(entry=>entry.agentId===id);
   return job?.status === 'blocked' && job.blockedReason === 'resume_required' ? {job,state} : null;
 }, 'automatic due tick blocks stale observer', 100_000, lifecycleFixture.waits);
 const row = await lifecycleFixture.row(id), timeline = await lifecycleFixture.timeline(id);
 const receiptDir = join(lifecycleFixture.home,'plugin-data/auto-compact-for-claude/observers',createHash('sha256').update(id).digest('hex'),'receipts');
 const receipts = await readdir(receiptDir).catch(error=> { if (error.code === 'ENOENT') return []; throw error; });
 assert.equal(model.count,before); assert.equal(persisted.state.operations.filter(op=>op.agentId===id).length,0);
 assert.equal(timeline.filter(e=>e.item.type==='user_message' && e.item.text==='/compact').length,0);
 assert.equal(timeline.filter(e=>e.item.type==='compaction').length,0); assert.deepEqual(receipts,[]);
 assert.equal(row.status,'blocked'); assert.equal(row.blockedReason,'resume_required');
 console.log('automatic blocked', JSON.stringify({reserved,old,unchanged,job:persisted.job,row,requestDelta:model.count-before,receipts,timeline}));
 await lifecycleFixture.turn(id,'AUTOMATIC_AFTER_RELOAD: reply without tools.');
 const fresh = await scheduled(id), reopened = await lifecycleFixture.ledger(id);
 assert.equal(reopened.launchId,old.launchId); console.log('automatic generation', JSON.stringify({before:old.generation,after:reopened.generation}));
 assert.equal((await lifecycleFixture.refresh(id)).persistence.sessionId,session);
 assert.notEqual(fresh.revision,reserved.revision); assert.equal(model.count,before+1);
 console.log('automatic resumed',JSON.stringify({fresh,reopened,session,requestDelta:model.count-before}));
 await lifecycleFixture.rpc('toggle',{agentId:id,enabled:false});
 }
 else if (scenario === 'cleanup') {
 const cleanupId = await lifecycleFixture.agent(); await lifecycleFixture.turn(cleanupId,'CLEANUP_READY: reply without tools.');
 const reservation = await scheduled(cleanupId), oldCleanup = await lifecycleFixture.ledger(cleanupId), cleanupSession = (await lifecycleFixture.refresh(cleanupId)).persistence.sessionId;
 await writeFile(marker,'go');
 const closed = await waitFor(async () => { const l = await lifecycleFixture.ledger(cleanupId); return l.closed ? l : null; }, 'cleanup observer closed', 15000, { ...lifecycleFixture.waits, retry: notYetWritten });
 await rm(marker);
 const statePath = join(lifecycleFixture.home, 'plugin-data/auto-compact-for-claude/state.json');
 const invalidated = await waitFor(async () => { const state = JSON.parse(await readFile(statePath, 'utf8')); const job = state.jobs.find(job => job.agentId === cleanupId); return job?.status === 'skipped' ? job : null; }, 'closed lifecycle invalidates reservation', STEP_MS, lifecycleFixture.waits);
 const cleanupLog = await readFile(join(reportDir, 'daemon-1.log'), 'utf8');
 assert(cleanupLog.includes('Collected idle agent runtime'));
 const closedRow = await lifecycleFixture.row(cleanupId); const closedAgent = await lifecycleFixture.refresh(cleanupId);
 assert.equal(closedRow, null); assert.equal(closedAgent.status, 'closed'); assert.equal(invalidated.revision, reservation.revision); assert.equal(invalidated.skipCause, 'changed');
 console.log('cleanup closed', JSON.stringify({reservation,oldCleanup,closed,invalidated,closedRow,closedAgent}));
 const requests = model.count;
 await lifecycleFixture.turn(cleanupId,'AFTER_CLEANUP: reply without tools.');
 const fresh = await scheduled(cleanupId), reopened = await lifecycleFixture.ledger(cleanupId), reopenedAgent = await lifecycleFixture.refresh(cleanupId);
 console.log('cleanup resumed', JSON.stringify({fresh,reopened,reopenedAgent,requestDelta:model.count-requests}));
 // The resumed process writes a new generation into the same observer folder.
 assert.equal(reopened.launchId,oldCleanup.launchId); assert.notEqual(reopened.generation,oldCleanup.generation); assert.equal(reopenedAgent.persistence.sessionId,cleanupSession);
 assert.notEqual(fresh.revision,reservation.revision); assert.equal(model.count,requests+1);
 }
 console.log('PASS lifecycle');
}, {
 clock,
 // The root and its logs are kept, whatever the outcome.
 publish(outcome) {
  for (const failure of outcome.failures) console.error(`${failure.phase}${failure.name ? ` ${failure.name}` : ''}:`, inspect(failure.error, { depth: 6 }));
  if (outcome.interrupted) console.error(`interrupted by ${outcome.interrupted}`);
  console.log(`artifacts ${root}`);
 },
});
