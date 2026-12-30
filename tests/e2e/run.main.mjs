// End-to-end check of the published install path. Runs on Linux and Windows with the same code.
// Real: an isolated Paseo daemon, `paseo plugin install/update` from GitHub, native Claude Code, the
// installed plugin's timers, RPCs, state and observer receipts. Simulated: model responses only
// (tests/simulation/model.mjs); other Claude traffic goes to a refusing proxy. See README.md.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { diagnoseConversations, useConversations } from '../simulation/check-conversations.mjs';
import { runChecks } from '../simulation/checks.mjs';
import { assertSingleNativeCompaction } from '../simulation/native-compaction-evidence.mjs';
import { resolveClaude, resolveCli, toolVersion } from '../simulation/execution.mjs';
import { startFixture, waitFor } from '../simulation/fixture.mjs';
import { startModel } from '../simulation/model.mjs';
import { requiredPaseoChecks } from '../simulation/paseo-versions.mjs';
import { scenarios } from '../simulation/scenarios.mjs';
import { pluginSources } from '../simulation/plugin-sources.mjs';
import { realClock } from '../simulation/real-clock.mjs';
import { MINUTE_MS, SECOND_MS } from '../../shared/units.ts';
import { checkPluginReports, installedPlugin, parseOptions, PLUGIN, refusingProxy,
  revisionOf, SOURCE as DEFAULT_SOURCE, stderrOf } from './common.mjs';
import { compactionHistory } from './compaction-history.mjs';
import { checkInstalledRevision } from './revision.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const simulation = resolve(here, '../simulation');
const arg = parseOptions('run.mjs', [['--paseo', '0.16.2'], ['--from', 'v1.3.1'], ['--to', 'main'],
  ['--source', DEFAULT_SOURCE], ['--expect-platform', process.platform],
  ['--claude', process.env.SIMULATION_CLAUDE_BINARY ?? ''], ['--tools', simulation],
  ['--report-dir', join(resolve(here, '../..'), 'test-results', 'e2e')], ['--min', '0']]);
const [FROM, TO, SOURCE, PASEO] = [arg('--from'), arg('--to'), arg('--source'), arg('--paseo')];
// These wait for real one-minute deadlines; --min 1 leaves them to the native matrix.
const LONG = ['real automatic timer', 'overdue reservation'];
const selected = arg('--min') === '1' ? scenarios.filter(s => !LONG.some(name => s.name.includes(name))) : scenarios;

const reportDir = join(resolve(arg('--report-dir')), `${process.platform}-paseo-${PASEO}`);
// The run's clock: every wait, stamp and duration of this run reads it.
const clock = realClock;
// How long a check waits for one step of the daemon, the app or the plugin
// when the step names no limit of its own: seconds on a loaded runner, so this
// only bounds a step that hangs.
const STEP_MS = 45 * SECOND_MS;
// How long a plugin update may take to run the new revision: Paseo fetches
// it from GitHub, installs its dependencies and restarts the plugin.
const UPDATE_MS = 2 * MINUTE_MS;
// A busy host can take minutes to start a daemon worker; the sibling plugins' E2E allows the same.
const DAEMON_READY_MS = 4 * MINUTE_MS;
// The runner's own report fields, filled as the run learns them.
const extra = { from: FROM, to: TO, source: SOURCE, revisions: {}, revisionChecks: {}, paseo: null, claude: null, git: null, blocked: [],
  // Each compaction the run follows, as the release that made it left it.
  compactions: {},
  model: 'synthetic-loopback; no paid model requests', requests: [] };

// ---- helpers --------------------------------------------------------------------------------------
// Records the revision the plugin runs after `action`, which must be the commit SOURCE gives for `ref`.
async function recordRevision({ fixture }, scope, ref, action, phase, info) {
  extra.revisions[phase] = revisionOf(info);
  await checkInstalledRevision({ run: scope.run, fixture, source: SOURCE, ref, action, actual: extra.revisions[phase],
    phase, checks: extra.revisionChecks });
}
const statePath = fixture => join(fixture.home, 'plugin-data', PLUGIN, 'state.json');
const readState = async fixture => JSON.parse(await readFile(statePath(fixture), 'utf8'));
const historyOf = ({ fixture, model }) => compactionHistory({ fixture, requests: () => model.count,
  readState: () => readState(fixture), waitMs: STEP_MS });
