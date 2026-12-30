import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { PACKUMENT_TIMEOUT_MS, REGISTRY_TIMEOUT_MS } from '../../scripts/ci-io.ts';
import { failureCommentBody, failureIssueBody, prBody } from '../../scripts/claude-code-update.ts';
import { stablePaseoVersions, stableVersions } from '../simulation/paseo-versions.mjs';
import { runCiEntry, runCiScript } from '../support/ci-script.mjs';
import { anInstanceOf, sameAs } from '../support/same.ts';
import { cleanupScope } from '../support/scope.ts';
import { CLAUDE_MATURE, assertFixturesAhead } from '../support/update-fixtures.mjs';

// `--import` takes a module specifier, so on Windows a path must be a file URL.
const faults = new URL('../support/claude-update-faults.mjs', import.meta.url).href;
const PACKUMENT_URL = 'https://registry.npmjs.org/@anthropic-ai%2Fclaude-code';
const GH_STDERR = 'gh: authentication required';
const RUN_URL = 'https://github.com/babo-jeonguk/paseo-auto-compact-for-claude/actions/runs/123';
const MAIN = 'refs/heads/main';
// What the child sees as npm's own CLI; the fake answers `node <this> …` as npm.
const NPM = 'fake-npm-cli.js';
const PASEO_VERSIONS = JSON.stringify(['0.16.2', '0.19.0']);

const API = ['gh', 'api', '--paginate', '--slurp'];
const PULLS = [...API, 'repos/{owner}/{repo}/pulls?state=open&head={owner}:chore/claude-code-update&base=main&per_page=100'];
const ISSUES = [...API, 'repos/{owner}/{repo}/issues?labels=claude-code-update&state=open&per_page=100'];
const COMMENTS = number => [...API, `repos/{owner}/{repo}/issues/${number}/comments?per_page=100`];
const LABEL = ['gh', 'label', 'create', 'claude-code-update', '--color', '1d76db', '--description',
  'Claude Code simulation updates', '--force'];
const BOT = { login: 'github-actions[bot]', type: 'Bot' };
const SOMEONE = { login: 'someone', type: 'User' };
const pages = (...items) => JSON.stringify([items]);
// The bump PR also carries the label, so the issues read returns it; it is never a failure tracker.
const BUMP_PR_ITEM = { number: 80, body: null, user: BOT, pull_request: { url: 'https://example.test/pulls/80' } };

// The modules a failure's type is exported from.
const CLI = 'scripts/claude-code-update-cli.ts';
const CI_IO = 'scripts/ci-io.ts';
const UPDATE = 'scripts/claude-code-update.ts';
const RECORDS = 'scripts/github-records.ts';

// Runs the CLI with its fakes from main; `calls` is the exact command list the
// run must issue, and `error` the type and fields a failing run ends with.
const run = (t, args, calls, values = {}, error = undefined) => runCiScript(t,
  { module: CLI, preload: faults, args, values: { GITHUB_REF: MAIN, ...values }, calls, error });
const ok = (t, args, calls, values) => run(t, args, calls, values);
const failed = (t, args, calls, error, values) => run(t, args, calls, values, error);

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
  const run = await ok(t, ['select', '--github-output', outputPath], [PULLS, ISSUES], { CLAUDE_UPDATE_ISSUES: pages(BUMP_PR_ITEM) });
  const summary = JSON.parse(run.stdout);
  assert.deepEqual(summary.decision, { kind: 'test', candidate: CLAUDE_MATURE, pinned: pin });
  assert.equal(await readFile(outputPath, 'utf8'),
    `candidate=${CLAUDE_MATURE}\npinned=${pin}\npaseo_versions=${JSON.stringify(stablePaseoVersions())}\n`);
});

