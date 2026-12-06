import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { inspect } from 'node:util';
import { PACKUMENT_TIMEOUT_MS, REGISTRY_TIMEOUT_MS } from '../scripts/ci-io.ts';
import { paseoPackages, stablePaseoVersions } from './simulation/paseo-versions.mjs';
import { cleanupScope } from './support/scope.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
// `--import` takes a module specifier, so on Windows a path must be a file URL.
const faults = new URL('./support/claude-update-faults.mjs', import.meta.url).href;
const PACKUMENT_URL = 'https://registry.npmjs.org/@anthropic-ai%2Fclaude-code';
const GH_STDERR = 'gh: authentication required';
const RUN_URL = 'https://github.com/babo-jeonguk/paseo-auto-compact-for-claude/actions/runs/123';
// A faked CLI invocation ends within a couple seconds; this bounds only a hung child.
const CLI_MS = 30_000;

async function runCli(t, args, env = {}) {
  const scope = cleanupScope(t);
  return scope.run(
    process.execPath,
    ['--import', 'tsx', '--import', faults, 'scripts/run-claude-code-update.ts', ...args],
    { cwd: root, timeout: CLI_MS, env: { ...process.env, ...env } },
  );
}

async function failedCli(t, args, env = {}) {
  const failure = await runCli(t, args, env).then(() => null, (error) => error);
  assert.equal(failure?.code, 1, 'the command fails');
  return failure.stderr;
}

test('CI I/O timeout constants match the agreed dist-tags and packument bounds', () => {
  assert.equal(REGISTRY_TIMEOUT_MS, 15_000);
  assert.equal(PACKUMENT_TIMEOUT_MS, 30_000);
});

test('stablePaseoVersions returns every non-prerelease version pinned in paseoPackages', () => {
  const expected = [...paseoPackages.keys()].filter(version => !version.includes('-'));
  assert.deepEqual(stablePaseoVersions(), expected);
  assert.ok(expected.length > 0);
  assert.ok(expected.every(version => !version.includes('-')));
});

test('select writes candidate, pinned, and stable paseo_versions to GITHUB_OUTPUT', async (t) => {
  const dir = await cleanupScope(t).folder('claude-update-output-');
  const outputPath = join(dir, 'github-output.txt');
  const { stdout } = await runCli(t, ['select', '--github-output', outputPath]);
  const summary = JSON.parse(stdout);
  assert.equal(summary.decision.kind, 'test');
  assert.equal(summary.decision.candidate, '2.9.998');
  assert.deepEqual(summary.paseoVersions, stablePaseoVersions());

  const written = await readFile(outputPath, 'utf8');
  assert.ok(written.includes('candidate=2.9.998\n'), written);
  assert.ok(written.includes(`pinned=${summary.pinned}\n`), written);
  assert.ok(written.includes(`paseo_versions=${JSON.stringify(stablePaseoVersions())}\n`), written);
});

test('select skips when an open PR already tracks the candidate unless --force is passed', async (t) => {
  const openPrs = JSON.stringify([
    { number: 90, body: '<!-- claude-code-update version=2.9.998 -->\nExisting PR' },
  ]);
  const skipped = JSON.parse((await runCli(t, ['select'], { CLAUDE_UPDATE_OPEN_PRS: openPrs })).stdout);
  assert.deepEqual(skipped.decision, {
    kind: 'none',
    reason: 'pr-already-open',
    candidate: '2.9.998',
    pr: 90,
  });

  const forced = JSON.parse((await runCli(t, ['select', '--force'], { CLAUDE_UPDATE_OPEN_PRS: openPrs })).stdout);
  assert.equal(forced.decision.kind, 'test');
  assert.equal(forced.decision.candidate, '2.9.998');
});

test('select classifies gh, registry, packument, and CLI flag failures by type and fields', async (t) => {
  const ghLog = await failedCli(t, ['select'], { CLAUDE_UPDATE_FAULT: 'gh', CLAUDE_UPDATE_GH_STDERR: GH_STDERR });
  assert.ok(ghLog.includes('GhCommandFailed: '), ghLog);
  assert.ok(ghLog.includes(`stderr: ${inspect(`${GH_STDERR}\n`)}`), ghLog);

  const regLog = await failedCli(t, ['select'], { CLAUDE_UPDATE_FAULT: 'registry' });
  assert.ok(regLog.includes('RegistryError: '), regLog);
  assert.ok(regLog.includes('status: 503'), regLog);
  assert.ok(regLog.includes(`url: ${inspect(PACKUMENT_URL)}`), regLog);

  const packLog = await failedCli(t, ['select'], { CLAUDE_UPDATE_FAULT: 'packument' });
  assert.ok(packLog.includes('InvalidPackument: '), packLog);
  assert.ok(packLog.includes("field: 'time'"), packLog);

  const ageLog = await failedCli(t, ['select', '--min-age-days', '-1']);
  assert.ok(ageLog.includes('InvalidMinAgeDays: '), ageLog);

  const optLog = await failedCli(t, ['select', '--dryrun']);
  assert.ok(optLog.includes('UnknownOption: '), optLog);
  assert.ok(optLog.includes("option: '--dryrun'"), optLog);
});

test('report handles all four simulation results and validates required arguments', async (t) => {
  for (const result of ['cancelled', 'skipped']) {
    const out = JSON.parse(
      (await runCli(t, ['report', '--candidate', '2.9.998', '--pinned', '2.1.306', '--result', result, '--run-url', RUN_URL])).stdout,
    );
    assert.deepEqual(out, { action: { kind: 'none', reason: result } });
  }

  const createPlan = JSON.parse(
    (await runCli(t, ['report', '--candidate', '2.9.998', '--pinned', '2.1.306', '--result', 'success', '--run-url', RUN_URL, '--dry-run'])).stdout,
  );
  assert.equal(createPlan.action.kind, 'create');
  assert.equal(createPlan.action.candidate, '2.9.998');

  // Candidate older than or equal to current simulation pin is refused before npm install.
  const downgradePlan = JSON.parse(
    (await runCli(t, ['report', '--candidate', '2.1.0', '--pinned', '2.1.0', '--result', 'success', '--run-url', RUN_URL, '--dry-run'])).stdout,
  );
  assert.equal(downgradePlan.action.kind, 'none');
  assert.equal(downgradePlan.action.reason, 'already-pinned');

  const failurePlan = JSON.parse(
    (await runCli(t, ['report', '--candidate', '2.9.998', '--pinned', '2.1.306', '--result', 'failure', '--run-url', RUN_URL, '--dry-run'])).stdout,
  );
  assert.equal(failurePlan.action.kind, 'open');

  const badResultLog = await failedCli(t, ['report', '--candidate', '2.9.998', '--pinned', '2.1.306', '--result', 'bogus', '--run-url', RUN_URL]);
  assert.ok(badResultLog.includes('InvalidSimulationResult: '), badResultLog);

  const missingLog = await failedCli(t, ['report', '--candidate', '2.9.998']);
  assert.ok(missingLog.includes('MissingArgument: '), missingLog);

  const unknownSub = await failedCli(t, ['deploy']);
  assert.ok(unknownSub.includes('UnknownSubcommand: '), unknownSub);
});
