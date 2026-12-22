import assert from 'node:assert/strict';
import { test } from 'node:test';
import { copyFile, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SECOND_MS } from '../shared/units.ts';
import { InstalledTreeDiffers, LanesDisagree, ManifestChanged, SDK_PACKAGES, checkInstalled, generate, lanes, sdkPins } from './ci/sdk-locks.mjs';
import { paseoPackages, stablePaseoVersions } from './simulation/paseo-versions.mjs';
import { cleanupScope } from './support/scope.ts';

const plugin = fileURLToPath(new URL('..', import.meta.url));
const LOCKS = 'tests/ci/sdk-locks';
// How long git may take: far more than it takes on a slow CI runner.
const GIT_MS = 15 * SECOND_MS;
const readJson = async path => JSON.parse(await readFile(path, 'utf8'));
const manifest = await readJson(join(plugin, 'package.json'));
const patches = await readdir(join(plugin, LOCKS));

// The root package files in a folder of the test's, changed by `edit`.
async function rootFiles(scope, edit = () => {}) {
  const folder = await scope.folder('compact-sdk-locks-');
  const files = { manifest: await readJson(join(plugin, 'package.json')), lock: await readJson(join(plugin, 'package-lock.json')) };
  edit(files);
  await writeFile(join(folder, 'package.json'), `${JSON.stringify(files.manifest, null, 2)}\n`);
  await writeFile(join(folder, 'package-lock.json'), `${JSON.stringify(files.lock, null, 2)}\n`);
  const apply = patch => scope.run('git', ['-c', 'core.autocrlf=false', 'apply', '--', join(plugin, LOCKS, patch)], { cwd: folder, timeout: GIT_MS });
  return { folder, files, apply };
}

// The edits every root package sees between two SDK changes.
const laterEdits = [
  ['the commit as it is', () => {}],
  ['a release', ({ manifest: root, lock }) => { root.version = lock.version = lock.packages[''].version = '99.0.0'; }],
  ['a lint upgrade', ({ manifest: root, lock }) => {
    root.devDependencies.eslint = lock.packages[''].devDependencies.eslint = '^99.0.0';
    lock.packages['node_modules/eslint'].version = '99.0.0';
  }],
];
for (const patch of patches)
  for (const [name, edit] of laterEdits)
    test(`${patch} turns the root package into its SDK's lock and keeps the rest: ${name}`, async (t) => {
      const { folder, files, apply } = await rootFiles(cleanupScope(t), edit);
      const version = patch.replace(/\.patch$/, '');
      await apply(patch);
      const locked = await readJson(join(folder, 'package.json'));
      const lock = await readJson(join(folder, 'package-lock.json'));
      const pinned = Object.fromEntries(SDK_PACKAGES.map(name => [name, version]));
      assert.deepEqual(locked, { ...files.manifest, devDependencies: { ...files.manifest.devDependencies, ...pinned } });
      assert.deepEqual(lock.packages[''].devDependencies, locked.devDependencies);
      for (const name of SDK_PACKAGES) assert.equal(lock.packages[`node_modules/${name}`].version, version);
      assert.deepEqual(lock.packages['node_modules/eslint'], files.lock.packages['node_modules/eslint']);
      assert.equal(lock.version, files.lock.version);
    });

test('a patch made for another minimum SDK is refused and changes nothing', async (t) => {
  const { folder, files, apply } = await rootFiles(cleanupScope(t), ({ manifest: root, lock }) => {
    for (const name of SDK_PACKAGES) root.devDependencies[name] = lock.packages[''].devDependencies[name] = '0.16.3';
  });
  for (const patch of patches) await assert.rejects(apply(patch), { code: 1 });
  assert.deepEqual(await readJson(join(folder, 'package-lock.json')), files.lock);
});

const pins = { versions: ['0.9.0', '0.10.1', '0.16.2'], minimum: '0.9.0', newer: ['0.10.1', '0.16.2'] };

