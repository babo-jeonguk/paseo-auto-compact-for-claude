import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { inspect } from 'node:util';
import { PACKUMENT_TIMEOUT_MS, REGISTRY_TIMEOUT_MS } from '../scripts/ci-io.ts';
import { failureIssueBody, prBody } from '../scripts/claude-code-update.ts';
import { stablePaseoVersions, stableVersions } from './simulation/paseo-versions.mjs';
import { execCalls, isolatedEnv } from './support/isolated-env.mjs';
import { cleanupScope } from './support/scope.ts';
import { CLAUDE_MATURE, assertFixturesAhead } from './support/update-fixtures.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
// `--import` takes a module specifier, so on Windows a path must be a file URL.
const faults = new URL('./support/claude-update-faults.mjs', import.meta.url).href;
const PACKUMENT_URL = 'https://registry.npmjs.org/@anthropic-ai%2Fclaude-code';
const GH_STDERR = 'gh: authentication required';
const RUN_URL = 'https://github.com/babo-jeonguk/paseo-auto-compact-for-claude/actions/runs/123';
const MAIN = 'refs/heads/main';
// What the child sees as npm's own CLI; the fake answers `node <this> …` as npm.
const NPM = 'fake-npm-cli.js';
const PASEO_VERSIONS = JSON.stringify(['0.16.2', '0.19.0']);
// A faked CLI invocation ends within a couple seconds; this bounds only a hung child.
const CLI_MS = 30_000;

const PR_LIST = ['gh', 'pr', 'list', '--state', 'open', '--head', 'chore/claude-code-update', '--base', 'main',
  '--json', 'number,body,isCrossRepository'];
const ISSUE_LIST = ['gh', 'issue', 'list', '--state', 'open', '--label', 'claude-code-update', '--limit', '200',
  '--json', 'number,body,author'];
const LABEL = ['gh', 'label', 'create', 'claude-code-update', '--color', '1d76db', '--description',
  'Claude Code simulation updates', '--force'];
const BOT = { login: 'app/github-actions', is_bot: true };

// Runs the CLI with the fakes preloaded and an isolated environment; resolves
// with its exit code, output and the exact commands it issued.
async function runCli(t, args, values = {}) {
  const scope = cleanupScope(t);
  const home = await scope.folder('claude-update-home-');
  const log = join(home, 'exec.jsonl');
  // A value given as undefined leaves that variable out of the child's environment.
  const env = Object.fromEntries(Object.entries(isolatedEnv(home, { GITHUB_REF: MAIN, FAKE_EXEC_LOG: log, ...values }))
    .filter(([, value]) => value !== undefined));
  const outcome = await scope.run(
    process.execPath,
    ['--import', 'tsx', '--import', faults, 'scripts/run-claude-code-update.ts', ...args],
    { cwd: root, timeout: CLI_MS, env },
  ).then(output => ({ code: 0, ...output }), error => error);
  const text = await readFile(log, 'utf8').catch(error => (error.code === 'ENOENT' ? '' : Promise.reject(error)));
  const calls = execCalls(text, env.npm_execpath);
  return { code: outcome.code, stdout: outcome.stdout, stderr: outcome.stderr, calls, argvs: calls.map(call => call.argv) };
}

async function ok(t, args, values) {
  const run = await runCli(t, args, values);
  assert.equal(run.code, 0, run.stderr);
  return run;
}

async function failed(t, args, values) {
  const run = await runCli(t, args, values);
  assert.equal(run.code, 1, 'the command fails');
  return run;
}

async function pinned() {
  return (await assertFixturesAhead()).claude;
}

const report = (result, extra = []) =>
  ['report', '--candidate', CLAUDE_MATURE, '--pinned', '0.0.1', '--result', result, '--run-url', RUN_URL,
    '--paseo-versions', PASEO_VERSIONS, ...extra];

test('CI I/O timeout constants match the agreed dist-tags and packument bounds', () => {
  assert.equal(REGISTRY_TIMEOUT_MS, 15_000);
  assert.equal(PACKUMENT_TIMEOUT_MS, 30_000);
});

