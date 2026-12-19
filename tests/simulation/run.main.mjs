import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFile, access } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runChecks } from './checks.mjs';
import { startFixture } from './fixture.mjs';
import { startModel } from './model.mjs';
import { scenarios } from './scenarios.mjs';
import { checkPluginReports, stderrOf } from '../e2e/common.mjs';
import { ToolsAbsent, acquireNativeSlot, requireClaudeVersion, requireMatch, resolveCli } from './execution.mjs';
import { runCommand } from './process-tree.mjs';
import { realClock } from './real-clock.mjs';
import { paseoPackages, requiredCapabilities } from './paseo-versions.mjs';
import { MINUTE_MS, SECOND_MS } from '../../shared/units.ts';

const here = dirname(fileURLToPath(import.meta.url));
const plugin = resolve(here, '../..');
if (process.argv.includes('--help')) {
  console.log('npm run test:simulation:0.16.2 -- [--expect-platform linux|win32] [--expect-claude <version>] [--claude /native/claude] [--tools /npm/prefix] [--report-dir /results]');
  process.exit(0);
}
const value = (name, fallback) => {
  const at = process.argv.indexOf(name);
  if (at < 0) return fallback;
  assert(process.argv[at + 1] && !process.argv[at + 1].startsWith('--'), `Missing value: ${name}`);
  return process.argv[at + 1];
};
const paseoRequested = value('--paseo', '0.16.2');
assert(paseoPackages.has(paseoRequested), `Unsupported Paseo simulation version: ${paseoRequested}`);
const reportRoot = resolve(value('--report-dir', join(plugin, 'test-results', `${process.platform}-${process.arch}`)));
const reportDir = join(reportRoot, `paseo-${paseoRequested}`);
const tools = resolve(value('--tools', process.env.SIMULATION_TOOLS ?? here));
// The run's clock: every wait, stamp and duration of this run reads it.
const clock = realClock;
// How long the first run may take to download the pinned tools.
const TOOLS_INSTALL_MS = 15 * MINUTE_MS;
// How long a tool may take to print its version.
const VERSION_MS = 30 * SECOND_MS;
// A busy host can take minutes to start a daemon worker; the sibling plugins' E2E allows the same.
const DAEMON_READY_MS = 4 * MINUTE_MS;
// The runner's own report fields, filled as the run learns them.
const extra = { paseo: null, claude: null, model: 'synthetic-loopback; no paid model requests', requests: [] };
// Each scenario declares the plugin reports it causes; the run's last check
// reads the plugin's log against them.
const logCheck = {
  name: 'the plugin log holds exactly the reports the scenarios declared',
  async run({ fixture, expectedReports }) {
    checkPluginReports(stderrOf(await fixture.pluginLog()), expectedReports, extra);
  },
};
await runChecks({
  name: 'simulation', reportDir, clock, extra, rootPrefix: 'Auto Compact simulation 한글 ',
  required: requiredCapabilities.get(paseoRequested) ?? new Set(),
  async setup(scope, { temp, packaged }) {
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
      // Only the pinned tools folder installs itself, and only through the npm
      // that started the run; otherwise the report says how to install them.
      const npm = process.env.npm_execpath;
      if (tools !== here || !npm) throw error;
      console.log('Installing pinned simulation tools (first run)...');
      await runCommand(scope.run, 'npm ci', process.execPath, [npm, 'ci', '--prefix', here, '--ignore-scripts', '--no-audit', '--no-fund'],
        { signal: scope.signal, timeout: TOOLS_INSTALL_MS });
      cliPackage = resolveCli(requireTools, paseoRequested);
    }
    extra.paseo = JSON.parse(await readFile(cliPackage, 'utf8')).version;
    assert.equal(extra.paseo, paseoRequested, 'Resolved Paseo version does not match the requested version');
    let binary = value('--claude', process.env.SIMULATION_CLAUDE_BINARY);
    if (!binary) {
      const vendor = `@anthropic-ai/claude-code-${process.platform}-${process.arch}`;
      const location = dirname(requireTools.resolve(`${vendor}/package.json`));
      binary = join(location, process.platform === 'win32' ? 'claude.exe' : 'claude');
    }
    binary = resolve(binary); await access(binary);
    extra.claude = (await runCommand(scope.run, 'claude --version', binary, ['--version'], { timeout: VERSION_MS, signal: scope.signal })).stdout.trim();
    if (expectedClaude !== undefined) requireClaudeVersion(extra.claude, expectedClaude);
    console.log(`Native ${process.platform}/${process.arch}; Node ${process.version}; Paseo ${extra.paseo}; Claude ${extra.claude}`);
    const model = await startModel({ owner: scope.run, clock, ports: scope.run });
    extra.requests = model.requests;
    const fixture = await startFixture({ scope, root: temp, packaged, cliPackage, appVersion: extra.paseo,
      binary, model, reportDir, readyTimeoutMs: DAEMON_READY_MS });
    return { fixture, model, expectedReports: [] };
  },
  // A scenario may return what the host did, for checks that accept more than
  // one host behavior.
  checks: [...scenarios, logCheck],
  // What the conversation looked like when a check failed, read while the
  // daemon is still up.
  async diagnose({ fixture, id }) {
    if (!id) return undefined;
    return { row: await fixture.row(id),
      lastAssistant: (await fixture.timeline(id)).findLast(e => e.item.type === 'assistant_message')?.item.text };
  },
});
