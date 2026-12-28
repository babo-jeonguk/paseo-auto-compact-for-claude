// Real Paseo + native Claude + rendered web UI; only model replies are synthetic.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { access, glob, mkdir, readFile, writeFile, readdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runChecks } from './checks.mjs';
import { notYetWritten, startFixture, waitFor } from './fixture.mjs';
import { startModel } from './model.mjs';
import { withUiSession } from './ui.mjs';
import { connectionProxy } from './proxy.mjs';
import { acquireNativeSlot, claudeIn, resolveCli, toolVersion } from './execution.mjs';
import { readOptions } from './options.mjs';
import { realClock } from './real-clock.mjs';
import { bounded } from './scope.mjs';
import { MINUTE_MS, SECOND_MS } from '../../shared/units.ts';
import { OBSERVATION_MS } from '../../server/runtime/deadline.ts';
import { SESSION_POLL_MS, STATUS_FRESH_MS } from '../../client/common/cadence.ts';
import { CONTROL_IDS, PILL_TITLE } from '../../client/conversation/controls.ts';

const here = dirname(fileURLToPath(import.meta.url)), plugin = resolve(here, '../..');
if (process.argv.includes('--help')) {
  console.log('node --no-maglev tests/simulation/restart-reconnect.mjs [--paseo <version>] [--suite all|restart|browser|recovery|graceful-recovery|completed|interrupted|forced-interrupted|hooks] [--tools /npm/prefix] [--browser /path/to/chromium] [--report-dir /results] [--minimal-builtins]');
  process.exit(0);
}
const option = readOptions(process.argv.slice(2),
  { values: ['--paseo', '--suite', '--tools', '--browser', '--report-dir'], flags: ['--minimal-builtins'] });
const version = option('--paseo', '0.16.2');
const minimalBuiltins = option('--minimal-builtins', false);
const suite = option('--suite', 'all');
assert(['all', 'restart', 'browser', 'recovery', 'graceful-recovery', 'completed', 'interrupted', 'forced-interrupted', 'hooks'].includes(suite),
  'Use --suite all|restart|browser|recovery|graceful-recovery|completed|interrupted|forced-interrupted|hooks');
const run = part => suite === 'all' || suite === part || suite === 'restart' && ['completed', 'interrupted', 'recovery', 'hooks'].includes(part) ||
  suite === 'graceful-recovery' && part === 'recovery' || suite === 'forced-interrupted' && part === 'interrupted';
const tools = createRequire(join(resolve(option('--tools', here)), 'package.json'));
const nativeTools = createRequire(join(here, 'package.json'));
const executablePath = option('--browser');
if (run('browser')) assert(executablePath, 'Specify --browser /path/to/chromium for rendered reconnect tests');
const reportDir = resolve(option('--report-dir', join(plugin, 'test-results', `restart-reconnect-${version}`)));
// The run's clock: every wait, stamp and duration of this run reads it.
const clock = realClock;
// How long a check waits for one step of the daemon, Claude or the plugin
// when the step names no limit of its own: seconds on a loaded CI runner, so
// this only bounds a step that hangs.
const STEP_MS = 45 * SECOND_MS;
// How long the page may take to answer one script it is asked to run.
const EVALUATE_MS = 15 * SECOND_MS;
// How long a native compaction may take from its request to its recorded
// outcome: Claude's compaction request, its summary turn and the plugin's
// settle, on a loaded CI runner.
const COMPACTION_MS = 2 * MINUTE_MS;
// A busy host can take minutes to start a daemon worker; the sibling plugins' E2E allows the same.
const DAEMON_READY_MS = 4 * MINUTE_MS;
// How long a restarted daemon may take to reopen the conversation in a new
// Claude process and complete one ordinary reply there.
const RESTART_REPLY_MS = 90 * SECOND_MS;
// An operation interrupted by the restart settles at the latest when its
// observation window ends; the margin covers the plugin's next tick and write.
const INTERRUPTED_MS = OBSERVATION_MS + 20 * SECOND_MS;
// The countdown goes once the screen's last status read is no longer fresh,
// and the screen notices at its next poll.
const STALE_COUNTDOWN_MS = STATUS_FRESH_MS + SESSION_POLL_MS;
// How long the page may take for one action or one element it waits for.
const UI_MS = MINUTE_MS;
// The runner's own report fields, filled as the run learns them.
const extra = { version: null, suite, claude: null, chromium: null,
  bundledPlugins: minimalBuiltins ? 'omitted by test-only loader; default bundled-plugin coexistence not tested' : 'stock defaults',
  model: 'synthetic loopback only', requests: [] };