test('the stable Paseo versions are the pinned ones without a prerelease suffix', () => {
  assert.deepEqual(stableVersions(['0.16.2', '0.17.0-beta.1', '0.17.6', '0.19.0']), ['0.16.2', '0.17.6', '0.19.0']);
  assert.deepEqual(stableVersions([]), []);
  assert.ok(stablePaseoVersions().length > 0);
  assert.deepEqual(stableVersions(stablePaseoVersions()), stablePaseoVersions());
});

test('select writes candidate, pinned, and stable paseo_versions to GITHUB_OUTPUT after reading only', async (t) => {
  const pin = await pinned();
  const dir = await cleanupScope(t).folder('claude-update-output-');
  const outputPath = join(dir, 'github-output.txt');
  const run = await ok(t, ['select', '--github-output', outputPath]);
  const summary = JSON.parse(run.stdout);
  assert.deepEqual(summary.decision, { kind: 'test', candidate: CLAUDE_MATURE, pinned: pin });
  assert.equal(await readFile(outputPath, 'utf8'),
    `candidate=${CLAUDE_MATURE}\npinned=${pin}\npaseo_versions=${JSON.stringify(stablePaseoVersions())}\n`);
  assert.deepEqual(run.argvs, [PR_LIST, ISSUE_LIST]);
});

test('select skips a candidate a same-repository bump PR already tracks, unless forced', async (t) => {
  const body = prBody(CLAUDE_MATURE, '0.0.1', RUN_URL, ['0.16.2']);
  const tracked = JSON.stringify([{ number: 90, body, isCrossRepository: false }]);
  const skipped = JSON.parse((await ok(t, ['select'], { CLAUDE_UPDATE_OPEN_PRS: tracked })).stdout);
  assert.deepEqual(skipped.decision, { kind: 'none', reason: 'pr-already-open', candidate: CLAUDE_MATURE, pr: 90 });

  const forced = JSON.parse((await ok(t, ['select', '--force'], { CLAUDE_UPDATE_OPEN_PRS: tracked })).stdout);
  assert.equal(forced.decision.kind, 'test');

  const fork = JSON.stringify([{ number: 91, body, isCrossRepository: true }]);
  const fromFork = JSON.parse((await ok(t, ['select'], { CLAUDE_UPDATE_OPEN_PRS: fork })).stdout);
  assert.equal(fromFork.decision.kind, 'test', 'a fork PR with the same head name is not the bump PR');
});

test('select skips a failure the bot recorded, but not a marker someone else wrote', async (t) => {
  const body = failureIssueBody(CLAUDE_MATURE, '0.0.1', RUN_URL, undefined);
  const recorded = JSON.stringify([{ number: 72, body, author: BOT }]);
  const skipped = JSON.parse((await ok(t, ['select'], { CLAUDE_UPDATE_ISSUES: recorded })).stdout);
  assert.deepEqual(skipped.decision, { kind: 'none', reason: 'failure-already-reported', candidate: CLAUDE_MATURE, issue: 72 });

  const forged = JSON.stringify([{ number: 73, body, author: { login: 'someone', is_bot: false } }]);
  const tested = JSON.parse((await ok(t, ['select'], { CLAUDE_UPDATE_ISSUES: forged })).stdout);
  assert.equal(tested.decision.kind, 'test');
});

test('select and report run only from the base branch, before any command', async (t) => {
  for (const args of [['select'], report('failure')]) {
    const run = await failed(t, args, { GITHUB_REF: 'refs/heads/feature' });
    assert.ok(run.stderr.includes('NotOnBaseBranch: '), run.stderr);
    assert.ok(run.stderr.includes(`ref: ${inspect('refs/heads/feature')}`), run.stderr);
    assert.deepEqual(run.argvs, []);
  }
  const unset = await failed(t, ['select'], { GITHUB_REF: undefined });
  assert.ok(unset.stderr.includes('NotOnBaseBranch: '), unset.stderr);
  assert.deepEqual(unset.argvs, []);
});

