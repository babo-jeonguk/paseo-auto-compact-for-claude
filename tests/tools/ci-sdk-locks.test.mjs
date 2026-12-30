import assert from 'node:assert/strict';
import { test } from 'node:test';
import { copyFile, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SECOND_MS } from '../../shared/units.ts';
import { InstalledTreeDiffers, LanesDisagree, SDK_PACKAGES, checkInstalled, lanes, sdkPins } from '../ci/sdk-locks.mjs';
import { paseoPackages, stablePaseoVersions } from '../simulation/paseo-versions.mjs';
import { cleanupScope } from '../support/scope.ts';

const plugin = fileURLToPath(new URL('../..', import.meta.url));
const LOCKS = 'tests/ci/sdk-locks';
// How long git may take: far more than it takes on a slow CI runner.
const GIT_MS = 15 * SECOND_MS;
// How long the generator may take with a fake npm, for the same reason.
const GENERATE_MS = 40 * SECOND_MS;
const readJson = async path => JSON.parse(await readFile(path, 'utf8'));
const manifest = await readJson(join(plugin, 'package.json'));
const minimum = manifest.devDependencies[SDK_PACKAGES[0]];
const newer = stablePaseoVersions().filter(version => version !== minimum);
const patches = newer.map(version => `${version}.patch`);
const sdk = version => Object.fromEntries(SDK_PACKAGES.map(name => [name, version]));

// The root package files in a folder of the test's, changed by `edit`.
async function rootFiles(scope, edit = () => {}) {
  const folder = await scope.folder('compact-sdk-locks-');
  const files = { manifest: await readJson(join(plugin, 'package.json')), lock: await readJson(join(plugin, 'package-lock.json')) };
  edit(files);
  await writeFile(join(folder, 'package.json'), `${JSON.stringify(files.manifest, null, 2)}\n`);
  await writeFile(join(folder, 'package-lock.json'), `${JSON.stringify(files.lock, null, 2)}\n`);
  const current = async () => ({ manifest: await readJson(join(folder, 'package.json')), lock: await readJson(join(folder, 'package-lock.json')) });
  // Applies a patch from the locks folder under `from`, forwards or back.
  const apply = (from, patch, ...options) => scope.run('git',
    ['-c', 'core.autocrlf=false', 'apply', ...options, '--', join(from, LOCKS, patch)], { cwd: folder, timeout: GIT_MS });
  return { folder, files, current, apply };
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
      const { files, current, apply } = await rootFiles(cleanupScope(t), edit);
      const version = patch.replace(/\.patch$/, '');
      await apply(plugin, patch);
      const { manifest: locked, lock } = await current();
      assert.deepEqual(locked, { ...files.manifest, devDependencies: { ...files.manifest.devDependencies, ...sdk(version) } });
      assert.deepEqual(lock.packages[''].devDependencies, locked.devDependencies);
      for (const name of SDK_PACKAGES) assert.equal(lock.packages[`node_modules/${name}`].version, version);
      assert.deepEqual(lock.packages['node_modules/eslint'], files.lock.packages['node_modules/eslint']);
      assert.equal(lock.version, files.lock.version);
    });

test('a patch made for another minimum SDK is refused and changes nothing', async (t) => {
  const { files, current, apply } = await rootFiles(cleanupScope(t), ({ manifest: root, lock }) => {
    for (const name of SDK_PACKAGES) root.devDependencies[name] = lock.packages[''].devDependencies[name] = `${minimum}9`;
  });
  for (const patch of patches) await assert.rejects(apply(plugin, patch), { code: 1 });
  assert.deepEqual(await current(), files);
});

const pins = { versions: ['0.9.0', '0.10.1', '0.16.2'], minimum: '0.9.0', newer: ['0.10.1', '0.16.2'] };

test('the lanes run every stable version on Linux and Windows and only the newest on macOS', () => {
  const platforms = { 'ubuntu-latest': 'linux', 'windows-latest': 'win32', 'macos-latest': 'darwin' };
  const lane = (os, version, patch) => ({ os, platform: platforms[os], 'paseo-sdk': version, newest: version === '0.16.2', weekly: false, patch });
  // The newest by number, wherever it is listed.
  assert.deepEqual(lanes({ ...pins, versions: ['0.9.0', '0.16.2', '0.10.1'] }, ['0.16.2.patch', '0.10.1.patch'], 'pr'), [
    lane('ubuntu-latest', '0.9.0', ''), lane('windows-latest', '0.9.0', ''),
    lane('ubuntu-latest', '0.16.2', 'tests/ci/sdk-locks/0.16.2.patch'), lane('windows-latest', '0.16.2', 'tests/ci/sdk-locks/0.16.2.patch'),
    lane('ubuntu-latest', '0.10.1', 'tests/ci/sdk-locks/0.10.1.patch'), lane('windows-latest', '0.10.1', 'tests/ci/sdk-locks/0.10.1.patch'),
    lane('macos-latest', '0.16.2', 'tests/ci/sdk-locks/0.16.2.patch'),
  ]);
});

