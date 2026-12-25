import assert from 'node:assert/strict';
import { test } from 'node:test';
import { realpathSync } from 'node:fs';
import { copyFile, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { cleanupScope } from '../support/scope.ts';
import { changes } from '../support/changes.ts';

const STARTED = 'snapshot check started';
// How long git and the wrapper may take: far more than they take on a slow CI runner.
const GIT_MS = 15_000;
const WRAPPER_MS = 40_000;

// A repository with the snapshot wrapper and a check that waits for the
// test's go-ahead, committed once. Its optional simulation dependencies
// folder is absent. Node runs the wrapper from its real path, as
// `realpathSync` gives it, so the paths the wrapper reaches are under the
// real temp folder (on macOS, /var is a link to /private/var).
async function repository(scope) {
  const root = realpathSync(await scope.folder('compact-snapshot-test-'));
  const repo = join(root, 'repo');
  await mkdir(join(repo, 'tests/simulation'), { recursive: true });
  await mkdir(join(repo, 'node_modules'));
  await writeFile(join(repo, 'node_modules', 'keep'), 'shared dependencies');
  await copyFile(new URL('../snapshot.mjs', import.meta.url), join(repo, 'tests/snapshot.mjs'));
  await copyFile(new URL('../simulation/real-clock.mjs', import.meta.url), join(repo, 'tests/simulation/real-clock.mjs'));
  await mkdir(join(repo, 'shared'));
  await copyFile(new URL('../../shared/units.ts', import.meta.url), join(repo, 'shared/units.ts'));
  await writeFile(join(repo, '.gitignore'), 'node_modules/\ntest-results/\n');
  await writeFile(join(repo, 'package.json'), JSON.stringify({ type: 'module', scripts: { check: 'node check.mjs' } }));
  for (const path of ['package-lock.json', 'tests/simulation/package-lock.json'])
    await writeFile(join(repo, path), '{}\n');
  await writeFile(join(repo, 'value'), 'before');
  await copyFile(new URL('../support/snapshot-check.mjs', import.meta.url), join(repo, 'check.mjs'));
  const git = (...args) => scope.run('git', ['-C', repo, ...args], { timeout: GIT_MS });
  await git('init');
  await git('add', '.');
  const commit = message => git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false',
    'commit', '-m', message);
  await commit('initial');
  const revision = (await git('rev-parse', 'HEAD')).stdout.trim();
  // The one report the wrapper wrote.
  const report = async () => {
    const reports = join(repo, 'test-results/snapshots');
    const [directory, ...others] = await readdir(reports);
    assert.deepEqual(others, [], 'the wrapper wrote one report');
    return JSON.parse(await readFile(join(reports, directory, 'snapshot.json'), 'utf8'));
  };
  const worktrees = async () => (await git('worktree', 'list', '--porcelain')).stdout.match(/^worktree /gm).length;
  return { repo, git, commit, revision, report, worktrees };
}

// Runs the wrapper to its failure, with a preload in its process if one is
// named, and gives what it printed and the temp folder it ran in.
const failedRun = (scope, repo, preload, env = {}) => scope.run(process.execPath,
  [...(preload ? ['--import', new URL(preload, import.meta.url).href] : []), 'tests/snapshot.mjs'],
  { cwd: repo, timeout: WRAPPER_MS, env: { ...process.env, ...env } })
  .then(() => assert.fail('the wrapper must fail'), error => error);

test('snapshot keeps testing its recorded commit while the source advances, propagates failure and removes its worktree', async (t) => {
  const scope = cleanupScope(t);
  const { repo, git, commit, revision, report, worktrees } = await repository(scope);
  // The wrapper makes its worktree in its temp directory, which the scope
  // removes once the wrapper and the check it started have ended.
  const child = await scope.spawn(process.execPath, ['tests/snapshot.mjs'], {
    // The check inherits the wrapper's input through npm and waits on it.
    cwd: repo, timeout: WRAPPER_MS, stdio: ['pipe', 'pipe', 'pipe'],
  });
  // What the wrapper printed and how it exited, as each arrives.
  const signal = changes();
  let output = '';
  let exit;
  child.once('exit', code => { exit = { code }; signal.changed(); });
  // The check prints its start through the runner, which inherits its output.
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { output += chunk; signal.changed(); });
  await signal.until(() => output.includes(STARTED) || exit !== undefined);
  assert.equal(exit, undefined, `the snapshot exited before its check started:\n${output}`);
  await writeFile(join(repo, 'value'), 'after');
  await git('add', 'value');
  await commit('advance original');
  child.stdin.end('continue\n');
  await signal.until(() => exit !== undefined);
  assert.equal(exit.code, 1, `the wrapper must fail when a snapshot check fails:\n${output}`);
  const written = await report();
  assert.equal(written.revision, revision);
  assert.equal(written.result, 'failed');
  // The report keeps the failed run's own type and its exit fields: the check
  // read the original value, then deliberately exited 7.
  assert.ok(written.error.startsWith('TestRunFailed: '), written.error);
  assert.ok(written.error.includes('code: 7,') && written.error.includes('signal: null'), written.error);
  assert.equal(written.cleanupError, undefined);
  assert.equal(await worktrees(), 1);
  assert.equal(await readFile(join(repo, 'node_modules/keep'), 'utf8'), 'shared dependencies');
});