test('select skips a candidate the bump PR already tracks, unless forced', async (t) => {
  const body = prBody(CLAUDE_MATURE, '0.0.1', RUN_URL, ['0.16.2']);
  const tracked = pages({ number: 90, body });
  const skipped = await ok(t, ['select'], [PULLS, ISSUES], { CLAUDE_UPDATE_PULLS: tracked });
  assert.deepEqual(JSON.parse(skipped.stdout).decision,
    { kind: 'none', reason: 'pr-already-open', candidate: CLAUDE_MATURE, pr: 90 });

  const forced = await ok(t, ['select', '--force'], [PULLS, ISSUES], { CLAUDE_UPDATE_PULLS: tracked });
  assert.equal(JSON.parse(forced.stdout).decision.kind, 'test');
});

test('select skips a failure the bot recorded in its issue or its comment, but not one anyone else wrote', async (t) => {
  const opened = failureIssueBody(CLAUDE_MATURE, '0.0.1', RUN_URL, undefined);
  const inBody = await ok(t, ['select'], [PULLS, ISSUES, COMMENTS(72)], { CLAUDE_UPDATE_ISSUES: pages({ number: 72, body: opened, user: BOT }, BUMP_PR_ITEM) });
  assert.deepEqual(JSON.parse(inBody.stdout).decision,
    { kind: 'none', reason: 'failure-already-reported', candidate: CLAUDE_MATURE, issue: 72 });

  const earlier = failureIssueBody('998.0.0', '0.0.1', RUN_URL, undefined);
  const recorded = failureCommentBody(CLAUDE_MATURE, '0.0.1', RUN_URL, undefined);
  const inComment = await ok(t, ['select'], [PULLS, ISSUES, COMMENTS(74)], {
    CLAUDE_UPDATE_ISSUES: pages({ number: 74, body: earlier, user: BOT }),
    CLAUDE_UPDATE_COMMENTS: JSON.stringify({ 74: [[{ body: recorded, user: BOT }]] }),
  });
  assert.deepEqual(JSON.parse(inComment.stdout).decision,
    { kind: 'none', reason: 'failure-already-reported', candidate: CLAUDE_MATURE, issue: 74 });

  // A comment from another account, or from a deleted one (`user: null`), is not a record.
  const forgedComment = await ok(t, ['select'], [PULLS, ISSUES, COMMENTS(74)], {
    CLAUDE_UPDATE_ISSUES: pages({ number: 74, body: earlier, user: BOT }, { number: 76, body: opened, user: null }),
    CLAUDE_UPDATE_COMMENTS: JSON.stringify({ 74: [[{ body: recorded, user: SOMEONE }, { body: recorded, user: null }, { user: BOT }]] }),
  });
  assert.equal(JSON.parse(forgedComment.stdout).decision.kind, 'test');

  // Another account's issue is not read further.
  const forgedIssue = await ok(t, ['select'], [PULLS, ISSUES], { CLAUDE_UPDATE_ISSUES: pages({ number: 73, body: opened, user: SOMEONE }) });
  assert.equal(JSON.parse(forgedIssue.stdout).decision.kind, 'test');
});

test('select and report run only from the base branch, before any command', async (t) => {
  for (const args of [['select'], report('failure')]) {
    await failed(t, args, [], { from: CLI, type: 'NotOnBaseBranch', fields: { ref: 'refs/heads/feature' } },
      { GITHUB_REF: 'refs/heads/feature' });
  }
  await failed(t, ['select'], [], { from: CLI, type: 'NotOnBaseBranch', fields: { ref: undefined } }, { GITHUB_REF: undefined });
});

test('a failure must carry every field the test names: a field it lacks is not read as undefined', async (t) => {
  await assert.rejects(failed(t, ['deploy'], [], { from: CLI, type: 'UnknownSubcommand', fields: { subcommand: 'deploy', ref: undefined } }),
    sameAs(anInstanceOf(assert.AssertionError, { actual: { outcome: 'rejected', type: 'UnknownSubcommand', fields: { subcommand: 'deploy' } } })));
});