// The release the run installed in `phase`, as its revision check found it.
const releaseOf = phase => ({ revision: extra.revisions[phase], status: extra.revisionChecks[phase]?.status, paseo: extra.paseo });
// Moves the installed plugin to `ref` and records the revision it then runs.
async function moveTo({ fixture }, scope, ref, key) {
  const before = revisionOf(await installedPlugin(fixture));
  const output = await fixture.paseo('plugin', 'update', PLUGIN, '--ref', ref, '--yes');
  const info = await waitFor(async () => {
    const current = await installedPlugin(fixture);
    return current.status === 'running' && revisionOf(current) !== before ? current : null;
  }, `plugin running at ${ref}`, UPDATE_MS, fixture.waits);
  await recordRevision({ fixture }, scope, ref, 'update', key, info);
  return output;
}

// ---- 1. install the release a user has ------------------------------------------------------------
const checks = [];
// What the older release wrote, which the later checks find again: its
// conversations by what they are for, and the witness of each compaction.
const legacy = { agents: {}, compactions: {} };
checks.push({ name: `install ${FROM} from ${SOURCE} with paseo plugin install`, async run({ fixture }, { scope }) {
  const info = await installedPlugin(fixture);
  assert.equal(info.status, 'running', JSON.stringify(info));
  await recordRevision({ fixture }, scope, FROM, 'install', 'from', info);
  assert.deepEqual((await fixture.rpc('list')).rows, []);
  assert.equal((await fixture.settings()).enabled, true);
} });

// ---- 2. data the older release writes ------------------------------------------------------------
checks.push({ name: `${FROM} records settings, a reservation, a conversation OFF and the end of a Compact now`, async run({ fixture, model }) {
  // Settings a user changed, which the update must keep. Excluding a provider no scenario uses
  // leaves the Claude conversations below unaffected.
  legacy.defaults = await fixture.settings();
  legacy.settings = await fixture.settings({ disabledProviders: ['codex'] });
  for (const key of ['reserved', 'off', 'compacted']) {
    legacy.agents[key] = await fixture.agent();
    await fixture.turn(legacy.agents[key], `LEGACY_${key.toUpperCase()}: reply without tools.`);
  }
  legacy.row = await waitFor(async () => { const row = await fixture.row(legacy.agents.reserved);
    return row.status === 'scheduled' && row.dueAt ? row : null; }, `${FROM} reservation`, STEP_MS, fixture.waits);
  assert((await fixture.rpc('toggle', { agentId: legacy.agents.off, enabled: false })).changed);
  const ready = await waitFor(async () => { const row = await fixture.row(legacy.agents.compacted);
    return row.status === 'scheduled' ? row : null; }, `${FROM} compactable row`, STEP_MS, fixture.waits);
  const history = historyOf({ fixture, model });
  const before = await history.baseline(legacy.agents.compacted, ready);
  const result = await fixture.rpc('now', { agentId: legacy.agents.compacted, revision: ready.revision });
  legacy.compactions.old = extra.compactions.old = await history.capture(before, result, releaseOf('from'));
  const state = await readState(fixture);
  assert.equal(state.version, 1);
  assert(state.disabled.includes(legacy.agents.off));
  // A release with durable operations already records them; the update keeps them instead of migrating.
  legacy.durable = Array.isArray(state.operations);
  assert.equal(legacy.compactions.old.operation !== null, legacy.durable, 'a release with operations accepted this one as one');
  if (legacy.durable) assert.equal(state.operations.length, 1);
  legacy.requests = model.count;
} });

