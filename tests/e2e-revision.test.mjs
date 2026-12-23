// The E2E runs' check of the installed revision (tests/e2e/revision.mjs): the
// commit a ref names in a real git remote, and a check that ends verified,
// unverified in the report, or failed.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, readdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { RevisionMismatch, RevisionUnresolved, checkInstalledRevision, commitsOf, githubRemote } from './e2e/revision.mjs';
import { CommandFailed } from './simulation/process-tree.mjs';
import { realClock } from './simulation/real-clock.mjs';
import { anInstanceOf, sameAs } from './support/same.ts';
import { cleanupScope } from './support/scope.ts';
import { trackedWorks } from './support/tracked.ts';

const GIT_MS = 15_000;
const SHA = /^[0-9a-f]{40}$/;

// A remote whose `main`, `x/main` and `both` branches and tags name different
// commits, and the stand-in for the run that owns the git commands.
async function setup(t) {
  const scope = cleanupScope(t);
  const root = await scope.folder('compact-revision-test-');
  const remote = join(root, 'remote');
  await mkdir(remote);
  const git = async (...args) => (await scope.run('git', ['-C', remote, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...args], { timeout: GIT_MS })).stdout.trim();
  await git('init', '--quiet', '--initial-branch=main');
  const commit = async (name) => {
    await writeFile(join(remote, 'value'), name);
    await git('add', '.');
    await git('commit', '--quiet', '-m', name);
    return git('rev-parse', 'HEAD');
  };
  const first = await commit('first');
  await git('tag', 'light');
  await git('tag', '-a', 'v1', '-m', 'v1');
  await git('tag', '-a', 'nested', '-m', 'nested', 'v1');
  await git('tag', 'both');
  await git('tag', 'file', `${first}:value`);
  const second = await commit('second');
  await git('branch', 'both');
  const third = await commit('third');
  await git('checkout', '--quiet', '-b', 'only/here', first);
  const side = await commit('side');
  await git('checkout', '--quiet', 'main');
  const controller = new AbortController();
  // A branch named as a full SHA, which names another commit than its name,
  // and a commit only a ref outside branches and tags lists.
  await git('update-ref', `refs/heads/${first}`, second);
  await git('update-ref', 'refs/pull/1/head', await git('commit-tree', `${third}^{tree}`, '-p', third, '-m', 'pull'));
  const pull = await git('rev-parse', 'refs/pull/1/head');
  const works = trackedWorks({ note: failure => assert.fail(failure.error), clock: realClock });
  const run = { clock: realClock, signal: controller.signal, note: failure => assert.fail(failure.error), leaks: [],
    track: works.track, start: works.start };
  return { root, remote, run, first, second, third, side, pull };
}

test('a ref names the commit Paseo installs for it: a branch, then a tag, then a short SHA', async (t) => {
  const { root, remote, run, first, second, third, side } = await setup(t);
  const commitOf = await commitsOf(run, { remote, root, action: 'install' });
  for (const [ref, expected] of [['main', third], ['light', first], ['v1', first], ['nested', first], ['both', second],
    ['only/here', side], [first.slice(0, 12), first], [third, third], [first, second]])
    assert.equal(await commitOf(ref), expected, ref);
  // `here` ends a branch's name and is not one, and `file` tags no commit.
  for (const ref of ['here', 'file', 'absent', '--all'])
    await assert.rejects(commitOf(ref), sameAs(anInstanceOf(RevisionUnresolved, { remote, ref })), ref);
});

test('an update takes a full SHA as the commit itself, and a ref by the whole name the remote lists', async (t) => {
  const { root, remote, run, first, second, third, side, pull } = await setup(t);
  const commitOf = await commitsOf(run, { remote, root, action: 'update' });
  for (const [ref, expected] of [['main', third], ['nested', first], ['both', second], [first.slice(0, 12), first], [first, first],
    ['refs/heads/only/here', side], ['refs/heads/both', second], ['refs/tags/both', first], ['refs/tags/nested', first], ['refs/pull/1/head', pull]])
    assert.equal(await commitOf(ref), expected, ref);
  for (const ref of ['here', 'refs/heads/here', 'refs/tags/file', '--all'])
    await assert.rejects(commitOf(ref), sameAs(anInstanceOf(RevisionUnresolved, { remote, ref })), ref);
});