test('the lanes run every stable version on Linux and Windows and only the newest on macOS', () => {
  const lane = (os, version, patch) => ({ os, 'paseo-sdk': version, patch });
  // The newest by number, wherever it is listed.
  assert.deepEqual(lanes({ ...pins, versions: ['0.9.0', '0.16.2', '0.10.1'] }, ['0.16.2.patch', '0.10.1.patch']), [
    lane('ubuntu-latest', '0.9.0', ''), lane('windows-latest', '0.9.0', ''),
    lane('ubuntu-latest', '0.16.2', 'tests/ci/sdk-locks/0.16.2.patch'), lane('windows-latest', '0.16.2', 'tests/ci/sdk-locks/0.16.2.patch'),
    lane('ubuntu-latest', '0.10.1', 'tests/ci/sdk-locks/0.10.1.patch'), lane('windows-latest', '0.10.1', 'tests/ci/sdk-locks/0.10.1.patch'),
    lane('macos-latest', '0.16.2', 'tests/ci/sdk-locks/0.16.2.patch'),
  ]);
});

test('a missing patch and one of a version no longer tested are both named', () => {
  assert.throws(() => lanes(pins, ['0.16.2.patch', '0.8.0.patch']), error => error instanceof LanesDisagree
    && error.problems.length === 2 && error.problems[0].includes('0.10.1.patch') && error.problems[1].includes('0.8.0.patch'));
});

test('the committed pins, simulation packages, root SDK and patches agree', async () => {
  const aliases = (await readJson(join(plugin, 'tests/simulation/package.json'))).dependencies;
  const found = sdkPins({ packages: paseoPackages, aliases, devDependencies: manifest.devDependencies });
  assert.deepEqual(found.versions, stablePaseoVersions());
  lanes(found, patches);
});

const packages = new Map([['0.16.2', 'cli-a'], ['0.17.0-beta.1', 'cli-b'], ['0.17.6', 'cli-c']]);
const aliases = { 'cli-a': 'npm:@getpaseo/cli@0.16.2', 'cli-b': 'npm:@getpaseo/cli@0.17.0-beta.1', 'cli-c': 'npm:@getpaseo/cli@0.17.6', other: '1.0.0' };
const sdk = version => Object.fromEntries(SDK_PACKAGES.map(name => [name, version]));

test('a prerelease pin gets no lane', () => {
  assert.deepEqual(sdkPins({ packages, aliases, devDependencies: sdk('0.16.2') }),
    { versions: ['0.16.2', '0.17.6'], minimum: '0.16.2', newer: ['0.17.6'] });
});

for (const [name, change] of [
  ['an alias of another version', { aliases: { ...aliases, 'cli-c': 'npm:@getpaseo/cli@0.17.5' } }],
  ['a simulation package without a pin', { aliases: { ...aliases, 'cli-d': 'npm:@getpaseo/cli@0.18.0' } }],
  ['SDK packages of two versions', { devDependencies: { ...sdk('0.16.2'), '@getpaseo/plugin': '0.17.6' } }],
  ['an SDK range', { devDependencies: sdk('^0.16.2') }],
  ['a prerelease SDK', { devDependencies: sdk('0.17.0-beta.1') }],
])
  test(`the pins are refused with ${name}`, () => {
    assert.throws(() => sdkPins({ packages, aliases, devDependencies: sdk('0.16.2'), ...change }), LanesDisagree);
  });

// A lock and what `npm query` reports of its installed packages.
function installedTree() {
  const names = [...SDK_PACKAGES, '@getpaseo/relay', 'react', 'zod', 'eslint'];
  const lock = { packages: { '': {}, ...Object.fromEntries(names.map(name => [`node_modules/${name}`, { version: '0.17.6' }])),
    'node_modules/fsevents': { version: '2.3.3', optional: true } } };
  const inventory = [{ name: 'plugin', version: '1.0.0', location: '' },
    ...names.map(name => ({ name, version: '0.17.6', location: `node_modules/${name}` }))];
  return { lock, inventory };
}

