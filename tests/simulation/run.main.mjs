import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdir, readFile, mkdtemp, access } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { tmpdir, release } from 'node:os';
import { fileURLToPath } from 'node:url';
import { startFixture } from './fixture.mjs';
import { startModel } from './model.mjs';
import { scenarios } from './scenarios.mjs';
import { checkPluginReports, stderrOf } from '../e2e/common.mjs';
import { PreflightMismatch, ToolsAbsent, acquireNativeSlot, requireClaudeVersion, requireMatch, resolveCli } from './execution.mjs';
import { runCommand } from './process-tree.mjs';
import { realClock } from './real-clock.mjs';
import { reported, runProcess, writeReport } from './scope.mjs';
import { paseoPackages, requiredCapabilities } from './paseo-versions.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const plugin = resolve(here, '../..');
if (process.argv.includes('--help')) {
  console.log('npm run test:simulation:0.16.2 -- [--expect-platform linux|win32] [--expect-claude <version>] [--claude /native/claude] [--tools /npm/prefix] [--report-dir /results]');
  process.exit(0);
}
const value = (name, fallback) => {
  const at = process.argv.indexOf(name);
  if (at < 0) return fallback;
  if (!process.argv[at + 1] || process.argv[at + 1].startsWith('--')) throw new Error(`Missing value: ${name}`);
  return process.argv[at + 1];
};
const paseoRequested = value('--paseo', '0.16.2');
assert(paseoPackages.has(paseoRequested), `Unsupported Paseo simulation version: ${paseoRequested}`);
const reportRoot = resolve(value('--report-dir', join(plugin, 'test-results', `${process.platform}-${process.arch}`)));
const reportDir = join(reportRoot, `paseo-${paseoRequested}`);
const tools = resolve(value('--tools', process.env.SIMULATION_TOOLS ?? here));
await mkdir(reportDir, { recursive: true });
const root = await mkdtemp(join(tmpdir(), 'Auto Compact simulation 한글 '));
// The run's clock: every wait, stamp and duration of this run reads it.
const clock = realClock;
const report = { startedAt: new Date(clock.wallNow()).toISOString(), result: 'running', platform: process.platform,
  arch: process.arch, osRelease: release(), node: process.version, checks: [],
  model: 'synthetic-loopback; no paid model requests', root, sourceFiles: {} };