test('the weekly profile runs the same lanes and marks Linux with the oldest and newest version', () => {
  // The root SDK is neither end, and the versions are listed out of order.
  const found = { versions: ['0.16.2', '0.9.0', '0.10.1'], minimum: '0.10.1', newer: ['0.16.2', '0.9.0'] };
  const files = ['0.9.0.patch', '0.16.2.patch'];
  const weekly = lanes(found, files, 'weekly');
  assert.deepEqual(weekly.map(lane => ({ ...lane, weekly: false })), lanes(found, files, 'pr'));
  assert.deepEqual(weekly.filter(lane => lane.weekly).map(lane => [lane.os, lane['paseo-sdk']]),
    [['ubuntu-latest', '0.16.2'], ['ubuntu-latest', '0.9.0']]);
});

// The items an error's problems name, in order.
const naming = (type, field, items) => error => {
  assert.ok(error instanceof type, String(error));
  assert.deepEqual(error.problems.map(problem => problem[field]), items);
  return true;
};

test('a missing patch, one of a version no longer tested and a file that is no patch are each named', () => {
  assert.throws(() => lanes(pins, ['0.16.2.patch', '0.8.0.patch', 'notes.patch'], 'pr'),
    naming(LanesDisagree, 'item', ['0.10.1.patch', '0.8.0.patch', 'notes.patch']));
});

test('the committed pins, simulation packages, root SDK and patches agree', async () => {
  const aliases = (await readJson(join(plugin, 'tests/simulation/package.json'))).dependencies;
  const found = sdkPins({ packages: paseoPackages, aliases, devDependencies: manifest.devDependencies });
  assert.deepEqual(found.versions, stablePaseoVersions());
  lanes(found, await readdir(join(plugin, LOCKS)), 'pr');
});

const packages = new Map([['0.16.2', 'cli-a'], ['0.17.0-beta.1', 'cli-b'], ['0.17.6', 'cli-c']]);
const aliases = { 'cli-a': 'npm:@getpaseo/cli@0.16.2', 'cli-b': 'npm:@getpaseo/cli@0.17.0-beta.1', 'cli-c': 'npm:@getpaseo/cli@0.17.6', other: '1.0.0' };
test('a prerelease pin gets no lane', () => {
  assert.deepEqual(sdkPins({ packages, aliases, devDependencies: sdk('0.16.2') }),
    { versions: ['0.16.2', '0.17.6'], minimum: '0.16.2', newer: ['0.17.6'] });
});

for (const [name, change, items] of [
  ['an alias of another version', { aliases: { ...aliases, 'cli-c': 'npm:@getpaseo/cli@0.17.5' } },
    ['cli-c npm:@getpaseo/cli@0.17.6', 'cli-c npm:@getpaseo/cli@0.17.5']],
  ['a simulation package without a pin', { aliases: { ...aliases, 'cli-d': 'npm:@getpaseo/cli@0.18.0' } }, ['cli-d npm:@getpaseo/cli@0.18.0']],
  ['a pinned range', { packages: new Map([...packages, ['0.18.x', 'cli-d']]), aliases: { ...aliases, 'cli-d': 'npm:@getpaseo/cli@0.18.x' } }, ['0.18.x']],
  ['SDK packages of two versions', { devDependencies: { ...sdk('0.16.2'), '@getpaseo/plugin': '0.17.6' } }, ['@getpaseo/plugin']],
  ['an SDK range', { devDependencies: sdk('^0.16.2') }, SDK_PACKAGES],
  ['a prerelease SDK', { devDependencies: sdk('0.17.0-beta.1') }, SDK_PACKAGES],
])
  test(`the pins are refused with ${name}, naming it`, () => {
    assert.throws(() => sdkPins({ packages, aliases, devDependencies: sdk('0.16.2'), ...change }), naming(LanesDisagree, 'item', items));
  });

// A lock and what `npm query` reports of its installed packages.
function installedTree() {
  const names = [...SDK_PACKAGES, '@getpaseo/relay', 'react', 'zod', 'eslint', 'typescript', 'typescript-eslint'];
  const lock = { packages: { '': {}, ...Object.fromEntries(names.map(name => [`node_modules/${name}`, { version: '0.17.6' }])),
    'node_modules/fsevents': { version: '2.3.3', optional: true } } };
  const inventory = [{ name: 'plugin', version: '1.0.0', location: '' },
    ...names.map(name => ({ name, version: '0.17.6', location: `node_modules/${name}` }))];
  return { lock, inventory };
}

