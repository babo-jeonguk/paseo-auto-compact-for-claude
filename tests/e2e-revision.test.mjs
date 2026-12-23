// The E2E runs' check of the installed revision (tests/e2e/revision.mjs): the
// commit a ref names in a real git remote, and a check that ends verified,
// unverified in the report, or failed.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, writeFile } from 'node:fs/promises';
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
  const works = trackedWorks({ note: failure => assert.fail(failure.error), clock: realClock });
  const run = { clock: realClock, signal: controller.signal, note: failure => assert.fail(failure.error), leaks: [],
    track: works.track, start: works.start };
  return { root, remote, run, first, second, third, side };
}

test('a ref names the commit Paseo installs for it: a branch, then a tag, then a short SHA', async (t) => {
  const { root, remote, run, first, second, third, side } = await setup(t);
  const commitOf = await commitsOf(run, { remote, root });
  for (const [ref, expected] of [['main', third], ['light', first], ['v1', first], ['nested', first], ['both', second],
    ['only/here', side], [first.slice(0, 12), first], [third, third]])
    assert.equal(await commitOf(ref), expected, ref);
  // `here` ends a branch's name and is not one, and `file` tags no commit.
  for (const ref of ['here', 'file', 'absent', '--all'])
    await assert.rejects(commitOf(ref), sameAs(anInstanceOf(RevisionUnresolved, { remote, ref })), ref);
});

test('the check ends verified only on the very commit, and keeps what it compared when it fails', async (t) => {
  const { root, remote, run, first, third } = await setup(t);
  const checks = {};
  const check = (phase, ref, actual) => checkInstalledRevision({ run, root, source: 'git:owner/repo', remote, ref, actual, phase, checks });
  await check('branch', 'main', third);
  await check('sha', first, first);
  // A full SHA has no row of its own in the remote's refs, and is still compared.
  await assert.rejects(check('other', first, third), sameAs(anInstanceOf(RevisionMismatch, { ref: first, expected: first, actual: third })));
  await assert.rejects(check('short', third, third.slice(0, 12)), sameAs(anInstanceOf(RevisionMismatch, { expected: third })));
  await assert.rejects(check('none', third, ''), sameAs(anInstanceOf(RevisionMismatch, { expected: third, actual: '' })));
  await assert.rejects(check('absent', 'absent', third), sameAs(anInstanceOf(RevisionUnresolved, { ref: 'absent' })));
  const source = 'git:owner/repo';
  assert.match(third, SHA);
  assert.deepEqual(checks, {
    branch: { source, ref: 'main', actual: third, expected: third, status: 'verified' },
    sha: { source, ref: first, actual: first, expected: first, status: 'verified' },
    other: { source, ref: first, actual: third, expected: first, status: 'failed' },
    short: { source, ref: third, actual: third.slice(0, 12), expected: third, status: 'failed' },
    none: { source, ref: third, actual: '', expected: third, status: 'failed' },
    absent: { source, ref: 'absent', actual: third, status: 'failed' },
  });
});

test('a remote that cannot be read fails with the git command\'s failure, not as a missing ref', async (t) => {
  const { root, run } = await setup(t);
  await assert.rejects(commitsOf(run, { remote: join(root, 'nowhere'), root }),
    sameAs(anInstanceOf(CommandFailed, { what: 'git clone' })));
});

test('a source with no GitHub repository is marked unverified in the report, and asks nothing', async () => {
  assert.equal(githubRemote('git:owner/repo'), 'https://github.com/owner/repo.git');
  assert.equal(githubRemote('github:owner/repo.git'), 'https://github.com/owner/repo.git');
  const checks = {};
  const source = 'git:https://example.invalid/owner/repo.git';
  // No run: a git command would fail on it.
  await checkInstalledRevision({ run: null, root: null, source, ref: 'main', actual: 'abc', phase: 'to', checks });
  assert.deepEqual(checks, { to: { source, ref: 'main', actual: 'abc', status: 'unverified', reason: 'unsupported-source' } });
});
