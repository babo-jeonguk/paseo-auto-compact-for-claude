// End-to-end check of the published install path. Runs on Linux and Windows with the same code.
// Real: an isolated Paseo daemon, `paseo plugin install/update` from GitHub, native Claude Code, the
// installed plugin's timers, RPCs, state and observer receipts. Simulated: model responses only
// (tests/simulation/model.mjs); other Claude traffic goes to a refusing proxy. See README.md.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { access, mkdir, mkdtemp, readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { tmpdir, release } from 'node:os';
import { fileURLToPath } from 'node:url';
import { startFixture, waitFor } from '../simulation/fixture.mjs';
import { startModel } from '../simulation/model.mjs';
import { scenarios } from '../simulation/scenarios.mjs';
import { runCommand } from '../simulation/process-tree.mjs';
import { realClock } from '../simulation/real-clock.mjs';
import { runHarness } from '../simulation/scope.mjs';
import { MINUTE_MS, SECOND_MS } from '../../shared/units.ts';
import { cliPackagePath, checkPluginReports, installedPlugin, parseOptions, PLUGIN, publishReport, refusingProxy, remoteRevision,
  revisionOf, runChecks, SOURCE as DEFAULT_SOURCE, stderrOf, removeRoot } from './common.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const simulation = resolve(here, '../simulation');
const arg = parseOptions('run.mjs', [['--paseo', '0.16.2'], ['--from', 'v1.2.2'], ['--to', 'main'],
  ['--source', DEFAULT_SOURCE], ['--expect-platform', process.platform],
  ['--claude', process.env.SIMULATION_CLAUDE_BINARY ?? ''], ['--tools', simulation],
  ['--report-dir', join(resolve(here, '../..'), 'test-results', 'e2e')], ['--min', '0']]);
const [FROM, TO, SOURCE, PASEO] = [arg('--from'), arg('--to'), arg('--source'), arg('--paseo')];
// These wait for real one-minute deadlines; --min 1 leaves them to the native matrix.
const LONG = ['real automatic timer', 'overdue reservation'];
const selected = arg('--min') === '1' ? scenarios.filter(s => !LONG.some(name => s.name.includes(name))) : scenarios;

const reportDir = join(resolve(arg('--report-dir')), `${process.platform}-paseo-${PASEO}`);
await mkdir(reportDir, { recursive: true });
const root = await mkdtemp(join(tmpdir(), 'Auto Compact e2e 한글 '));
// The run's clock: every wait, stamp and duration of this run reads it.
const clock = realClock;
// How long a check waits for one step of the daemon, the app or the plugin
// when the step names no limit of its own: seconds on a loaded runner, so this
// only bounds a step that hangs.
const STEP_MS = 45 * SECOND_MS;
// How long a plugin update may take to run the new revision: Paseo fetches
// it from GitHub, installs its dependencies and restarts the plugin.
const UPDATE_MS = 2 * MINUTE_MS;
const report = { startedAt: new Date(clock.wallNow()).toISOString(), result: 'running', platform: process.platform, arch: process.arch,
  osRelease: release(), node: process.version, from: FROM, to: TO, source: SOURCE, revisions: {}, checks: [],
  model: 'synthetic-loopback; no paid model requests', root };
const checks = [];
const check = (name, run) => checks.push({ name, run });
let fixture, model, context;

// ---- helpers --------------------------------------------------------------------------------------
const statePath = () => join(fixture.home, 'plugin-data', PLUGIN, 'state.json');
const readState = async () => JSON.parse(await readFile(statePath(), 'utf8'));
const plugin = () => installedPlugin(fixture);
async function moveTo(ref, key) {
  const before = revisionOf(await plugin());
  const output = await fixture.paseo('plugin', 'update', PLUGIN, '--ref', ref, '--yes');
  const info = await waitFor(async () => {
    const current = await plugin();
    return current.status === 'running' && revisionOf(current) !== before ? current : null;
  }, `plugin running at ${ref}`, UPDATE_MS, fixture.waits);
  report.revisions[key] = revisionOf(info);
  const expected = await remoteRevision(SOURCE, ref);
  if (expected) assert.equal(report.revisions[key], expected, `installed revision for ${ref}`);
  return output;
}

