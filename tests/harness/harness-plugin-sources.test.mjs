// What a run installs as the plugin and what its report says of it
// (tests/simulation/plugin-sources.mjs), over a real git checkout and npm's
// real list of its package: the package hashes appear with the staged bytes,
// and a run that installs from a source names no local package.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { access, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { SECOND_MS } from '../../shared/units.ts';
import { pluginSources } from '../simulation/plugin-sources.mjs';
import { CommandFailed } from '../simulation/process-tree.mjs';
import { realClock } from '../simulation/real-clock.mjs';
import { isolatedEnv } from '../support/isolated-env.mjs';
import { anInstanceOf, sameAs } from '../support/same.ts';
import { cleanupScope } from '../support/scope.ts';
import { trackedWorks } from '../support/tracked.ts';

// How long one git command that prepares the checkout may take.
const GIT_MS = 15 * SECOND_MS;
// Git's exit code when it is not in a repository.
const GIT_FATAL = 128;
const TARGET = { source: 'https://example.invalid/plugin.git', ref: 'main' };
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const PACKAGE = {
  'package.json': Buffer.from('{"name":"captured","version":"1.0.0","files":["server"]}\n'),
  'server/index.ts': Buffer.from('export default {};\n'),
  'server/icon.bin': Buffer.from([0, 255, 128, 10]),
};
const packageHashes = Object.fromEntries(Object.entries(PACKAGE).map(([path, bytes]) => [path, sha256(bytes)]));
const HARNESS = { 'tests/simulation/a b.mjs': Buffer.from('one\n'), 'tests/e2e/deep/c.mjs': Buffer.from('two\n'), 'tests/support/gone.ts': Buffer.from('three\n') };
const harnessHashes = { 'tests/e2e/deep/c.mjs': sha256(HARNESS['tests/e2e/deep/c.mjs']), 'tests/simulation/a b.mjs': sha256(HARNESS['tests/simulation/a b.mjs']),
  'tests/support/gone.ts': null };

async function writeAll(folder, files) {
  for (const [path, bytes] of Object.entries(files)) {
    await mkdir(dirname(join(folder, path)), { recursive: true });
    await writeFile(join(folder, path), bytes);
  }
}

// A checkout with a package and harness files, one of them deleted since git
// tracked it, a run's stand-in, and the fixture's part of an install: it keeps
// what was asked of Paseo and answers with `status`.
async function setup(t) {
  const scope = cleanupScope(t);
  // The run's git takes this process's environment, where a git hook names its own repository.
  for (const [name, value] of Object.entries(process.env)) if (name.startsWith('GIT_')) {
    delete process.env[name];
    scope.defer(() => { process.env[name] = value; });
  }
  const root = await scope.folder('compact-sources-test-');
  const checkout = join(root, 'checkout'), temp = join(root, 'temp'), daemon = join(root, 'daemon');
  for (const folder of [checkout, temp, daemon]) await mkdir(folder);
  await writeAll(checkout, { ...PACKAGE, ...HARNESS, 'tests/other.mjs': Buffer.from('not the harness\n') });
  const git = (...args) => scope.run('git', ['-C', checkout, ...args], { timeout: GIT_MS, env: isolatedEnv(root, { GIT_DIR: undefined }) });
  await git('init', '--quiet');
  await git('add', '.');
  await writeFile(join(checkout, 'tests/simulation/untracked.mjs'), 'not tracked\n');
  await rm(join(checkout, 'tests/support/gone.ts'));
  const controller = new AbortController();
  const works = trackedWorks({ note: failure => assert.fail(failure.error), clock: realClock });
  const run = { clock: realClock, signal: controller.signal, note: failure => assert.fail(failure.error), leaks: [],
    track: works.track, start: works.start };
  // `answer` stands for Paseo: it sees the call before the install goes on.
  const host = (answer) => ({ root: daemon,
    client: { installDirectoryPlugin: path => answer('directory', path) },
    paseo: (...args) => answer('cli', args) });
  return { checkout, temp, daemon, run, host };
}

test('a staged checkout is installed byte for byte as it was read, and its hashes appear once every file is written', async (t) => {
  const { checkout, temp, daemon, run, host } = await setup(t);
  const { sources, install } = await pluginSources()(run, temp, checkout);
  assert.deepEqual(sources, { harness: harnessHashes }, 'nothing is staged yet');
  // What changes in the checkout after it was read is not part of the run.
  await writeFile(join(checkout, 'server/index.ts'), 'changed\n');
  await rm(join(checkout, 'server/icon.bin'));
  const asked = [];
  await install(host(async (...call) => {
    asked.push(call);
    for (const [path, bytes] of Object.entries(PACKAGE)) assert.deepEqual(await readFile(join(daemon, 'plugin', path)), bytes, path);
    assert.deepEqual(sources, { harness: harnessHashes, package: packageHashes });
    return { status: 'running' };
  }));
  assert.deepEqual(asked, [['directory', join(daemon, 'plugin')]]);
});

test('a file that cannot be staged leaves the report without package hashes, and nothing is installed', async (t) => {
  const { checkout, temp, daemon, run, host } = await setup(t);
  const { sources, install } = await pluginSources()(run, temp, checkout);
  // A file where the package needs a folder.
  await writeAll(daemon, { 'plugin/server': Buffer.from('in the way\n') });
  await assert.rejects(install(host(() => assert.fail('nothing is installed'))), { syscall: 'mkdir' });
  assert.deepEqual(sources, { harness: harnessHashes });
});

test('an install Paseo refuses fails, and the report still names what was staged', async (t) => {
  const { checkout, temp, run, host } = await setup(t);
  const refused = new Error('refused');
  for (const [answer, error] of [[() => Promise.reject(refused), refused], [async () => ({ status: 'failed' }), anInstanceOf(assert.AssertionError, { actual: 'failed', expected: 'running' })]]) {
    const { sources, install } = await pluginSources()(run, temp, checkout);
    await assert.rejects(install(host(answer)), sameAs(error));
    assert.deepEqual(sources, { harness: harnessHashes, package: packageHashes });
  }
});

test('a run that installs from a source neither needs nor names the checkout\'s package', async (t) => {
  const { checkout, temp, daemon, run, host } = await setup(t);
  await writeFile(join(checkout, 'package.json'), 'no manifest');
  await assert.rejects(pluginSources()(run, join(temp, 'local'), checkout), sameAs(anInstanceOf(CommandFailed, { code: 1 })));
  const { sources, install } = await pluginSources(TARGET)(run, temp, checkout);
  const asked = [];
  await install(host(async (...call) => { asked.push(call); return ''; }));
  assert.deepEqual(asked, [['cli', ['plugin', 'install', TARGET.source, '--ref', TARGET.ref, '--json']]]);
  const refused = new Error('refused');
  await assert.rejects(install(host(() => Promise.reject(refused))), sameAs(refused));
  assert.deepEqual(sources, { harness: harnessHashes });
  assert.deepEqual(await readdir(daemon), [], 'nothing is staged');
  await assert.rejects(access(join(temp, 'npm-cache')), { code: 'ENOENT' }, 'npm is not asked');
});

test('a checkout git cannot list is no inventory', async (t) => {
  const { temp, daemon, run } = await setup(t);
  // A broken link to a repository: git looks no further up for one.
  await writeFile(join(daemon, '.git'), 'gitdir: missing\n');
  await assert.rejects(pluginSources(TARGET)(run, temp, daemon), sameAs(anInstanceOf(CommandFailed, { code: GIT_FATAL })));
  await assert.rejects(access(join(temp, 'npm-cache')), { code: 'ENOENT' });
});