test('select classifies gh, registry, packument, and CLI flag failures by type and fields', async (t) => {
  await failed(t, ['select'], [PULLS],
    { from: CI_IO, type: 'GhCommandFailed', fields: { args: PULLS.slice(1), stderr: `${GH_STDERR}\n` } },
    { CLAUDE_UPDATE_FAULT: 'gh', CLAUDE_UPDATE_GH_STDERR: GH_STDERR });
  await failed(t, ['select'], [], { from: CI_IO, type: 'RegistryError', fields: { status: 503, url: PACKUMENT_URL } },
    { CLAUDE_UPDATE_FAULT: 'registry' });
  await failed(t, ['select'], [], { from: UPDATE, type: 'InvalidPackument', fields: { url: PACKUMENT_URL, field: 'time' } },
    { CLAUDE_UPDATE_FAULT: 'packument' });
  await failed(t, ['select'], [PULLS, ISSUES], { from: RECORDS, type: 'InvalidGhPayload', fields: { command: 'issues', field: 'root' } },
    { CLAUDE_UPDATE_ISSUES: JSON.stringify([{ number: 1 }]) });
  await failed(t, ['select', '--min-age-days', '-1'], [], { from: CLI, type: 'InvalidMinAgeDays', fields: { value: '-1' } });
  await failed(t, ['select', '--dryrun'], [], { from: CLI, type: 'UnknownOption', fields: { option: '--dryrun' } });
  await failed(t, ['select', '--github-output', '--force'], [],
    { from: CLI, type: 'MissingArgument', fields: { argument: '--github-output' } });
});

test('a cancelled or skipped simulation reports nothing', async (t) => {
  for (const result of ['cancelled', 'skipped']) {
    const run = await ok(t, report(result), []);
    assert.deepEqual(JSON.parse(run.stdout), { action: { kind: 'none', reason: result } });
    }
});

test('a dry run plans the bump or failure report and only reads', async (t) => {
  const create = await ok(t, report('success', ['--dry-run']), [PULLS], { npm_execpath: NPM });
  assert.equal(JSON.parse(create.stdout).action.kind, 'create');

  const failure = await ok(t, report('failure', ['--dry-run']), [ISSUES]);
  assert.equal(JSON.parse(failure.stdout).action.kind, 'open');
});

test('a passing candidate no newer than the current pin changes nothing', async (t) => {
  const run = await ok(t, ['report', '--candidate', '0.0.1', '--pinned', '0.0.1', '--result', 'success',
    '--run-url', RUN_URL, '--paseo-versions', PASEO_VERSIONS], [PULLS], { npm_execpath: NPM });
  assert.equal(JSON.parse(run.stdout).action.reason, 'already-pinned');
});

const title = `chore(simulation): bump Claude Code to ${CLAUDE_MATURE}`;
const COMMIT_AND_PUSH = [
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
];

test('a passing candidate is committed on the bot branch and opens the bump PR listing the tested Paseo versions', async (t) => {
  const pin = await pinned();
  const run = await ok(t, report('success'), [
    PULLS,
    ...COMMIT_AND_PUSH,
    ['gh', 'pr', 'create', '--base', 'main', '--head', 'chore/claude-code-update', '--title', title,
      '--label', 'claude-code-update', '--body-file', '-'],
  ], { npm_execpath: NPM, npm_config_allow_scripts: 'esbuild' });
  assert.equal(run.calls.at(-1).input, prBody(CLAUDE_MATURE, pin, RUN_URL, ['0.16.2', '0.19.0']));
});

test('a passing candidate updates the open bump PR, and an unchanged lockfile stops before committing', async (t) => {
  const pin = await pinned();
  const tracked = pages({ number: 90, body: 'old' });
  const update = await ok(t, report('success'), [
    PULLS,
    ...COMMIT_AND_PUSH,
    ['gh', 'pr', 'edit', '90', '--title', title, '--body-file', '-'],
  ], { npm_execpath: NPM, CLAUDE_UPDATE_PULLS: tracked });
  assert.equal(update.calls.at(-1).input, prBody(CLAUDE_MATURE, pin, RUN_URL, ['0.16.2', '0.19.0']));

  await ok(t, report('success'), [PULLS, ...COMMIT_AND_PUSH.slice(0, 2)], { npm_execpath: NPM, CLAUDE_UPDATE_GIT_STATUS: '' });
});