// ---- 1. install the release a user has ------------------------------------------------------------
const legacy = {};
check(`install ${FROM} from GitHub with paseo plugin install`, async () => {
  const info = await plugin();
  assert.equal(info.status, 'running', JSON.stringify(info));
  report.revisions.from = revisionOf(info);
  const expected = await remoteRevision(SOURCE, FROM);
  if (expected) assert.equal(report.revisions.from, expected, `installed revision for ${FROM}`);
  assert.deepEqual((await fixture.rpc('list')).rows, []);
  assert.equal((await fixture.settings()).enabled, true);
});

// ---- 2. data the older release writes ------------------------------------------------------------
check(`${FROM} records settings, a reservation, a conversation OFF and a completed Compact now`, async () => {
  // Settings a user changed, which the update must keep. Excluding a provider no scenario uses
  // leaves the Claude conversations below unaffected.
  legacy.defaults = await fixture.settings();
  legacy.settings = await fixture.settings({ disabledProviders: ['codex'] });
  for (const key of ['reserved', 'off', 'compacted']) {
    legacy[key] = await fixture.agent();
    await fixture.turn(legacy[key], `LEGACY_${key.toUpperCase()}: reply without tools.`);
  }
  legacy.row = await waitFor(async () => { const row = await fixture.row(legacy.reserved);
    return row.status === 'scheduled' && row.dueAt ? row : null; }, `${FROM} reservation`, STEP_MS, fixture.waits);
  assert((await fixture.rpc('toggle', { agentId: legacy.off, enabled: false })).changed);
  const ready = await waitFor(async () => { const row = await fixture.row(legacy.compacted);
    return row.status === 'scheduled' ? row : null; }, `${FROM} compactable row`, STEP_MS, fixture.waits);
  const requests = model.count;
  const result = await fixture.rpc('now', { agentId: legacy.compacted, revision: ready.revision });
  // v1.0.2 answers Compact now when it finishes; v1.1.0 and later accept a durable operation first.
  if (result.status !== 'completed') {
    assert.equal(result.code, 'accepted', JSON.stringify(result));
    await waitFor(async () => (await fixture.row(legacy.compacted)).latestOperation?.state === 'succeeded', `${FROM} Compact now`, STEP_MS, fixture.waits);
  }
  assert.equal(model.count, requests + 1);
  const state = await readState();
  assert.equal(state.version, 1);
  assert(state.disabled.includes(legacy.off));
  // A release with durable operations already records them; the update keeps them instead of migrating.
  legacy.durable = Array.isArray(state.operations);
  legacy.operations = state.operations?.length ?? 0;
  legacy.requests = model.count;
});