// ---- 3. update to the version under test -----------------------------------------------------------
checks.push({ name: `update to ${TO} keeps state v1, settings, policy, reservation and compaction history`, async run(context, { scope }) {
  const { fixture, model } = context;
  useConversations(legacy.agents.off, legacy.agents.reserved, legacy.agents.compacted);
  await moveTo(context, scope, TO, 'to');
  const state = await waitFor(async () => { const s = await readState(fixture); return Array.isArray(s.operations) ? s : null; }, 'operation history', STEP_MS, fixture.waits);
  assert.equal(state.version, 1, 'additive fields keep the version the release reads');
  assert.deepEqual(await fixture.settings(), legacy.settings, 'settings survive');
  assert.equal((await fixture.row(legacy.agents.off)).enabled, false, 'conversation OFF survives');
  // Paseo reopens a plugin session that a reloaded plugin no longer owns just before its next prompt.
  // Until an ordinary message has done so, the plugin compacts nothing there (docs/runtime.md), so the
  // reservation of a conversation opened before the update is held.
  const held = await waitFor(async () => { const row = await fixture.row(legacy.agents.reserved);
    return row.status === 'blocked' ? row : null; }, 'reservation held until the session resumes', STEP_MS, fixture.waits);
  assert.equal(held.blockedReason, 'resume_required', held.detail);
  // The operation the earlier release recorded is kept as it was, whatever its
  // end; one it kept only as a finished job becomes a legacy operation.
  const history = historyOf(context);
  const compacted = await history.retained(legacy.compactions.old, legacy.durable ? 'operation' : 'legacy');
  assert.equal(state.operations.length, 1);
  // Only an attempt that may have sent guards its activity: after one that
  // expired unsent, a new request is a new compaction.
  if (legacy.compactions.old.outcome === 'completed') {
    const again = await fixture.rpc('now', { agentId: legacy.agents.compacted, revision: compacted.revision,
      target: compacted.target, operationId: randomUUID() });
    assert.equal(again.code, 'existing', `the earlier attempt guards the same activity: ${again.detail}`);
  }
  assert.equal(model.count, legacy.requests, 'update and migration send nothing');
  // An ordinary message reopens the session; its activity earns a new reservation.
  await fixture.turn(legacy.agents.reserved, 'RESUME: reply without tools.');
  const resumed = await waitFor(async () => { const row = await fixture.row(legacy.agents.reserved);
    return row.status === 'scheduled' && row.dueAt > legacy.row.dueAt ? row : null; }, 'reservation after the session resumed', STEP_MS, fixture.waits);
  assert.notEqual(resumed.revision, legacy.row.revision);
  legacy.requests = model.count;
  // An activity this release compacts, for the rollback to check.
  legacy.agents.fresh = await fixture.agent();
  await fixture.turn(legacy.agents.fresh, 'FRESH: reply without tools.');
  const fresh = await waitFor(async () => { const row = await fixture.row(legacy.agents.fresh);
    return row.status === 'scheduled' ? row : null; }, `${TO} compactable row`, STEP_MS, fixture.waits);
  const before = await history.baseline(legacy.agents.fresh, fresh);
  const operationId = randomUUID();
  const accepted = await fixture.rpc('now', { agentId: legacy.agents.fresh, revision: fresh.revision,
    target: fresh.target, operationId });
  const witness = await history.capture(before, accepted, releaseOf('to'));
  assert.equal(witness.operation?.id, operationId, 'the operation is known by the ID its request named');
  // Its command and receipt carry the operation's own ID.
  await assertSingleNativeCompaction(fixture, legacy.agents.fresh, { ...witness.operation, id: witness.ownId },
    { sessionId: before.sessionId, requestsBefore: before.requests, requestsNow: model.count });
  legacy.compactions.fresh = extra.compactions.fresh = witness;
  legacy.requests = model.count;
  // Leave later scenarios a quiet host: their one-minute timers would otherwise also reach these.
  for (const id of Object.values(legacy.agents))
    await fixture.rpc('toggle', { agentId: id, enabled: false });
  await fixture.settings(legacy.defaults);
} });

// ---- 4. main features on the updated install --------------------------------------------------------
// Each scenario runs as the simulation runs it, in its own scope, with its capability.
checks.push(...selected);