test('npm is started only through the npm that runs the script', async (t) => {
  await failed(t, report('success'), [PULLS], { from: CI_IO, type: 'NotRunThroughNpm', fields: {} });
});

test('a failing candidate opens one tracker, and the next run reads the record back instead of reporting again', async (t) => {
  const create = ['gh', 'issue', 'create', '--title', 'Claude Code simulation compatibility failure',
    '--label', 'claude-code-update', '--body-file', '-'];
  const open = await ok(t, report('failure'), [ISSUES, LABEL, create], { CLAUDE_UPDATE_ISSUES: pages(BUMP_PR_ITEM) });
  const created = open.calls.at(-1).input;
  assert.equal(created, failureIssueBody(CLAUDE_MATURE, '0.0.1', RUN_URL, undefined));

  const again = await ok(t, report('failure'), [ISSUES, COMMENTS(72)], { CLAUDE_UPDATE_ISSUES: pages({ number: 72, body: created, user: BOT }) });
  assert.equal(JSON.parse(again.stdout).action.kind, 'none');
});

test('a later failure is one bot comment on the open tracker, and the next run reads it back', async (t) => {
  const tracker = pages({ number: 72, body: failureIssueBody('998.0.0', '0.0.1', RUN_URL, undefined), user: BOT });
  const record = await ok(t, report('failure'), [ISSUES, COMMENTS(72), ['gh', 'issue', 'comment', '72', '--body-file', '-']], { CLAUDE_UPDATE_ISSUES: tracker });
  const posted = record.calls.at(-1).input;
  assert.equal(posted, failureCommentBody(CLAUDE_MATURE, '0.0.1', RUN_URL, undefined));

  const again = await ok(t, report('failure'), [ISSUES, COMMENTS(72)], {
    CLAUDE_UPDATE_ISSUES: tracker,
    CLAUDE_UPDATE_COMMENTS: JSON.stringify({ 72: [[{ body: posted, user: BOT }]] }),
  });
  assert.equal(JSON.parse(again.stdout).action.kind, 'none');
});

test('report validates its arguments before any command', async (t) => {
  await failed(t, ['report', '--candidate', CLAUDE_MATURE, '--pinned', '0.0.1', '--result', 'bogus',
    '--run-url', RUN_URL, '--paseo-versions', PASEO_VERSIONS], [],
    { from: CLI, type: 'InvalidSimulationResult', fields: { value: 'bogus' } });

  for (const versions of ['not json', '{}', '["0.16"]']) {
    await failed(t, ['report', '--candidate', CLAUDE_MATURE, '--pinned', '0.0.1', '--result', 'failure',
      '--run-url', RUN_URL, '--paseo-versions', versions], [],
      { from: CLI, type: 'InvalidPaseoVersions', fields: { value: versions } });
  }

  await failed(t, ['report', '--candidate', CLAUDE_MATURE], [], { from: CLI, type: 'MissingArgument', fields: { argument: '--pinned' } });
  await failed(t, ['deploy'], [], { from: CLI, type: 'UnknownSubcommand', fields: { subcommand: 'deploy' } });
});

test('the workflow entry runs the CLI and exits nonzero on a failure', async (t) => {
  const entry = { entry: 'scripts/run-claude-code-update.ts', preload: faults };
  await runCiEntry(t, { ...entry, args: ['select'], values: { GITHUB_REF: MAIN, CLAUDE_UPDATE_ISSUES: pages(BUMP_PR_ITEM) },
    code: 0, calls: [PULLS, ISSUES] });
  await runCiEntry(t, { ...entry, args: ['deploy'], values: { GITHUB_REF: MAIN }, code: 1, calls: [] });
});