test('an installed tree passes without the optional packages of another platform', () => {
  const { lock, inventory } = installedTree();
  assert.ok(checkInstalled('0.17.6', lock, inventory).includes('@getpaseo/client@0.17.6'));
});

for (const [name, change, location] of [
  ['a package at another version', tree => { tree.inventory.at(-1).version = '0.17.7'; }, 'node_modules/eslint'],
  ['a package the lock does not hold', tree => { tree.inventory.push({ name: 'extra', version: '1.0.0', location: 'node_modules/extra' }); }, 'node_modules/extra'],
  ['a second zod', tree => {
    tree.lock.packages['node_modules/eslint/node_modules/zod'] = { version: '3.0.0' };
    tree.inventory.push({ name: 'zod', version: '3.0.0', location: 'node_modules/eslint/node_modules/zod' });
  }, 'node_modules/eslint/node_modules/zod'],
  ['no react', tree => { tree.inventory = tree.inventory.filter(item => item.name !== 'react'); }, 'node_modules/react'],
])
  test(`an installed tree with ${name} is refused, naming it`, () => {
    const tree = installedTree();
    change(tree);
    assert.throws(() => checkInstalled('0.17.6', tree.lock, tree.inventory),
      error => error instanceof InstalledTreeDiffers && error.problems.length === 1 && error.problems[0].includes(location));
  });

test('the lock of another SDK is refused even when it is installed as locked', () => {
  const { lock, inventory } = installedTree();
  assert.throws(() => checkInstalled('0.18.2', lock, inventory),
    error => error instanceof InstalledTreeDiffers && error.problems.length === SDK_PACKAGES.length);
});

// The plugin's own pins with a fake npm, so nothing reaches the registry.
async function generatorFixture(scope, edit) {
  const { folder } = await rootFiles(scope, edit);
  await mkdir(join(folder, LOCKS), { recursive: true });
  await mkdir(join(folder, 'tests/simulation'));
  await copyFile(join(plugin, 'tests/simulation/package.json'), join(folder, 'tests/simulation/package.json'));
  await writeFile(join(folder, LOCKS, '0.1.0.patch'), 'of a version no longer tested\n');
  return { folder, run: () => generate(folder, fileURLToPath(new URL('./support/fake-lock-npm.mjs', import.meta.url))) };
}

test('generating writes one applicable patch per newer version, drops the others and keeps the root files', async (t) => {
  const scope = cleanupScope(t);
  const { folder, run } = await generatorFixture(scope);
  const before = await readFile(join(folder, 'package-lock.json'), 'utf8');
  const written = await run();
  assert.deepEqual(written, stablePaseoVersions().slice(1).map(version => `${version}.patch`));
  assert.deepEqual((await readdir(join(folder, LOCKS))).sort(), [...written].sort());
  assert.equal(await readFile(join(folder, 'package-lock.json'), 'utf8'), before);
  const [first] = written;
  await scope.run('git', ['-c', 'core.autocrlf=false', 'apply', '--', join(folder, LOCKS, first)], { cwd: folder, timeout: GIT_MS });
  assert.equal(`${(await readJson(join(folder, 'package.json'))).devDependencies['@getpaseo/client']}.patch`, first);
});

test('generating writes nothing when npm changes another package of the manifest', async (t) => {
  const { folder, run } = await generatorFixture(cleanupScope(t), ({ manifest: root }) => { root.fakeNpmAlsoPins = { tsx: '99.0.0' }; });
  await assert.rejects(run(), error => error instanceof AggregateError && error.errors.every(cause => cause instanceof ManifestChanged));
  assert.deepEqual(await readdir(join(folder, LOCKS)), ['0.1.0.patch']);
});