test('select classifies gh, registry, packument, and CLI flag failures by type and fields', async (t) => {
  const gh = await failed(t, ['select'], { CLAUDE_UPDATE_FAULT: 'gh', CLAUDE_UPDATE_GH_STDERR: GH_STDERR });
  assert.ok(gh.stderr.includes('GhCommandFailed: '), gh.stderr);
  assert.ok(gh.stderr.includes(`stderr: ${inspect(`${GH_STDERR}\n`)}`), gh.stderr);

  const registry = await failed(t, ['select'], { CLAUDE_UPDATE_FAULT: 'registry' });
  assert.ok(registry.stderr.includes('RegistryError: '), registry.stderr);
  assert.ok(registry.stderr.includes('status: 503'), registry.stderr);
  assert.ok(registry.stderr.includes(`url: ${inspect(PACKUMENT_URL)}`), registry.stderr);

  const packument = await failed(t, ['select'], { CLAUDE_UPDATE_FAULT: 'packument' });
  assert.ok(packument.stderr.includes('InvalidPackument: '), packument.stderr);
  assert.ok(packument.stderr.includes("field: 'time'"), packument.stderr);

  const age = await failed(t, ['select', '--min-age-days', '-1']);
  assert.ok(age.stderr.includes('InvalidMinAgeDays: '), age.stderr);

  const option = await failed(t, ['select', '--dryrun']);
  assert.ok(option.stderr.includes('UnknownOption: '), option.stderr);
  assert.ok(option.stderr.includes("option: '--dryrun'"), option.stderr);

  const swallowed = await failed(t, ['select', '--github-output', '--force']);
  assert.ok(swallowed.stderr.includes('MissingArgument: '), swallowed.stderr);
  assert.ok(swallowed.stderr.includes("argument: '--github-output'"), swallowed.stderr);
  assert.deepEqual(swallowed.argvs, []);
});

test('a cancelled or skipped simulation reports nothing', async (t) => {
  for (const result of ['cancelled', 'skipped']) {
    const run = await ok(t, report(result));
    assert.deepEqual(JSON.parse(run.stdout), { action: { kind: 'none', reason: result } });
    assert.deepEqual(run.argvs, []);
  }
});

test('a dry run plans the bump or failure report and only reads', async (t) => {
  const create = await ok(t, report('success', ['--dry-run']), { npm_execpath: NPM });
  assert.equal(JSON.parse(create.stdout).action.kind, 'create');
  assert.deepEqual(create.argvs, [PR_LIST]);

  const failure = await ok(t, report('failure', ['--dry-run']));
  assert.equal(JSON.parse(failure.stdout).action.kind, 'open');
  assert.deepEqual(failure.argvs, [ISSUE_LIST]);
});

test('a passing candidate no newer than the current pin changes nothing', async (t) => {
  const run = await ok(t, ['report', '--candidate', '0.0.1', '--pinned', '0.0.1', '--result', 'success',
    '--run-url', RUN_URL, '--paseo-versions', PASEO_VERSIONS], { npm_execpath: NPM });
  assert.equal(JSON.parse(run.stdout).action.reason, 'already-pinned');
  assert.deepEqual(run.argvs, [PR_LIST]);
});

test('a passing candidate is committed on the bot branch and opens the bump PR listing the tested Paseo versions', async (t) => {
  const pin = await pinned();
  const run = await ok(t, report('success'), { npm_execpath: NPM });
  const title = `chore(simulation): bump Claude Code to ${CLAUDE_MATURE}`;
  assert.deepEqual(run.argvs, [
    PR_LIST,
    ['npm', 'install', '--prefix', 'tests/simulation', '--ignore-scripts', '--no-audit', '--no-fund', '--save-exact',
      `@anthropic-ai/claude-code@${CLAUDE_MATURE}`],
    ['git', 'status', '--porcelain', 'tests/simulation/package.json', 'tests/simulation/package-lock.json'],
    ['npm', 'run', 'check'],
    ['git', 'config', 'user.name', 'github-actions[bot]'],
    ['git', 'config', 'user.email', '41898282+github-actions[bot]@users.noreply.github.com'],
    ['git', 'checkout', '-B', 'chore/claude-code-update'],
    ['git', 'add', 'tests/simulation/package.json', 'tests/simulation/package-lock.json'],
    ['git', 'commit', '-m', title],
    ['git', 'push', '--force', 'origin', 'HEAD:refs/heads/chore/claude-code-update'],
    LABEL,
    ['gh', 'pr', 'create', '--base', 'main', '--head', 'chore/claude-code-update', '--title', title,
      '--label', 'claude-code-update', '--body-file', '-'],
  ]);
  assert.equal(run.calls.at(-1).input, prBody(CLAUDE_MATURE, pin, RUN_URL, ['0.16.2', '0.19.0']));
});

