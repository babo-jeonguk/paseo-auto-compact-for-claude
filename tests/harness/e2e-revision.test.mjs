// The E2E runs' check of the installed revision (tests/e2e/revision.mjs): the
// commit a ref names in a real git remote, and a check that ends verified,
// unverified in the report, or failed.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { mkdir, readdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { RevisionMismatch, RevisionUnresolved, checkInstalledRevision, commitsOf, githubRemote } from '../e2e/revision.mjs';
import { CommandFailed } from '../simulation/process-tree.mjs';
import { realClock } from '../simulation/real-clock.mjs';
import { isolatedEnv } from '../support/isolated-env.mjs';
import { anInstanceOf, sameAs } from '../support/same.ts';
import { cleanupScope } from '../support/scope.ts';
import { trackedWorks } from '../support/tracked.ts';

const GIT_MS = 15_000;
const SHA = /^[0-9a-f]{40}$/;
// The fewest characters git takes for a short SHA.
const SHORTEST = 4;
// Every run makes the same commits, so no two share a short SHA by chance.
const FIXED_DATES = { GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z' };

// `text` ended so that, as a commit, its short SHA is that of `commit`.
function sharingShortSha(commit, text) {
  for (let i = 0; ; i++) {
    const tried = `${text}pull ${i}\n`;
    if (createHash('sha1').update(`commit ${tried.length}\0${tried}`).digest('hex').startsWith(commit.slice(0, SHORTEST))) return tried;
  }
}

// A remote whose `main`, `x/main` and `both` branches and tags name different
// commits, and the stand-in for the run that owns the git commands.
async function setup(t) {
  const scope = cleanupScope(t);
  const root = await scope.folder('compact-revision-test-');
  const folder = join(root, 'remote');
  const home = join(root, 'home');
  await mkdir(folder);
  await mkdir(home);
  // Git finds its repository by its folder alone.
  const env = isolatedEnv(home, { GIT_DIR: undefined });
  const git = async (...args) => (await scope.run('git', ['-C', folder, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...args], { timeout: GIT_MS, env: { ...env, ...FIXED_DATES } })).stdout.trim();
  await git('init', '--quiet', '--initial-branch=main');
  const commit = async (name) => {
    await writeFile(join(folder, 'value'), name);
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
  // A branch named as a full SHA, which names another commit than its name.
  await git('update-ref', `refs/heads/${first}`, second);
  // A commit only a pull request's ref lists, whose short SHA is `side`'s too.
  const pullText = sharingShortSha(side, `tree ${await git('rev-parse', `${third}^{tree}`)}\nparent ${third}\n` +
    'author Test <test@example.invalid> 0 +0000\ncommitter Test <test@example.invalid> 0 +0000\n\n');
  await writeFile(join(root, 'pull'), pullText);
  const pull = await git('hash-object', '-w', '-t', 'commit', join(root, 'pull'));
  await git('update-ref', 'refs/pull/1/head', pull);
  const works = trackedWorks({ note: failure => assert.fail(failure.error), clock: realClock });
  const run = { clock: realClock, signal: controller.signal, note: failure => assert.fail(failure.error), leaks: [],
    track: works.track, start: works.start };
  // By URL, as from GitHub: a clone of a path would copy every object.
  return { root, home, env, remote: pathToFileURL(folder).href, run, first, second, third, side, pull };
}

test('a ref names the commit Paseo installs for it: a branch, then a tag, then a short SHA', async (t) => {
  const { root, env, remote, run, first, second, third, side } = await setup(t);
  const commitOf = commitsOf(run, { remote, root, env, action: 'install' });
  for (const [ref, expected] of [['main', third], ['light', first], ['v1', first], ['nested', first], ['both', second],
    ['only/here', side], [first.slice(0, 12), first], [third, third], [first, second]])
    assert.equal(await commitOf(ref), expected, ref);
  // `here` ends a branch's name and is not one, and `file` tags no commit.
  for (const ref of ['here', 'file', 'absent', '--all'])
    await assert.rejects(commitOf(ref), sameAs(anInstanceOf(RevisionUnresolved, { remote, ref })), ref);
});

test('an update takes a full SHA as the commit itself, and a ref by the whole name the remote lists', async (t) => {
  const { root, env, remote, run, first, second, third, side, pull } = await setup(t);
  const commitOf = commitsOf(run, { remote, root, env, action: 'update' });
  for (const [ref, expected] of [['main', third], ['nested', first], ['both', second], [first.slice(0, 12), first], [first, first],
    ['refs/heads/only/here', side], ['refs/heads/both', second], ['refs/tags/both', first], ['refs/tags/nested', first], ['refs/pull/1/head', pull],
    // Paseo falls back to an ordinary clone, which has no pull request's commits.
    [side.slice(0, SHORTEST), side]])
    assert.equal(await commitOf(ref), expected, ref);
  for (const ref of ['here', 'refs/heads/here', pull.slice(0, SHORTEST + 4), '--all'])
    await assert.rejects(commitOf(ref), sameAs(anInstanceOf(RevisionUnresolved, { remote, ref })), ref);
});

test('a lookup that fails for another reason than a missing ref is that failure, and asks nothing further', async (t) => {
  const { root, env, remote, run, third } = await setup(t);
  const commitOf = commitsOf(run, { remote, root, env, action: 'install' });
  assert.equal(await commitOf('main'), third);
  const clone = (await readdir(root)).find(name => name.startsWith('revision-'));
  await rename(join(root, clone, '.git', 'HEAD'), join(root, clone, '.git', 'HEAD.gone'));
  await assert.rejects(commitOf('main'), sameAs(anInstanceOf(CommandFailed, { what: 'git rev-parse', code: 128 })));
});

test('the check ends verified only on the very commit, and keeps what it compared when it fails', async (t) => {
  const { root, env, remote, run, first, second, third } = await setup(t);
  const checks = {};
  const check = (phase, ref, actual, action = 'install') =>
    checkInstalledRevision({ run, fixture: { root, env }, source: 'git:owner/repo', remote, ref, action, actual, phase, checks });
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

test('git runs in the installer\'s environment, so its configuration decides what is read', async (t) => {
  const { root, home, env, remote, run, third } = await setup(t);
  const elsewhere = pathToFileURL(join(root, 'nowhere')).href;
  await writeFile(join(home, '.gitconfig'), `[url "${elsewhere}"]\n\tinsteadOf = ${remote}\n`);
  const plain = join(root, 'plain');
  await mkdir(plain);
  for (const [action, what] of [['install', 'git clone'], ['update', 'git ls-remote']]) {
    await assert.rejects(commitsOf(run, { remote, root, env, action })('main'), sameAs(anInstanceOf(CommandFailed, { what })));
    assert.equal(await commitsOf(run, { remote, root, env: { ...env, HOME: plain, USERPROFILE: plain }, action })('main'), third);
  }
});

test('a remote that cannot be read fails with the git command\'s failure, not as a missing ref', async (t) => {
  const { root, env, run, first, second } = await setup(t);
  const remote = pathToFileURL(join(root, 'nowhere')).href;
  await assert.rejects(commitsOf(run, { remote, root, env, action: 'install' })('main'), sameAs(anInstanceOf(CommandFailed, { what: 'git clone' })));
  await assert.rejects(commitsOf(run, { remote, root, env, action: 'update' })('main'), sameAs(anInstanceOf(CommandFailed, { what: 'git ls-remote' })));
  // An update to a full SHA needs nothing from the remote to be compared.
  const checks = {};
  const update = { run, fixture: { root, env }, source: 'git:owner/repo', remote, action: 'update', ref: first, checks };
  await checkInstalledRevision({ ...update, actual: first, phase: 'same' });
  await assert.rejects(checkInstalledRevision({ ...update, actual: second, phase: 'other' }),
    sameAs(anInstanceOf(RevisionMismatch, { expected: first, actual: second })));
  assert.deepEqual([checks.same.status, checks.other.status], ['verified', 'failed']);
});

test('a source with no GitHub repository is marked unverified in the report, and asks nothing', async () => {
  assert.equal(githubRemote('git:owner/repo'), 'https://github.com/owner/repo.git');
  assert.equal(githubRemote('github:owner/repo.git'), 'https://github.com/owner/repo.git');
  const checks = {};
  const source = 'git:https://example.invalid/owner/repo.git';
  // No run: a git command would fail on it.
  await checkInstalledRevision({ run: null, fixture: null, source, ref: 'main', action: 'install', actual: 'abc', phase: 'to', checks });
  assert.deepEqual(checks, { to: { source, ref: 'main', action: 'install', actual: 'abc', status: 'unverified', reason: 'unsupported-source' } });
});