report.revision = process.env.GITHUB_SHA ?? null;
const sha = value => createHash('sha256').update(value).digest('hex');
const xml = value => String(value).replace(/[<>&"']/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[c]));
const describe = error => inspect(error, { depth: 6 });
let fixture, model, runSignal;
// How long the first run may take to download the pinned tools.
const TOOLS_INSTALL_MS = 900_000;
// Each scenario declares the plugin reports it causes; the run's last check
// reads the plugin's log against them.
const context = { expectedReports: [] };
// One check of the report: a scenario, or the final log check.
async function check(name, work) {
  // No check starts once the run is interrupted.
  runSignal.throwIfAborted();
  const started = clock.now();
  console.log(`RUN  ${name}`);
  try {
    const detail = await work();
    const skipped = detail?.skipped;
    report.checks.push({ name, result: skipped ? 'skipped' : 'passed', durationMs: clock.now() - started, ...(detail ? { detail } : {}) });
    console.log(`${skipped ? 'SKIP' : 'PASS'} ${name}${detail ? ` ${JSON.stringify(detail)}` : ''}`);
  } catch (error) {
    report.checks.push({ name, result: 'failed', durationMs: clock.now() - started, error: describe(error) });
    throw error;
  }
}
await runProcess(async scope => {
  runSignal = scope.signal;
  const accepted = new Set(['--paseo', '--expect-platform', '--expect-claude', '--claude', '--tools', '--report-dir']);
  for (let i = 2; i < process.argv.length; i += 2) {
    assert(accepted.has(process.argv[i]), `Unknown simulation option: ${process.argv[i]}`);
    assert(process.argv[i + 1] && !process.argv[i + 1].startsWith('--'), `Missing value: ${process.argv[i]}`);
  }
  assert(Number(process.versions.node.split('.')[0]) >= 24, 'Use Node 24 or later');
  const expected = value('--expect-platform', process.platform);
  const expectedClaude = value('--expect-claude');
  requireMatch('platform', process.platform, expected, 'run this using that OS\'s Node executable');
  // The slot is kept when anything this run started could not be stopped, so
  // the next run does not start beside it.
  await scope.use('native slot', () => acquireNativeSlot(clock), (release, { failed }) => (failed ? undefined : release()));
  const requireTools = createRequire(join(tools, 'package.json'));
  let cliPackage;
  try {
    cliPackage = resolveCli(requireTools, paseoRequested);
  } catch (error) {
    if (!(error instanceof ToolsAbsent)) throw error;
    if (tools !== here) throw new Error('Simulation tools unavailable at --tools', { cause: error });
    const npm = process.env.npm_execpath;
    if (!npm) throw new Error('Run npm ci --prefix tests/simulation first, or start using npm run test:simulation', { cause: error });
    console.log('Installing pinned simulation tools (first run)...');
    await runCommand(scope.run, 'npm ci', process.execPath, [npm, 'ci', '--prefix', here, '--ignore-scripts', '--no-audit', '--no-fund'],
      { signal: scope.signal, timeout: TOOLS_INSTALL_MS });
    cliPackage = resolveCli(requireTools, paseoRequested);
  }
  report.paseo = JSON.parse(await readFile(cliPackage, 'utf8')).version;
  assert.equal(report.paseo, paseoRequested, 'Resolved Paseo version does not match the requested version');
  report.appVersion = report.paseo;
  let binary = value('--claude', process.env.SIMULATION_CLAUDE_BINARY);
  if (!binary) {
    const vendor = `@anthropic-ai/claude-code-${process.platform}-${process.arch}`;
    const location = dirname(requireTools.resolve(`${vendor}/package.json`));
    binary = join(location, process.platform === 'win32' ? 'claude.exe' : 'claude');
  }
  binary = resolve(binary); await access(binary);
  report.claude = (await runCommand(scope.run, 'claude --version', binary, ['--version'], { timeout: 30_000, signal: scope.signal })).stdout.trim();
  if (expectedClaude !== undefined) requireClaudeVersion(report.claude, expectedClaude);
  console.log(`Native ${process.platform}/${process.arch}; Node ${process.version}; Paseo ${report.paseo}; Claude ${report.claude}`);
  for (const path of ['index.server.ts', 'server/cache.ts', 'server/observer.ts', 'server/observer-source.mjs',
    'server/observer-assets.generated.ts', 'server/gateway.ts', 'server/scheduler.ts', 'shared/settings.ts',
    'server/model.ts', 'server/store.ts', 'server/state-changes.ts', 'server/operations.ts', 'server/retention.ts', 'server/deadline.ts', 'shared/rpc.ts', 'shared/providers.ts', 'paseo-plugin.json', 'package.json'])
    report.sourceFiles[path] = sha(await readFile(join(plugin, path)));
  report.simulationFiles = {};
  for (const path of ['matrix.mjs', 'run.mjs', 'run.main.mjs', 'execution.mjs', 'fixture.mjs', 'model.mjs', 'proxy.mjs', 'scenarios.mjs', 'scope.mjs', 'process-tree.mjs', 'paseo-versions.mjs', 'package.json', 'package-lock.json'])
    report.simulationFiles[path] = sha(await readFile(join(here, path)));
  model = await scope.use('model', () => startModel({ clock }), started => started.close());
  fixture = await startFixture({ scope, root, plugin, cliPackage, appVersion: report.appVersion,
    binary, model, reportDir, readyTimeoutMs: 240_000 });
  Object.assign(context, { fixture, model });
  try {
    for (const scenario of scenarios) {
      await check(scenario.name, async () => {
        // A scenario may return what the host did, for checks that accept more than one host behavior.
        // What it registers with its scope is released when it ends, however it ends.
        const detail = await scope.within(own => { context.scope = own; return scenario.run(context); });
        if (detail?.skipped && requiredCapabilities.get(report.paseo)?.has(scenario.capability))
          throw new Error(`Paseo ${report.paseo} must exercise ${scenario.capability}: ${detail.skipped}`);
        return detail;
      });
    }
    await check('the plugin log holds exactly the reports the scenarios declared', async () => {
      checkPluginReports(stderrOf(await fixture.pluginLog()), context.expectedReports, report);
    });
  } catch (error) {
    // What the conversation looked like when the run failed, read while the
    // daemon is still up. A failed read is kept beside the failure it would
    // have explained, and does not replace it.
    if (context.id && !scope.signal.aborted) {
      try {
        report.failureState = { row: await fixture.row(context.id),
          lastAssistant: (await fixture.timeline(context.id)).findLast(e => e.item.type === 'assistant_message')?.item.text };
      } catch (diagnosticError) {
        report.diagnosticFailures = [describe(diagnosticError)];
      }
    }
    throw error;
  }
}, {
  clock,
  // The temporary root goes only after a run with no failure; a failed run keeps it for inspection.
  retention: async () => { await fixture.remove(); delete report.root; },
  publish(outcome) {
    Object.assign(report, reported(outcome));
    const mismatch = outcome.failures.map(failure => failure.error).find(error => error instanceof PreflightMismatch);
    if (mismatch) report.mismatch = { check: mismatch.check, found: mismatch.found, expected: mismatch.expected };
    report.requests = model?.requests ?? [];
    report.daemonStops = fixture?.stops ?? [];
    report.finishedAt = new Date(clock.wallNow()).toISOString();
    report.checks.push(...scenarios.slice(report.checks.length).map(scenario => ({ name: scenario.name, result: 'not-run' })));
    writeReport(join(reportDir, 'report.json'), JSON.stringify(report, null, 2) + '\n');
    const tests = report.checks.map(check => `<testcase name="${xml(check.name)}" time="${(check.durationMs ?? 0) / 1000}">${
      check.result === 'not-run' ? '<skipped/>' :
        check.result === 'skipped' ? `<skipped message="${xml(check.detail.skipped)}"/>` :
          check.result === 'failed' ? `<failure>${xml(check.error)}</failure>` : ''}</testcase>`).join('\n');
    // A failed check carries the work's failure itself; every other failure
    // (setup, a release, a leak, an interrupt) gets a case of its own.
    const checkFailed = report.checks.some(check => check.result === 'failed');
    const others = report.failures.filter(failure => !(checkFailed && failure.phase === 'work')).map(failure => `${failure.phase}: ${failure.error}`);
    if (outcome.interrupted) others.unshift(`interrupted by ${outcome.interrupted}`);
    const extra = others.length > 0 ? `<testcase name="setup or cleanup"><failure>${xml(others.join('\n\n'))}</failure></testcase>` : '';
    writeReport(join(reportDir, 'junit.xml'), `<testsuite name="Auto Compact ${process.platform}" tests="${report.checks.length + Number(others.length > 0)}" failures="${Number(report.result !== 'passed')}">\n${tests}\n${extra}\n</testsuite>\n`);
    if (report.result !== 'passed') console.error(report.error);
    console.log(`${report.result.toUpperCase()}: ${report.checks.filter(c => c.result === 'passed').length}/${Math.max(report.checks.length, scenarios.length + 1)}; ${join(reportDir, 'report.json')}`);
  },
});