test('a passing candidate updates the open bump PR, and an unchanged lockfile stops before committing', async (t) => {
  const tracked = JSON.stringify([{ number: 90, body: 'old', isCrossRepository: false }]);
  const update = await ok(t, report('success'), { npm_execpath: NPM, CLAUDE_UPDATE_OPEN_PRS: tracked });
  assert.deepEqual(update.argvs.at(-1),
    ['gh', 'pr', 'edit', '90', '--title', `chore(simulation): bump Claude Code to ${CLAUDE_MATURE}`, '--body-file', '-']);

  const unchanged = await ok(t, report('success'), { npm_execpath: NPM, CLAUDE_UPDATE_GIT_STATUS: '' });
  assert.deepEqual(unchanged.argvs.map(argv => argv.slice(0, 2)), [['gh', 'pr'], ['npm', 'install'], ['git', 'status']]);
});

test('npm is started only through the npm that runs the script', async (t) => {
  const run = await failed(t, report('success'));
  assert.ok(run.stderr.includes('NotRunThroughNpm: '), run.stderr);
  assert.deepEqual(run.argvs, [PR_LIST]);
});

test('a failing candidate opens one tracker, records later failures in its body before notifying, and never twice', async (t) => {
  const open = await ok(t, report('failure'));
  assert.deepEqual(open.argvs, [
    ISSUE_LIST,
    LABEL,
    ['gh', 'issue', 'create', '--title', 'Claude Code simulation compatibility failure', '--label', 'claude-code-update',
      '--body-file', '-'],
  ]);
  assert.equal(open.calls.at(-1).input, failureIssueBody(CLAUDE_MATURE, '0.0.1', RUN_URL, undefined));

  const body = failureIssueBody('998.0.0', '0.0.1', RUN_URL, undefined);
  const tracker = JSON.stringify([{ number: 72, body, author: BOT }]);
  const record = await ok(t, report('failure'), { CLAUDE_UPDATE_ISSUES: tracker });
  assert.deepEqual(record.argvs, [
    ISSUE_LIST,
    ['gh', 'issue', 'edit', '72', '--body-file', '-'],
    ['gh', 'issue', 'comment', '72', '--body-file', '-'],
  ]);
  assert.equal(record.calls[1].input, `${body.trimEnd()}\n<!-- claude-code-update-failure version=${CLAUDE_MATURE} -->\n`);
  assert.doesNotMatch(record.calls[2].input, /<!--/);

  const recorded = JSON.stringify([{ number: 72, body: record.calls[1].input, author: BOT }]);
  const repeat = await ok(t, report('failure'), { CLAUDE_UPDATE_ISSUES: recorded });
  assert.deepEqual(repeat.argvs, [ISSUE_LIST]);
});

test('report validates its arguments before any command', async (t) => {
  const badResult = await failed(t, ['report', '--candidate', CLAUDE_MATURE, '--pinned', '0.0.1', '--result', 'bogus',
    '--run-url', RUN_URL, '--paseo-versions', PASEO_VERSIONS]);
  assert.ok(badResult.stderr.includes('InvalidSimulationResult: '), badResult.stderr);

  for (const versions of ['not json', '{}', '["0.16"]']) {
    const bad = await failed(t, ['report', '--candidate', CLAUDE_MATURE, '--pinned', '0.0.1', '--result', 'failure',
      '--run-url', RUN_URL, '--paseo-versions', versions]);
    assert.ok(bad.stderr.includes('InvalidPaseoVersions: '), bad.stderr);
    assert.deepEqual(bad.argvs, []);
  }

  const missing = await failed(t, ['report', '--candidate', CLAUDE_MATURE]);
  assert.ok(missing.stderr.includes('MissingArgument: '), missing.stderr);

  const unknown = await failed(t, ['deploy']);
  assert.ok(unknown.stderr.includes('UnknownSubcommand: '), unknown.stderr);
});