let fixture;
const scheduled = id => waitFor(async () => {
  const row = await fixture.row(id);
  return row?.status === 'scheduled' && row.dueAt ? row : null;
}, 'ordinary reply creates reservation', STEP_MS, fixture.waits);
const operation = async id => (await fixture.rpc('operation', { operationId: id })).operation;
const compactCommands = rows => rows.filter(e => e.item.type === 'user_message' && e.item.text === '/compact');
async function storedAgent(id) {
  const agents = join(fixture.home, 'agents');
  for (const dir of await readdir(agents, { withFileTypes: true })) {
    if (!dir.isDirectory()) continue;
    try { return JSON.parse(await readFile(join(agents, dir.name, `${id}.json`), 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  return null;
}
async function deliveredRequests(id) {
  const directory = join(fixture.home, 'agent-requests'), rows = [];
  for (const file of await readdir(directory)) {
    if (!file.endsWith('.json')) continue;
    const row = JSON.parse(await readFile(join(directory, file), 'utf8'));
    if (row.agentId === id) rows.push({ file, ...row });
  }
  return rows;
}
// What Claude has saved of a session so far. The observer's ledger may not name
// the file yet during the first turn, so it is found by the session's ID.
async function savedConversation(sessionId) {
  assert(sessionId, 'the session is known');
  const saved = [];
  for await (const path of glob(`projects/*/${sessionId}.jsonl`, { cwd: fixture.claude }))
    saved.push(await readFile(join(fixture.claude, path), 'utf8'));
  return saved.join('');
}
const checks = [];
if (run('hooks')) checks.push({ name: 'the beta host supplies addHook directly to an installed plugin', async run({ temp }) {
    const probe = join(temp, 'hook-probe'), eventsPath = join(probe, 'events.jsonl');
    await mkdir(probe);
    await writeFile(join(probe, 'paseo-plugin.json'), JSON.stringify({ id: 'compact-hook-probe',
      name: 'Auto Compact hook verification', requirements: { paseo: '>=0.15.0-beta.1' } }));
    await writeFile(join(probe, 'index.server.ts'), `
      import { appendFile } from 'node:fs/promises';
      export default function contribute(server) {
        const save = event => appendFile(${JSON.stringify(eventsPath)}, JSON.stringify(event) + '\\n');
        const stops = [server.addHook('agent.open.before', async ({ request }) => {
          await save({ name: 'agent.open.before', id: request.agentId, purpose: request.purpose });
          return { ...request, env: { ...request.env, AUTO_COMPACT_NEW_HOOK_PROBE: 'present' } };
        })];
        for (const name of ['agent.create.after', 'agent.turn.before', 'agent.turn.after', 'agent.close.after'])
          stops.push(server.addHook(name, async ({ agent }) => { await save({ name, id: agent.id }); }));
        return () => stops.forEach(stop => stop());
      }
    `);
    assert.equal((await fixture.client.installDirectoryPlugin(probe)).status, 'running');
    const id = await fixture.agent(); await fixture.turn(id, 'NEW_HOOK_API: reply without tools.');
    await scheduled(id);
    const events = await waitFor(async () => {
      const rows = (await readFile(eventsPath, 'utf8')).trim().split('\n').map(line => JSON.parse(line)).filter(e => e.id === id);
      return ['agent.create.after', 'agent.open.before', 'agent.turn.before', 'agent.turn.after'].every(name => rows.some(e => e.name === name)) ? rows : null;
    }, 'new hook names receive real lifecycle events', STEP_MS, fixture.waits);
    await fixture.rpc('toggle', { agentId: id, enabled: false });
    // Removing the probe avoids changing the tested plugin's hook ownership on
    // later restarts. Its successful turn also proves env merging preserved the Mod.
    await fixture.client.removePlugin('compact-hook-probe');
    return { events, ordinaryReplyAndReservationObserved: true };
} });

if (run('completed')) checks.push({ name: 'completed compaction survives restart; repeating the same request sends nothing', async run({ model }) {
    const id = await fixture.agent(); await fixture.turn(id, 'COMPLETE_BASELINE: reply without tools.');
    const row = await scheduled(id), operationId = randomUUID();
    const input = { agentId: id, revision: row.revision, target: row.target, operationId };
    await fixture.rpc('now', input);
    await waitFor(async () => (await operation(operationId))?.state === 'succeeded', 'baseline compaction succeeds', COMPACTION_MS, fixture.waits);
    const receipt = await fixture.receipt(id, operationId), requests = model.count;
    const liveCommands = compactCommands(await fixture.timeline(id));
    assert.equal(liveCommands.length, 1); assert.equal(liveCommands[0].item.clientMessageId, operationId);
    await fixture.restart({ graceful: true });
    const same = await fixture.rpc('now', input);
    assert.equal(same.operation.state, 'succeeded');
    assert.equal(model.count, requests);
    const commands = compactCommands(await fixture.timeline(id));
    // Claude's persisted history need not retain Paseo's clientMessageId.
    assert.equal(commands.length, 1);
    assert.equal(receipt.status, 'completed');
    return { operation: same.operation, liveCommands, commands, receipt, extraModelRequests: model.count - requests };
} });

for (const abrupt of run('interrupted') ? suite === 'forced-interrupted' ? [true] : [false, true] : []) checks.push({
  name: `${abrupt ? 'forced termination' : 'graceful restart'} during compaction: a new ordinary reply is not compact success and compact is not resent`,
  async run({ model }, { evidence }) {
      const id = await fixture.agent(); await fixture.turn(id, 'INTERRUPT_BASELINE: reply without tools.');
      const row = await scheduled(id), oldLedger = await fixture.ledger(id), operationId = randomUUID();
      const input = { agentId: id, revision: row.revision, target: row.target, operationId };
      const gate = model.holdNext();
      const accepted = await fixture.rpc('now', input); assert.equal(accepted.status, 'running');
      await waitFor(() => gate.requestId, 'native compaction reaches held model request', STEP_MS, fixture.waits);
      await waitFor(async () => {
        const state = JSON.parse(await readFile(join(fixture.home, 'plugin-data/auto-compact-for-claude/state.json'), 'utf8'));
        return state.operations.find(op => op.id === operationId)?.evidence?.dispatchStartedAt;
      }, 'dispatch recorded durably', STEP_MS, fixture.waits);
      const beforeRestartRequests = model.count;
      const beforeRestartAgent = await fixture.refresh(id);
      const diagnostics = { beforeRestartAgent, operationId, beforeRestartRequests,
        storedBefore: await storedAgent(id), deliveredBefore: await deliveredRequests(id) };
      evidence(diagnostics);
      assert.equal(compactCommands(await fixture.timeline(id)).length, 1);
      await fixture.restart({ abrupt, graceful: !abrupt, onStopped: async () => { diagnostics.storedAfterStop = await storedAgent(id); } });
      assert.equal(model.requests.find(request => request.id === gate.requestId)?.cancelled, true,
        'the original model response must actually have been interrupted');
      gate.release();
      // Recovery eligibility is persisted, and graceful native shutdown can
      // clear it while closing a running turn. Inspect the saved candidate;
      // an explicit new message exercises safety when no recovery is due.
      const recoveryExpected = diagnostics.storedAfterStop?.resumeOnStartup === true || diagnostics.storedAfterStop?.lastStatus === 'running';
      const recoveryText = recoveryExpected
        ? 'RESTART_RECOVERY: reply without tools.' : 'USER_AFTER_RESTART: reply without tools.';
      if (!recoveryExpected) await fixture.send(id, recoveryText);
      const resumed = await waitFor(async () => {
        const rows = await fixture.timeline(id), ledger = await fixture.ledger(id);
        const prompt = rows.findLast(e => e.item.type === 'user_message' && e.item.text === recoveryText);
        const answer = prompt && rows.find(e => e.item.type === 'assistant_message' && e.turnId === prompt.turnId);
        // The restarted Claude process writes a new generation into the
        // conversation's one observer folder (docs/runtime.md, Session setup).
        return answer && ledger.launchId === oldLedger.launchId && ledger.generation !== oldLedger.generation &&
          ledger.ordinaryEndedAt && !ledger.activeTurns.length ? { prompt, answer, ledger } : null;
      }, 'new launch completes the new ordinary reply', RESTART_REPLY_MS, { ...fixture.waits, retry: notYetWritten });
      assert.equal(resumed.ledger.sessionId, oldLedger.sessionId);
      assert.notEqual((await operation(operationId)).state, 'succeeded', 'ordinary recovery reply must not prove compact success');
      const repeated = await fixture.rpc('now', input);
      assert.equal(repeated.operation.id, operationId); assert.notEqual(repeated.operation.state, 'succeeded');
      const settled = await waitFor(async () => {
        const op = await operation(operationId);
        assert.notEqual(op?.state, 'succeeded', 'interrupted compaction must never become a success');
        return op && !['requested', 'dispatching', 'observing'].includes(op.state) ? op : null;
      }, 'interrupted operation reaches an honest final result', INTERRUPTED_MS, fixture.waits);
      const commands = compactCommands(await fixture.timeline(id));
      // An interrupted /compact is not necessarily retained in Claude history.
      // Check the durable request ledger as well as model work, rather than
      // assuming a missing history item proves it was never sent.
      assert(commands.length <= 1);
      const deliveredAfter = await deliveredRequests(id);
      const beforeFiles = new Set(diagnostics.deliveredBefore.map(row => row.file));
      // Startup recovery dispatches internally, without a public message-inbox
      // record. An explicit user message contributes exactly one new record.
      assert.equal(deliveredAfter.filter(row => !beforeFiles.has(row.file)).length, recoveryExpected ? 0 : 1,
        'the public inbox must contain no extra compact delivery');
      assert(diagnostics.deliveredBefore.every(before => deliveredAfter.some(after =>
        after.file === before.file && after.fingerprint === before.fingerprint)));
      assert.equal(model.count - beforeRestartRequests, 1, 'only the new ordinary reply may reach the model');
      const retry = await fixture.rpc('now', input);
      assert.equal(retry.operation.state, settled.state);
      assert.equal((await deliveredRequests(id)).length, deliveredAfter.length);
      assert.equal(model.count - beforeRestartRequests, 1);
      await fixture.rpc('toggle', { agentId: id, enabled: false });
      return { ...diagnostics, settled, deliveredAfter, recoveryExpected, recoveryText, originalLaunch: oldLedger.launchId, generations: { before: oldLedger.generation, after: resumed.ledger.generation }, resumed, commands,
        recoveryModelRequests: model.count - beforeRestartRequests };
  } });

if (run('recovery')) checks.push({ name: `ordinary running work is automatically resumed after ${suite === 'graceful-recovery' ? 'graceful shutdown' : 'forced daemon termination'}`,
  async run({ model }, { evidence }) {
    const id = await fixture.agent(), gate = model.holdNext();
    await fixture.send(id, 'ORDINARY_INTERRUPTED: reply without tools.');
    await waitFor(() => gate.requestId, 'ordinary model request is in flight', STEP_MS, fixture.waits);
    const before = await fixture.refresh(id); assert.equal(before.status, 'running');
    const old = await fixture.ledger(id), requests = model.count;
    // The first request does not prove that Claude has saved the new conversation.
    // Killed before it has, it leaves nothing for the restarted daemon to resume.
    await waitFor(async () => (await savedConversation(before.persistence.sessionId)).includes('ORDINARY_INTERRUPTED'),
      'Claude saves the conversation', STEP_MS, fixture.waits);
    const diagnostics = { before, storedBefore: await storedAgent(id) };
    evidence(diagnostics);
    await fixture.restart({ abrupt: suite !== 'graceful-recovery', graceful: suite === 'graceful-recovery',
      onStopped: async () => { diagnostics.storedAfterStop = await storedAgent(id); } }); gate.release();
    const row = await scheduled(id), rows = await fixture.timeline(id), ledger = await fixture.ledger(id);
    assert(rows.some(e => e.item.type === 'user_message' && e.item.text === 'RESTART_RECOVERY: reply without tools.'));
    // The same observer folder, written by the restarted Claude process.
    assert.equal(ledger.launchId, old.launchId); assert.notEqual(ledger.generation, old.generation);
    assert.equal(ledger.sessionId, old.sessionId);
    assert.equal(model.count, requests + 1); assert.equal(compactCommands(rows).length, 0);
    await fixture.rpc('toggle', { agentId: id, enabled: false });
    return { row, launch: ledger.launchId, generations: { before: old.generation, after: ledger.generation }, automaticRecoveryRequests: model.count - requests };
  } });

// Starts the browser the browser checks use, and the proxy it connects
// through, on the run's root scope.
async function startBrowser(root, chromium) {
  // Registered before the browser, so the browser that connects through it closes first.
  const proxy = await root.use('connection proxy', () => connectionProxy(root.run, () => fixture.target), started => started.close());
  // The run owns the signals, so the browser's own handlers stay off.
  const browser = await root.use('browser', () => chromium.launch({ headless: true, executablePath: resolve(executablePath), args: ['--no-sandbox'],
    handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false }), launched => launched.close());
  extra.chromium = browser.version();
  return { proxy, browser };
}
// The browser checks share one page on one conversation, which the first opens.
async function openPage(context) {
  const { proxy, browser } = context.started;
  context.screen = await browser.newPage();
  return withUiSession(context.screen, async (page) => {
    page.setDefaultTimeout(UI_MS);
    const id = await fixture.agent('claude', { ownWorkspace: true });
    await fixture.turn(id, 'BROWSER_BASELINE: reply without tools.');
    const baseline = await scheduled(id);
    await page.goto(proxy.url, { waitUntil: 'domcontentloaded' });
    // The conversation this check holds, by its own workspace's sidebar row:
    // every fixture conversation has the same title.
    await page.getByTestId(fixture.workspaceRow(id)).click();
    await page.screenshot({ path: join(reportDir, 'initial-conversation.png') });
    await page.getByRole('button', { name: PILL_TITLE, exact: true }).click();
    const panel = page.getByTestId(`compact-conversation-${id}`);
    await panel.waitFor();
    await bounded('mark the document', () => page.evaluate(() => { window.__reconnectTestIdentity = 'same-document'; }), { ...fixture.waits, ms: EVALUATE_MS });
    return { proxy, page, panel, id, baseline };
  }, context.ui);
}
if (run('browser')) checks.push({ name: 'disconnect removes stale countdown; reconnect shows changed schedule without reloading the page',
  async run(context) {
    context.browser = await openPage(context);
    const { proxy, page, panel, id, baseline } = context.browser;
    return withUiSession(page, async () => {
    // Status is the header text; the panel's whole text also carries the
    // summary and diagnostics, which are not the status under test here.
    const header = panel.getByTestId(CONTROL_IDS.header);
    assert.match(await header.innerText(), /Compact in \d+[ms]/);
    proxy.offline();
    await fixture.rpc('skip', { agentId: id, revision: baseline.revision });
    await waitFor(async () => !/Compact in \d+[ms]/.test(await header.innerText()), 'stale countdown is removed', STALE_COUNTDOWN_MS, fixture.waits);
    assert.equal(await panel.getByTestId(CONTROL_IDS.compactNow).isDisabled(), true);
    const offline = await panel.innerText(); await page.screenshot({ path: join(reportDir, 'offline.png') });
    proxy.online();
    await panel.getByTestId(CONTROL_IDS.undoSkip).waitFor({ timeout: UI_MS });
    assert.doesNotMatch(await header.innerText(), /Compact in \d+[ms]/);
    assert.equal((await fixture.row(id)).status, 'skipped');
    assert.equal(await bounded('read the document mark', () => page.evaluate(() => window.__reconnectTestIdentity), { ...fixture.waits, ms: EVALUATE_MS }), 'same-document');
    await page.screenshot({ path: join(reportDir, 'schedule-reconnected.png') });
    const reconnected = await panel.innerText();
    await panel.getByTestId(CONTROL_IDS.undoSkip).click();
    await scheduled(id);
    return { offline, reconnected, disconnects: proxy.disconnects, sameDocument: true };
    }, context.ui);
  } }, { name: 'compaction completing while disconnected replaces the old progress display after reconnect',
  async run({ model, ui, browser: { proxy, page, panel, id } }) {
    return withUiSession(page, async () => {
    await panel.getByTestId(CONTROL_IDS.header).filter({ hasText: /^Compact in \d+[ms]$/ }).waitFor();
    const gate = model.holdNext();
    await panel.getByTestId(CONTROL_IDS.compactNow).click();
    await panel.getByTestId(CONTROL_IDS.confirmCompact).click();
    await waitFor(() => gate.requestId, 'UI compaction reaches native Claude', STEP_MS, fixture.waits);
    await panel.getByTestId(CONTROL_IDS.header).filter({ hasText: /^Compacting…$/ }).waitFor();
    const running = (await fixture.row(id)).activeOperation;
    assert(running?.id); proxy.offline(); gate.release();
    await waitFor(async () => (await operation(running.id))?.state === 'succeeded', 'disconnected compact completes', COMPACTION_MS, fixture.waits);
    proxy.online();
    await panel.getByText(/^Last compaction: Conversation compacted$/).waitFor({ timeout: STEP_MS });
    await waitFor(async () => !/Compacting…|Compaction requested/.test(await panel.getByTestId(CONTROL_IDS.header).innerText()),
      'header no longer shows compaction progress', STEP_MS, fixture.waits);
    assert.equal(await bounded('read the document mark', () => page.evaluate(() => window.__reconnectTestIdentity), { ...fixture.waits, ms: EVALUATE_MS }), 'same-document');
    const commands = compactCommands(await fixture.timeline(id)); assert.equal(commands.length, 1);
    assert.equal(commands[0].item.clientMessageId, running.id);
    await page.screenshot({ path: join(reportDir, 'completed-reconnected.png') });
    return { operation: await operation(running.id), commands, body: await panel.innerText(), sameDocument: true };
    }, ui);
  } });

await runChecks({
  name: 'restart-reconnect', reportDir, clock, extra, rootPrefix: 'paseo-restart-reconnect-',
  async setup(scope, { temp, install }) {
    // The tools are found here, inside the loop, so one that is missing is
    // this run's setup failure in its report. A tools folder made for one
    // version holds the plain package; the pinned tools hold an alias.
    // The browser and Playwright are only for a suite with the browser checks.
    if (run('browser')) await access(resolve(executablePath));
    const cli = await resolveCli(tools, version, 'plain-first');
    extra.version = cli.version;
    const binary = claudeIn(nativeTools);
    let chromium = null;
    if (run('browser')) {
      const loaded = await import(pathToFileURL(nativeTools.resolve('playwright-core')));
      ({ chromium } = loaded.chromium ? loaded : loaded.default);
    }
    await scope.run.takeNativeSlot(acquireNativeSlot);
    if (run('interrupted') || run('recovery')) assert.equal(process.platform, 'linux',
      'This restart suite distinguishes Linux graceful shutdown and process-group SIGKILL; use --suite browser|hooks on other systems');
    extra.claude = await toolVersion(scope, 'claude --version', binary);
    const model = await startModel({ owner: scope.run, clock, ports: scope.run });
    extra.requests = model.requests;
    fixture = await startFixture({ scope, root: temp, install, cliPackage: cli.cliPackage, appVersion: cli.version, binary, model, reportDir,
      webUi: true, readyTimeoutMs: DAEMON_READY_MS,
      daemonEnv: minimalBuiltins ? { NODE_OPTIONS: `--experimental-loader=${pathToFileURL(join(here, 'minimal-builtins-loader.mjs')).href}` } : {},
      recoverySettings: { resumeOnStartup: true, resumePrompt: 'RESTART_RECOVERY: reply without tools.' } });
    await fixture.settings({ idleMinutes: 55 });
    // The run owns every approval a UI session starts, and keeps their evidence.
    const started = run('browser') ? await startBrowser(scope, chromium) : null;
    return { model, temp, started, ui: { owner: scope.run, evidence: scope.run.evidence.approvals } };
  },
  checks,
  // What the screen showed when a check failed, once a browser check opened it.
  async diagnose({ screen }) {
    if (!screen) return undefined;
    await screen.screenshot({ path: join(reportDir, 'failure.png') });
    return { body: await screen.locator('body').innerText() };
  },
});