test('snapshot fails, and runs no check, when a dependency folder exists but cannot be read', async (t) => {
  const scope = cleanupScope(t);
  const { repo, report, worktrees } = await repository(scope);
  const folder = join(repo, 'tests/simulation/node_modules');
  // The fault is injected into the wrapper's own process: its check of the
  // optional folder fails as it would on a folder it may not read.
  const failed = await failedRun(scope, repo, '../support/access-fault.mjs', { COMPACT_ACCESS_FAULT: folder });
  assert.equal(failed.code, 1, failed.stdout);
  assert.equal(failed.stdout.includes(STARTED), false, 'no check ran');
  const written = await report();
  assert.equal(written.result, 'failed');
  // The report holds the error as inspected text, the one channel out of the
  // wrapper's process: the injected error, with its code and path.
  assert.ok(written.error.includes("code: 'EACCES'") && written.error.includes(folder), written.error);
  assert.equal(written.cleanupError, undefined);
  assert.equal(await worktrees(), 1);
});

test('snapshot leaves no temporary folder when its report folder cannot be made', async (t) => {
  const scope = cleanupScope(t);
  const { repo, git, commit, worktrees } = await repository(scope);
  // A committed file stands where the report folder would go.
  await writeFile(join(repo, 'test-results'), '');
  await git('add', 'test-results');
  await commit('a file in the way');
  const failed = await failedRun(scope, repo);
  assert.equal(failed.code, 1, failed.stderr);
  assert.ok(failed.stderr.includes(join(repo, 'test-results')), failed.stderr);
  assert.equal(failed.stdout.includes('FAILED'), false, 'no report is announced');
  assert.deepEqual((await readdir(failed.temp)).filter(name => name.startsWith('compact-snapshot-')), []);
  assert.equal(await worktrees(), 1);
});

test('snapshot leaves no worktree of a git command that was cut, nor one whose folder is gone', async (t) => {
  const scope = cleanupScope(t);
  for (const fault of ['cut', 'gone', 'cut gone']) {
    const { repo, report, worktrees } = await repository(scope);
    const failed = await failedRun(scope, repo, '../support/git-fault.mjs', { COMPACT_GIT_ADD: fault });
    assert.equal(failed.code, 1, failed.stderr);
    assert.equal(failed.stdout.includes(STARTED), false, 'no check ran');
    const written = await report();
    assert.equal(written.result, 'failed');
    // Each run ends by its own fault: the cut command, or the first link into the missing folder.
    assert.ok(written.error.includes(fault === 'gone' ? "code: 'ENOENT'" : 'killed: true'), written.error);
    assert.equal(written.cleanupError, undefined, fault);
    assert.equal(await worktrees(), 1, fault);
    assert.deepEqual((await readdir(failed.temp)).filter(name => name.startsWith('compact-snapshot-')), [], fault);
  }
});

test('snapshot reports an add that git refused, and leaves no temporary folder', async (t) => {
  const scope = cleanupScope(t);
  const { repo, report, worktrees } = await repository(scope);
  // A file where git keeps its worktrees: the add fails before it registers one.
  await writeFile(join(repo, '.git/worktrees'), '');
  const failed = await failedRun(scope, repo);
  assert.equal(failed.code, 1, failed.stderr);
  const written = await report();
  // Git ended by itself, with the exit code of a refusal.
  assert.ok(written.error.includes("'worktree',") || written.error.includes(' worktree add '), written.error);
  assert.ok(written.error.includes('code: 128,') && written.error.includes('killed: false'), written.error);
  assert.equal(written.cleanupError, undefined);
  assert.equal(await worktrees(), 1);
  assert.deepEqual((await readdir(failed.temp)).filter(name => name.startsWith('compact-snapshot-')), []);
});
