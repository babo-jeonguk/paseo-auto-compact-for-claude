// Real Paseo + native Claude + rendered web UI; only model replies are synthetic.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdir, mkdtemp, readFile, writeFile, readdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { tmpdir, release } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { inspect } from 'node:util';
import { notYetWritten, startFixture, waitFor } from './fixture.mjs';
import { startModel } from './model.mjs';
import { withUiSession } from './ui.mjs';
import { connectionProxy } from './proxy.mjs';
import { acquireNativeSlot, resolveCli } from './execution.mjs';
import { runCommand } from './process-tree.mjs';
import { realClock } from './real-clock.mjs';
import { reported, runProcess, writeReport } from './scope.mjs';

const here = dirname(fileURLToPath(import.meta.url)), plugin = resolve(here, '../..');
if (process.argv.includes('--help')) {
  console.log('node --no-maglev tests/simulation/restart-reconnect.mjs [--paseo <version>] [--suite all|restart|browser|recovery|graceful-recovery|completed|interrupted|forced-interrupted|hooks] [--tools /npm/prefix] [--browser /path/to/chromium] [--report-dir /results] [--minimal-builtins]');
  process.exit(0);
}
const option = (name, fallback) => {
  const at = process.argv.indexOf(name);
  return at < 0 ? fallback : process.argv[at + 1];
};
const version = option('--paseo', '0.16.2');
const minimalBuiltins = process.argv.includes('--minimal-builtins');
const suite = option('--suite', 'all');
assert(['all', 'restart', 'browser', 'recovery', 'graceful-recovery', 'completed', 'interrupted', 'forced-interrupted', 'hooks'].includes(suite),
  'Use --suite all|restart|browser|recovery|graceful-recovery|completed|interrupted|forced-interrupted|hooks');
const run = part => suite === 'all' || suite === part || suite === 'restart' && ['completed', 'interrupted', 'recovery', 'hooks'].includes(part) ||
  suite === 'graceful-recovery' && part === 'recovery' || suite === 'forced-interrupted' && part === 'interrupted';
const tools = createRequire(join(resolve(option('--tools', here)), 'package.json'));
const nativeTools = createRequire(join(here, 'package.json'));
// A tools folder made for one version holds the plain package; the pinned tools hold an alias.
const cliPackage = resolveCli(tools, version, { prefer: 'plain' });
const binary = join(dirname(nativeTools.resolve(`@anthropic-ai/claude-code-${process.platform}-${process.arch}/package.json`)),
  process.platform === 'win32' ? 'claude.exe' : 'claude');
const reportDir = resolve(option('--report-dir', join(plugin, 'test-results', `restart-reconnect-${version}`)));
await mkdir(reportDir, { recursive: true });
const root = await mkdtemp(join(tmpdir(), 'paseo-restart-reconnect-'));
// The run's clock: every wait, stamp and duration of this run reads it.
const clock = realClock;
// How long a check waits for one step of the daemon, Claude or the plugin
// when the step names no limit of its own: seconds on a loaded CI runner, so
// this only bounds a step that hangs.
const STEP_MS = 45_000;
const report = { version, suite, platform: process.platform, arch: process.arch, osRelease: release(), node: process.version, root,
  bundledPlugins: minimalBuiltins ? 'omitted by test-only loader; default bundled-plugin coexistence not tested' : 'stock defaults',
  startedAt: new Date(clock.wallNow()).toISOString(), model: 'synthetic loopback only', sources: {}, checks: [] };
let model, fixture, browser, proxy, runSignal;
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
const check = async (name, fn) => {
  // No check starts once the run is interrupted.
  runSignal.throwIfAborted();
  console.log(`RUN ${name}`);
  const started = clock.now(), entry = { name, result: 'running' };
  report.checks.push(entry);
  try { entry.evidence = await fn(); entry.result = 'passed'; console.log(`PASS ${name}`); }
  catch (error) { entry.result = 'failed'; entry.error = String(error.stack ?? error); throw error; }
  finally { entry.durationMs = clock.now() - started; }
};