// ---- 3. update to the version under test -----------------------------------------------------------
check(`update to ${TO} keeps state v1, settings, policy, reservation and compaction history`, async () => {
  await moveTo(TO, 'to');
  const state = await waitFor(async () => { const s = await readState(); return Array.isArray(s.operations) ? s : null; }, 'operation history', STEP_MS, fixture.waits);
  assert.equal(state.version, 1, 'additive fields keep the version the release reads');
  assert.deepEqual(await fixture.settings(), legacy.settings, 'settings survive');
  assert.equal((await fixture.row(legacy.off)).enabled, false, 'conversation OFF survives');
  // Paseo reopens a plugin session that a reloaded plugin no longer owns just before its next prompt.
  // Until an ordinary message has done so, the plugin compacts nothing there (docs/runtime.md), so the
  // reservation of a conversation opened before the update is held.
  const held = await waitFor(async () => { const row = await fixture.row(legacy.reserved);
    return row.status === 'blocked' ? row : null; }, 'reservation held until the session resumes', STEP_MS, fixture.waits);
  assert.equal(held.blockedReason, 'resume_required', held.detail);
  const compacted = await fixture.row(legacy.compacted);
  assert.equal(compacted.status, 'completed');
  assert.equal(compacted.latestOperation?.state, 'succeeded');
  if (legacy.durable) {
    // The operation the earlier release recorded is kept as it was.
    assert.equal(compacted.latestOperation?.kind, 'manual');
    assert.equal(compacted.latestOperation?.result?.code, 'completed');
    assert.equal(state.operations.length, legacy.operations);
  } else {
    assert.equal(compacted.latestOperation?.result?.code, 'legacy_outcome');
    assert.equal(compacted.latestOperation?.kind, 'legacy');
    assert.equal(state.operations.length, 1);
  }
  const again = await fixture.rpc('now', { agentId: legacy.compacted, revision: compacted.revision,
    target: compacted.target, operationId: randomUUID() });
  assert.equal(again.code, 'existing', `the earlier attempt guards the same activity: ${again.detail}`);
  assert.equal(model.count, legacy.requests, 'update and migration send nothing');
  // An ordinary message reopens the session; its activity earns a new reservation.
  await fixture.turn(legacy.reserved, 'RESUME: reply without tools.');
  const resumed = await waitFor(async () => { const row = await fixture.row(legacy.reserved);
    return row.status === 'scheduled' && row.dueAt > legacy.row.dueAt ? row : null; }, 'reservation after the session resumed', STEP_MS, fixture.waits);
  assert.notEqual(resumed.revision, legacy.row.revision);
  legacy.requests = model.count;
  // An activity this release compacts, for the rollback to check.
  legacy.fresh = await fixture.agent();
  await fixture.turn(legacy.fresh, 'FRESH: reply without tools.');
  const fresh = await waitFor(async () => { const row = await fixture.row(legacy.fresh);
    return row.status === 'scheduled' ? row : null; }, `${TO} compactable row`, STEP_MS, fixture.waits);
  const beforeCompact = model.count;
  const accepted = await fixture.rpc('now', { agentId: legacy.fresh, revision: fresh.revision,
    target: fresh.target, operationId: randomUUID() });
  assert.equal(accepted.code, 'accepted', accepted.detail);
  await waitFor(async () => (await fixture.row(legacy.fresh)).latestOperation?.state === 'succeeded', `${TO} Compact now`, STEP_MS, fixture.waits);
  assert.equal(model.count, beforeCompact + 1, 'Compact now sends one request');
  legacy.requests = model.count;
  // Leave later scenarios a quiet host: their one-minute timers would otherwise also reach these.
  for (const id of Object.values(legacy).filter(v => typeof v === 'string'))
    await fixture.rpc('toggle', { agentId: id, enabled: false });
  await fixture.settings(legacy.defaults);
});

// ---- 4. main features on the updated install --------------------------------------------------------
// What a scenario registers with its scope is released when it ends, however it ends.
for (const scenario of selected)
  check(scenario.name, scope => scope.within(own => { context.scope = own; return scenario.run(context); }));