// ---- 5. rollback and roll forward ----------------------------------------------------------------
checks.push({ name: `rollback to ${FROM} keeps working on this state and sees what was compacted`, async run(context, { scope }) {
  const { fixture, model } = context;
  useConversations(legacy.agents.off, legacy.agents.compacted, legacy.agents.fresh);
  // Scenario reservations could legitimately fall due during the rollback; keep the host quiet.
  await fixture.settings({ enabled: false });
  const requests = model.count;
  await moveTo(context, scope, FROM, 'rollback');
  assert(Array.isArray((await fixture.rpc('list')).rows), `${FROM} reads the state`);
  // The daemon restart scenario left these conversations unopened; open them like a user would.
  const row = async id => { await fixture.client.refreshAgent(id); return waitFor(() => fixture.row(id), `${FROM} row ${id}`, STEP_MS, fixture.waits); };
  assert.equal((await row(legacy.agents.off)).enabled, false, 'conversation OFF survives rollback');
  // A finished job status is what keeps the release's timer from compacting an activity again.
  // One that expired unsent stays expired, never shown as a compaction.
  for (const witness of Object.values(legacy.compactions)) {
    await row(witness.agentId);
    await historyOf(context).retained(witness, legacy.durable ? 'operation' : 'job');
  }
  assert.equal(model.count, requests, `${FROM} sends nothing`);
} });
checks.push({ name: `updating to ${TO} again restores operation without replay`, async run(context, { scope }) {
  const { fixture, model } = context;
  useConversations(legacy.agents.off, legacy.agents.compacted, legacy.agents.fresh);
  const requests = model.count;
  await moveTo(context, scope, TO, 'forward');
  assert(Array.isArray((await fixture.rpc('list')).rows), 'list after roll forward');
  assert((await readState(fixture)).disabled.includes(legacy.agents.off), 'conversation OFF survives rollback');
  // The daemon restart scenario left this conversation unopened; open it like a user would.
  await fixture.client.refreshAgent(legacy.agents.off);
  assert.equal((await waitFor(() => fixture.row(legacy.agents.off), 'reopened OFF conversation', STEP_MS, fixture.waits)).enabled, false);
  // A release without operations dropped their history on rollback; it comes back from the jobs as
  // legacy history. A release with operations kept it. Either way the finished job keeps the timer
  // from compacting that activity again. (A manual guard needs the native activity identity, which
  // this unopened conversation does not report.)
  for (const witness of Object.values(legacy.compactions))
    await historyOf(context).retained(witness, legacy.durable ? 'operation' : 'legacy');
  assert.equal(model.count, requests);
  await fixture.settings({ enabled: true });
} });

// ---- 6. plugin log ------------------------------------------------------------------------------
checks.push({ name: 'the plugin log holds exactly the reports the scenarios declared', async run({ fixture, expectedReports }) {
  checkPluginReports(stderrOf(await fixture.pluginLog()), expectedReports, extra);
} });

// ---- run ----------------------------------------------------------------------------------------
await runChecks({
  name: 'e2e', reportDir, clock, extra, inventory: pluginSources({ source: SOURCE, ref: FROM }), rootPrefix: 'Auto Compact e2e 한글 ',
  required: requiredPaseoChecks(PASEO),
  async setup(scope, { temp, install }) {
    assert(Number(process.versions.node.split('.')[0]) >= 24, 'Use Node 24 or later');
    assert.equal(process.platform, arg('--expect-platform'), 'Native OS mismatch: run this using that OS\'s Node executable');
    const tools = createRequire(join(resolve(arg('--tools')), 'package.json'));
    const cli = await resolveCli(tools, PASEO, 'alias-only');
    extra.paseo = cli.version;
    const claude = await resolveClaude(scope, tools, arg('--claude'));
    extra.claude = claude.version;
    extra.git = await toolVersion(scope, 'git --version', 'git');
    console.log(`E2E ${process.platform}/${process.arch}; Node ${process.version}; Paseo ${extra.paseo}; Claude ${extra.claude}; ${FROM} -> ${TO}`);
    const proxy = await refusingProxy(scope, extra.blocked);
    const model = await startModel({ owner: scope.run, clock, ports: scope.run });
    extra.requests = model.requests;
    const fixture = await startFixture({ scope, root: temp, install, cliPackage: cli.cliPackage, appVersion: cli.version, binary: claude.binary, model, reportDir,
      readyTimeoutMs: DAEMON_READY_MS, providerEnv: proxy.env });
    return { fixture, model, expectedReports: [] };
  },
  checks,
  diagnose: diagnoseConversations,
});