await runProcess(async scope => {
  runSignal = scope.signal;
  await scope.use('native slot', () => acquireNativeSlot(clock), (release, { failed }) => (failed ? undefined : release()));
  if (run('interrupted') || run('recovery')) assert.equal(process.platform, 'linux',
    'This restart suite distinguishes Linux graceful shutdown and process-group SIGKILL; use --suite browser|hooks on other systems');
  report.claude = (await runCommand(scope.run, 'claude --version', binary, ['--version'], { timeout: 30_000, signal: scope.signal })).stdout.trim();
  for (const path of ['index.server.ts', 'server/gateway.ts', 'server/operations.ts', 'server/observer.ts',
    'server/scheduler.ts', 'client/conversation.tsx', 'client/conversations.tsx', 'client/cadence.ts', 'client/clock.ts', 'client/surface.ts', 'client/session-state.ts',
    'tests/simulation/restart-reconnect.main.mjs', 'tests/simulation/fixture.mjs', 'tests/simulation/model.mjs', 'tests/simulation/ui.mjs'])
    report.sources[path] = createHash('sha256').update(await readFile(join(plugin, path))).digest('hex');
  model = await scope.use('model', () => startModel({ clock }), started => started.close());
  if (minimalBuiltins) report.sources['tests/simulation/minimal-builtins-loader.mjs'] = createHash('sha256')
    .update(await readFile(join(here, 'minimal-builtins-loader.mjs'))).digest('hex');
  fixture = await startFixture({ scope, root, plugin, cliPackage, appVersion: version, binary, model, reportDir,
    webUi: true, readyTimeoutMs: 240_000,
    daemonEnv: minimalBuiltins ? { NODE_OPTIONS: `--experimental-loader=${pathToFileURL(join(here, 'minimal-builtins-loader.mjs')).href}` } : {},
    recoverySettings: { resumeOnStartup: true, resumePrompt: 'RESTART_RECOVERY: reply without tools.' } });
  await fixture.settings({ idleMinutes: 55 });

  if (run('hooks')) await check('the beta host supplies addHook directly to an installed plugin', async () => {
    const probe = join(root, 'hook-probe'), eventsPath = join(probe, 'events.jsonl');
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
  });

  if (run('completed')) await check('completed compaction survives restart; repeating the same request sends nothing', async () => {
    const id = await fixture.agent(); await fixture.turn(id, 'COMPLETE_BASELINE: reply without tools.');
    const row = await scheduled(id), operationId = randomUUID();
    const input = { agentId: id, revision: row.revision, target: row.target, operationId };
    await fixture.rpc('now', input);
    await waitFor(async () => (await operation(operationId))?.state === 'succeeded', 'baseline compaction succeeds', 60_000, fixture.waits);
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
  });

  for (const abrupt of run('interrupted') ? suite === 'forced-interrupted' ? [true] : [false, true] : []) await check(
    `${abrupt ? 'forced termination' : 'graceful restart'} during compaction: a new ordinary reply is not compact success and compact is not resent`, async () => {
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
      const diagnostics = report.checks.at(-1).evidence = { beforeRestartAgent, operationId, beforeRestartRequests,
        storedBefore: await storedAgent(id), deliveredBefore: await deliveredRequests(id) };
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
      }, 'new launch completes the new ordinary reply', 90_000, { ...fixture.waits, retry: notYetWritten });
      assert.equal(resumed.ledger.sessionId, oldLedger.sessionId);
      assert.notEqual((await operation(operationId)).state, 'succeeded', 'ordinary recovery reply must not prove compact success');
      const repeated = await fixture.rpc('now', input);
      assert.equal(repeated.operation.id, operationId); assert.notEqual(repeated.operation.state, 'succeeded');
      const settled = await waitFor(async () => {
        const op = await operation(operationId);
        assert.notEqual(op?.state, 'succeeded', 'interrupted compaction must never become a success');
        return op && !['requested', 'dispatching', 'observing'].includes(op.state) ? op : null;
      }, 'interrupted operation reaches an honest final result', 200_000, fixture.waits);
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
    });

  if (run('recovery')) await check(`ordinary running work is automatically resumed after ${suite === 'graceful-recovery' ? 'graceful shutdown' : 'forced daemon termination'}`, async () => {
    const id = await fixture.agent(), gate = model.holdNext();
    await fixture.send(id, 'ORDINARY_INTERRUPTED: reply without tools.');
    await waitFor(() => gate.requestId, 'ordinary model request is in flight', STEP_MS, fixture.waits);
    const before = await fixture.refresh(id); assert.equal(before.status, 'running');
    const old = await fixture.ledger(id), requests = model.count;
    const diagnostics = report.checks.at(-1).evidence = { before, storedBefore: await storedAgent(id) };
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
  });

  if (run('browser')) {
  const executablePath = option('--browser');
  assert(executablePath, 'Specify --browser /path/to/chromium for rendered reconnect tests');
  const loaded = await import(pathToFileURL(nativeTools.resolve('playwright-core')));
  const { chromium } = loaded.chromium ? loaded : loaded.default;
  // Registered before the browser, so the browser that connects through it closes first.
  proxy = await scope.use('connection proxy', () => connectionProxy(fixture.target), started => started.close());
  // The run owns the signals, so the browser's own handlers stay off.
  browser = await scope.use('browser', () => chromium.launch({ headless: true, executablePath: resolve(executablePath), args: ['--no-sandbox'],
    handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false }), launched => launched.close());
  report.chromium = browser.version();
  const screen = await browser.newPage();
  try {
  await withUiSession(screen, async (page) => {
  page.setDefaultTimeout(60_000);
  const id = await fixture.agent();
  await fixture.turn(id, 'BROWSER_BASELINE: reply without tools.');
  const baseline = await scheduled(id);
  await page.goto(proxy.url, { waitUntil: 'domcontentloaded' });
  await page.getByText('Auto Compact simulation', { exact: true }).first().click();
  await page.screenshot({ path: join(reportDir, 'initial-conversation.png') });
  await page.getByText(/^Compact \d+[msh]$/).first().click();
  const panel = page.getByTestId(`compact-conversation-${id}`);
  await panel.waitFor();
  await page.evaluate(() => { window.__reconnectTestIdentity = 'same-document'; });
  await check('disconnect removes stale countdown; reconnect shows changed schedule without reloading the page', async () => {
    assert.match(await panel.innerText(), /Compact in \d+[ms]/);
    proxy.offline();
    await fixture.rpc('skip', { agentId: id, revision: baseline.revision });
    await waitFor(async () => !/Compact in \d+[ms]/.test(await panel.innerText()), 'stale countdown is removed', 35_000, fixture.waits);
    assert.equal(await panel.getByRole('button', { name: 'Compact now', exact: true }).isDisabled(), true);
    const offline = await panel.innerText(); await page.screenshot({ path: join(reportDir, 'offline.png') });
    proxy.online();
    await panel.getByText('Undo skip', { exact: true }).waitFor({ timeout: 60_000 });
    assert.doesNotMatch(await panel.innerText(), /Compact in \d+[ms]/);
    assert.equal((await fixture.row(id)).status, 'skipped');
    assert.equal(await page.evaluate(() => window.__reconnectTestIdentity), 'same-document');
    await page.screenshot({ path: join(reportDir, 'schedule-reconnected.png') });
    const reconnected = await panel.innerText();
    await panel.getByRole('button', { name: 'Undo skip', exact: true }).click();
    await scheduled(id);
    return { offline, reconnected, disconnects: proxy.disconnects, sameDocument: true };
  });
  await check('compaction completing while disconnected replaces the old progress display after reconnect', async () => {
    await panel.getByText(/^Compact in \d+[ms]$/).waitFor();
    const gate = model.holdNext();
    await panel.getByRole('button', { name: 'Compact now', exact: true }).click();
    await panel.getByRole('button', { name: 'Confirm compact', exact: true }).click();
    await waitFor(() => gate.requestId, 'UI compaction reaches native Claude', STEP_MS, fixture.waits);
    await panel.getByText('Compacting…', { exact: true }).waitFor();
    const running = (await fixture.row(id)).activeOperation;
    assert(running?.id); proxy.offline(); gate.release();
    await waitFor(async () => (await operation(running.id))?.state === 'succeeded', 'disconnected compact completes', 60_000, fixture.waits);
    proxy.online();
    await waitFor(async () => {
      const text = await panel.innerText();
      return /Last compaction: Conversation compacted/.test(text) && !/Compacting…|Compaction requested/.test(text) ? text : null;
    }, 'screen replaces progress with completed result', 60_000, fixture.waits);
    assert.equal(await page.evaluate(() => window.__reconnectTestIdentity), 'same-document');
    const commands = compactCommands(await fixture.timeline(id)); assert.equal(commands.length, 1);
    assert.equal(commands[0].item.clientMessageId, running.id);
    await page.screenshot({ path: join(reportDir, 'completed-reconnected.png') });
    return { operation: await operation(running.id), commands, body: await panel.innerText(), sameDocument: true };
  });
  });
  } catch (error) {
    // What the screen showed when the check failed, kept beside the failure;
    // a screen that can no longer be read is kept too and replaces nothing.
    if (!scope.signal.aborted) {
      try {
        await screen.screenshot({ path: join(reportDir, 'failure.png') });
        report.failureBody = await screen.locator('body').innerText();
      } catch (diagnosticError) {
        report.diagnosticFailures = [inspect(diagnosticError, { depth: 6 })];
      }
    }
    throw error;
  }
  }
}, {
  clock,
  publish(outcome) {
    Object.assign(report, reported(outcome));
    report.requests = model?.requests; report.daemonStops = fixture?.stops ?? []; report.finishedAt = new Date(clock.wallNow()).toISOString();
    writeReport(join(reportDir, 'report.json'), JSON.stringify(report, null, 2) + '\n');
    if (report.error) console.error(report.error);
    console.log(`${report.result.toUpperCase()}: ${report.checks.filter(c => c.result === 'passed').length}/${report.checks.length}; ${reportDir}/report.json`);
  },
});