test('a lookup that fails for another reason than a missing ref is that failure, and asks nothing further', async (t) => {
  const { root, remote, run } = await setup(t);
  const commitOf = await commitsOf(run, { remote, root, action: 'install' });
  const clone = (await readdir(root)).find(name => name.startsWith('revision-'));
  await rename(join(root, clone, '.git', 'HEAD'), join(root, clone, '.git', 'HEAD.gone'));
  await assert.rejects(commitOf('main'), sameAs(anInstanceOf(CommandFailed, { what: 'git rev-parse', code: 128 })));
});

test('the check ends verified only on the very commit, and keeps what it compared when it fails', async (t) => {
  const { root, remote, run, first, second, third } = await setup(t);
  const checks = {};
  const check = (phase, ref, actual, action = 'install') =>
    checkInstalledRevision({ run, root, source: 'git:owner/repo', remote, ref, action, actual, phase, checks });
  await check('branch', 'main', third);
  await check('sha', third, third);
  // The same name is another commit to an install and to an update.
  await check('named', first, second);
  await check('literal', first, first, 'update');
  await assert.rejects(check('unnamed', first, first), sameAs(anInstanceOf(RevisionMismatch, { ref: first, expected: second, actual: first })));
  await assert.rejects(check('other', third, first), sameAs(anInstanceOf(RevisionMismatch, { ref: third, expected: third, actual: first })));
  await assert.rejects(check('short', third, third.slice(0, 12)), sameAs(anInstanceOf(RevisionMismatch, { expected: third })));
  await assert.rejects(check('none', third, ''), sameAs(anInstanceOf(RevisionMismatch, { expected: third, actual: '' })));
  await assert.rejects(check('absent', 'absent', third), sameAs(anInstanceOf(RevisionUnresolved, { ref: 'absent' })));
  const install = { source: 'git:owner/repo', action: 'install' };
  assert.match(third, SHA);
  assert.deepEqual(checks, {
    branch: { ...install, ref: 'main', actual: third, expected: third, status: 'verified' },
    sha: { ...install, ref: third, actual: third, expected: third, status: 'verified' },
    named: { ...install, ref: first, actual: second, expected: second, status: 'verified' },
    literal: { ...install, action: 'update', ref: first, actual: first, expected: first, status: 'verified' },
    unnamed: { ...install, ref: first, actual: first, expected: second, status: 'failed' },
    other: { ...install, ref: third, actual: first, expected: third, status: 'failed' },
    short: { ...install, ref: third, actual: third.slice(0, 12), expected: third, status: 'failed' },
    none: { ...install, ref: third, actual: '', expected: third, status: 'failed' },
    absent: { ...install, ref: 'absent', actual: third, status: 'failed' },
  });
});

test('a remote that cannot be read fails with the git command\'s failure, not as a missing ref', async (t) => {
  const { root, run } = await setup(t);
  await assert.rejects(commitsOf(run, { remote: join(root, 'nowhere'), root, action: 'install' }),
    sameAs(anInstanceOf(CommandFailed, { what: 'git clone' })));
});

test('a source with no GitHub repository is marked unverified in the report, and asks nothing', async () => {
  assert.equal(githubRemote('git:owner/repo'), 'https://github.com/owner/repo.git');
  assert.equal(githubRemote('github:owner/repo.git'), 'https://github.com/owner/repo.git');
  const checks = {};
  const source = 'git:https://example.invalid/owner/repo.git';
  // No run: a git command would fail on it.
  await checkInstalledRevision({ run: null, root: null, source, ref: 'main', action: 'install', actual: 'abc', phase: 'to', checks });
  assert.deepEqual(checks, { to: { source, ref: 'main', action: 'install', actual: 'abc', status: 'unverified', reason: 'unsupported-source' } });
});