// ---- 5. rollback and roll forward ----------------------------------------------------------------
check(`rollback to ${FROM} keeps working on this state and sees what was compacted`, async () => {
  // Scenario reservations could legitimately fall due during the rollback; keep the host quiet.
  await fixture.settings({ enabled: false });
  const requests = model.count;
  await moveTo(FROM, 'rollback');
  assert(Array.isArray((await fixture.rpc('list')).rows), `${FROM} reads the state`);
  // The daemon restart scenario left these conversations unopened; open them like a user would.
  const row = async id => { await fixture.client.refreshAgent(id); return waitFor(() => fixture.row(id), `${FROM} row ${id}`, STEP_MS, fixture.waits); };
  assert.equal((await row(legacy.off)).enabled, false, 'conversation OFF survives rollback');
  // A finished job status is what keeps the release's timer from compacting an activity again.
  for (const id of [legacy.compacted, legacy.fresh])
    assert.equal((await row(id)).status, 'completed', `${FROM} sees the earlier compaction of ${id}`);
  assert.equal(model.count, requests, `${FROM} sends nothing`);
});
check(`updating to ${TO} again restores operation without replay`, async () => {
  const requests = model.count;
  await moveTo(TO, 'forward');
  assert(Array.isArray((await fixture.rpc('list')).rows), 'list after roll forward');
  assert((await readState()).disabled.includes(legacy.off), 'conversation OFF survives rollback');
  // The daemon restart scenario left this conversation unopened; open it like a user would.
  await fixture.client.refreshAgent(legacy.off);
  assert.equal((await waitFor(() => fixture.row(legacy.off), 'reopened OFF conversation', STEP_MS, fixture.waits)).enabled, false);
  // A release without operations dropped their history on rollback; it comes back from the jobs as
  // legacy history. A release with operations kept it. Either way the finished job keeps the timer
  // from compacting that activity again. (A manual guard needs the native activity identity, which
  // this unopened conversation does not report.)
  const fresh = await fixture.row(legacy.fresh);
  assert.equal(fresh.latestOperation?.kind, legacy.durable ? 'manual' : 'legacy');
  assert.equal(fresh.latestOperation?.state, 'succeeded');
  assert.equal(fresh.status, 'completed');
  assert.equal(model.count, requests);
  await fixture.settings({ enabled: true });
});

// ---- 6. plugin log ------------------------------------------------------------------------------
check('the plugin log holds exactly the reports the scenarios declared', async () => {
  checkPluginReports(stderrOf(await fixture.pluginLog()), context.expectedReports, report);
});

// ---- run ----------------------------------------------------------------------------------------
await runHarness(async scope => {
  assert(Number(process.versions.node.split('.')[0]) >= 24, 'Use Node 24 or later');
  assert.equal(process.platform, arg('--expect-platform'), 'Native OS mismatch: run this using that OS\'s Node executable');
  const tools = createRequire(join(resolve(arg('--tools')), 'package.json'));
  const cliPackage = cliPackagePath(tools, PASEO);
  report.paseo = JSON.parse(await readFile(cliPackage, 'utf8')).version;
  assert.equal(report.paseo, PASEO);
  let binary = arg('--claude');
  if (!binary) binary = join(dirname(tools.resolve(`@anthropic-ai/claude-code-${process.platform}-${process.arch}/package.json`)),
    process.platform === 'win32' ? 'claude.exe' : 'claude');
  await access(binary);
  const version = (name, command) => runCommand(scope.run, name, command, ['--version'], { timeout: 30_000, signal: scope.signal });
  report.claude = (await version('claude --version', binary)).stdout.trim();
  report.git = (await version('git --version', 'git')).stdout.trim();
  console.log(`E2E ${process.platform}/${process.arch}; Node ${process.version}; Paseo ${report.paseo}; Claude ${report.claude}; ${FROM} -> ${TO}`);

  report.blocked = [];
  const proxy = await scope.use('refusing proxy', () => refusingProxy(report.blocked), started => started.close());
  model = await startModel({ owner: scope.run, clock });
  // A busy host can take minutes to start a daemon worker; the sibling plugins' E2E allows the same.
  fixture = await startFixture({ scope, root, plugin: null, cliPackage, appVersion: report.paseo, binary, model, reportDir,
    readyTimeoutMs: 240_000, providerEnv: proxy.env,
    install: async f => { await f.paseo('plugin', 'install', SOURCE, '--ref', FROM, '--json'); } });
  context = { fixture, model, expectedReports: [] };
  await runChecks(checks, report, scope);
}, {
  clock,
  // The temporary root goes only after a run with no failure; a failed run keeps it for inspection.
  retention: async () => { await removeRoot(root); delete report.root; },
  publish(outcome) {
    publishReport(report, checks, outcome, { clock, reportDir, model, refused: `${report.blocked?.length ?? 0} refused connections` });
  },
});
