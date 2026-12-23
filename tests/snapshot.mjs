import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { inspect, promisify } from 'node:util';
import { access, mkdir, mkdtemp, readFile, rm, rmdir, symlink, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { MINUTE_MS } from '../shared/units.ts';
import { realClock as clock } from './simulation/real-clock.mjs';

// A check or simulation run that did not end cleanly; `code` and `signal` are how it ended.
class TestRunFailed extends Error {
  name = 'TestRunFailed';
  constructor(code, signal) {
    super(`Test ${signal ? `received ${signal}` : `exited ${code}`}`);
    this.code = code;
    this.signal = signal;
  }
}

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
// How long one git command may take: each reads the repository or checks out or
// removes one worktree, which takes seconds on a slow disk. A git that hangs is
// ended with Node's default signal, on which `worktree add` can still undo its work.
const GIT_MS = MINUTE_MS;
const git = async (...args) =>
  (await promisify(execFile)('git', ['-C', root, ...args], { windowsHide: true, timeout: GIT_MS })).stdout.trim();
// Whether a path is there. Any failure to reach it but its absence is thrown.
const exists = path => access(path).then(() => true, error => {
  if (error.code === 'ENOENT') return false;
  throw error;
});
const options = new Map([['--suite', 'check'], ['--ref', 'HEAD'], ['--paseo', 'all']]);
const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
const versions = Object.entries(pkg.scripts)
  .filter(([name]) => name.startsWith('test:simulation:'))
  .flatMap(([, command]) => command.match(/ --paseo (\S+)$/)?.[1] ?? []);
if (process.argv.includes('--help')) {
  console.log(`npm run test:snapshot -- [--suite check|simulation|release] [--ref HEAD|<commit>] [--paseo ${['all', ...versions].join('|')}]`);
  process.exit(0);
}
for (let i = 2; i < process.argv.length; i += 2) {
  assert(options.has(process.argv[i]) && process.argv[i + 1] && !process.argv[i + 1].startsWith('--'), `Invalid option: ${process.argv[i]}`);
  options.set(process.argv[i], process.argv[i + 1]);
}
const suite = options.get('--suite'), paseo = options.get('--paseo');
assert(['check', 'simulation', 'release'].includes(suite), `Unknown suite: ${suite}`);
assert(paseo === 'all' || versions.includes(paseo), `Unsupported Paseo version: ${paseo}`);
assert(process.env.npm_execpath, 'Run through npm run test:snapshot');
assert.equal(await git('status', '--porcelain', '--untracked-files=normal'), '', 'Commit changes first: snapshot tests run committed files only. Use npm run check while editing.');
const revision = await git('rev-parse', '--verify', `${options.get('--ref')}^{commit}`);
// Reuse installed dependencies only when their declared lockfile is unchanged.
for (const path of ['package-lock.json', 'tests/simulation/package-lock.json']) {
  assert.equal(await git('show', `${revision}:${path}`), (await readFile(join(root, path), 'utf8')).trim(), `Dependency lock changed: check out ${revision} and install its dependencies first (${path})`);
}
await access(join(root, 'node_modules'));
if (suite !== 'check') await access(join(root, 'tests/simulation/node_modules'));
const directory = await mkdtemp(join(tmpdir(), 'compact-snapshot-'));
const checkout = join(directory, 'checkout');
const reportDir = join(root, 'test-results', 'snapshots', `${revision}-${clock.wallNow()}`);
try {
  await mkdir(reportDir, { recursive: true });
} catch (error) {
  // Without a report folder nothing below runs, its cleanup included.
  await rmdir(directory).catch(left => {
    throw new AggregateError([error, left], 'The report folder could not be made, nor the temporary folder removed');
  });
  throw error;
}
const report = { revision, suite, paseo, platform: process.platform, startedAt: new Date(clock.wallNow()).toISOString(), result: 'running' };
const run = (args) => new Promise((done, fail) => {
  const child = spawn(process.execPath, args, { cwd: checkout, stdio: 'inherit', windowsHide: true,
    env: { ...process.env, GITHUB_SHA: revision } });
  child.on('error', fail);
  child.on('exit', (code, signal) => code === 0 ? done() : fail(new TestRunFailed(code, signal)));
});
// Whether git lists this run's worktree. The temporary folder's random name
// tells it, since git may write the path before it another way.
const registered = async () => (await git('worktree', 'list', '--porcelain')).split('\n')
  .some(line => line.startsWith('worktree ') && line.endsWith(`/${basename(directory)}/checkout`));
const linked = [];
let added = false;
try {
  await git('worktree', 'add', '--detach', checkout, revision);
  added = true;
  for (const path of ['node_modules', 'tests/simulation/node_modules']) {
    const source = join(root, path);
    // A folder that is absent is not linked; any other failure to reach it
    // ends the run, so the snapshot never runs without dependencies it has.
    if (!await exists(source)) continue;
    await symlink(source, join(checkout, path), process.platform === 'win32' ? 'junction' : 'dir');
    linked.push(path);
  }
  console.log(`Testing ${revision} in ${checkout}; reports: ${reportDir}`);
  if (suite !== 'simulation') await run([process.env.npm_execpath, 'run', 'check']);
  if (suite !== 'check') {
    const script = paseo === 'all' ? 'matrix.mjs' : 'run.mjs';
    const args = ['--no-maglev', `tests/simulation/${script}`, '--report-dir', reportDir];
    if (paseo !== 'all') args.push('--paseo', paseo);
    await run(args);
  }
  report.result = 'passed';
} catch (error) {
  report.result = 'failed'; report.error = inspect(error); process.exitCode = 1;
} finally {
  try {
    // Unlink dependency junctions before removing the disposable worktree.
    for (const path of linked) {
      await unlink(join(checkout, path)).catch(error => { if (error.code !== 'ENOENT') throw error; });
    }
    // A git that failed or was ended while adding can leave the worktree
    // registered, with or without its folder. Git keeps one it had not finished
    // locked, which takes a second force.
    if (added) await git('worktree', 'remove', '--force', checkout);
    else if (await registered()) await git('worktree', 'remove', '--force', '--force', checkout);
    await rm(directory, { recursive: true, force: true });
  } catch (error) {
    report.cleanupError = String(error); report.result = 'failed'; process.exitCode = 1;
  }
  report.finishedAt = new Date(clock.wallNow()).toISOString();
  await writeFile(join(reportDir, 'snapshot.json'), JSON.stringify(report, null, 2) + '\n');
  console.log(`${report.result.toUpperCase()}: ${revision}; ${join(reportDir, 'snapshot.json')}`);
  if (report.error) console.error(report.error);
  if (report.cleanupError) console.error(report.cleanupError);
}