test('an installed tree passes without the optional packages of another platform', () => {
  const { lock, inventory } = installedTree();
  const reported = checkInstalled('0.17.6', lock, inventory);
  for (const name of ['@getpaseo/client', 'zod', 'eslint']) assert.ok(reported.includes(`${name}@0.17.6`), name);
});

for (const [name, change, location] of [
  ['a package at another version', tree => { tree.inventory.at(-1).version = '0.17.7'; }, 'node_modules/typescript-eslint'],
  ['a package the lock does not hold', tree => { tree.inventory.push({ name: 'extra', version: '1.0.0', location: 'node_modules/extra' }); }, 'node_modules/extra'],
  ['a second zod', tree => {
    tree.lock.packages['node_modules/eslint/node_modules/zod'] = { version: '3.0.0' };
    tree.inventory.push({ name: 'zod', version: '3.0.0', location: 'node_modules/eslint/node_modules/zod' });
  }, 'node_modules/eslint/node_modules/zod'],
  ['no react', tree => { tree.inventory = tree.inventory.filter(item => item.name !== 'react'); }, 'node_modules/react'],
  ['no eslint', tree => { tree.inventory = tree.inventory.filter(item => item.name !== 'eslint'); }, 'node_modules/eslint'],
])
  test(`an installed tree with ${name} is refused, naming it`, () => {
    const tree = installedTree();
    change(tree);
    assert.throws(() => checkInstalled('0.17.6', tree.lock, tree.inventory), naming(InstalledTreeDiffers, 'location', [location]));
  });

test('the lock of another SDK is refused even when it is installed as locked', () => {
  const { lock, inventory } = installedTree();
  assert.throws(() => checkInstalled('0.18.2', lock, inventory),
    naming(InstalledTreeDiffers, 'location', SDK_PACKAGES.map(name => `node_modules/${name}`)));
});

// The generator's own command in a copy of the files it reads, with a fake
// npm, so nothing reaches the registry. The locks folder starts with a lock of
// a version no longer tested, the first needed one and two files that are no lock.
async function generatorFixture(scope, edit) {
  const root = await rootFiles(scope, edit);
  const { folder } = root;
  for (const path of ['tests/ci/sdk-locks.mjs', 'tests/simulation/paseo-versions.mjs', 'tests/simulation/package.json', 'shared/units.ts', 'shared/wait-all.ts',
    'scripts/npm-env.ts']) {
    await mkdir(dirname(join(folder, path)), { recursive: true });
    await copyFile(join(plugin, path), join(folder, path));
  }
  await mkdir(join(folder, LOCKS));
  const present = { '0.1.0.patch': 'old\n', [patches[0]]: 'stale\n', 'notes.patch': 'a note\n', 'README.md': 'a text\n' };
  for (const [name, text] of Object.entries(present)) await writeFile(join(folder, LOCKS, name), text);
  const locks = async () => {
    const names = (await readdir(join(folder, LOCKS))).sort();
    const texts = [];
    for (const name of names) texts.push([name, await readFile(join(folder, LOCKS, name), 'utf8')]);
    return Object.fromEntries(texts);
  };
  const run = () => scope.run(process.execPath, [join(folder, 'tests/ci/sdk-locks.mjs'), 'generate'], { cwd: folder, timeout: GENERATE_MS,
    env: { ...process.env, npm_config_allow_scripts: 'esbuild', npm_config_registry: 'https://registry.test',
      npm_execpath: fileURLToPath(new URL('../support/fake-lock-npm.mjs', import.meta.url)) } });
  return { ...root, present, locks, run };
}

test('generating writes an applicable patch per newer version, drops outdated ones and keeps every other file', async (t) => {
  const { folder, files, current, apply, present, locks, run } = await generatorFixture(cleanupScope(t));
  await run();
  assert.deepEqual(await current(), files);
  const written = await locks();
  assert.deepEqual(Object.keys(written), [...patches, 'README.md', 'notes.patch'].sort());
  for (const name of ['README.md', 'notes.patch']) assert.equal(written[name], present[name]);
  for (const version of newer) {
    await apply(folder, `${version}.patch`);
    const { manifest: locked, lock } = await current();
    for (const name of SDK_PACKAGES) {
      assert.equal(locked.devDependencies[name], version);
      assert.equal(lock.packages[`node_modules/${name}`].version, version);
    }
    await apply(folder, `${version}.patch`, '--reverse');
  }
  assert.deepEqual(await current(), files);
});

test('generating changes no file when npm changes another package of one version\'s manifest', async (t) => {
  const { files, current, present, locks, run } = await generatorFixture(cleanupScope(t),
    ({ manifest: root }) => { root.fakeNpmAlsoPins = { [newer.at(-1)]: { tsx: '99.0.0' } }; });
  await assert.rejects(run(), { code: 1 });
  assert.deepEqual(await locks(), present);
  assert.deepEqual(await current(), files);
});
