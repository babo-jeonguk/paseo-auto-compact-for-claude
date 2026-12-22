// What the fast check's lanes install. The root package pins the minimum
// Paseo SDK; every newer stable pin has a committed patch in
// tests/ci/sdk-locks/ that turns the root package.json and package-lock.json
// into that SDK's own complete lock. A lane applies its patch and runs
// `npm ci` once, so what it installs depends on the commit alone
// (docs/testing.md "Updating pins").
//
//   matrix                          prints the Check workflow's lanes as job outputs
//   installed <version> <inventory> checks `npm query '*' --json` against the lock in place
//   generate                        rewrites the patches from the root package files
//
// `matrix` runs before any package is installed, so this file imports none.
import { execFile } from 'node:child_process';
import { copyFile, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual, promisify } from 'node:util';
import { MINUTE_MS, SECOND_MS } from '../../shared/units.ts';
import { waitAll } from '../../shared/wait-all.ts';
import { paseoPackages, stableVersions } from '../simulation/paseo-versions.mjs';

const plugin = fileURLToPath(new URL('../..', import.meta.url));
const LOCKS = 'tests/ci/sdk-locks';
const PATCH = '.patch';
const INPUTS = ['package.json', 'package-lock.json'];
export const SDK_PACKAGES = ['@getpaseo/client', '@getpaseo/plugin', '@getpaseo/protocol'];
// The product, its tests and the SDK share these, so a lane has one copy of each.
const SINGLE = [...SDK_PACKAGES, '@getpaseo/relay', 'react', 'zod'];
// Printed as evidence of the tools every lane has in common.
const TOOLS = ['eslint', 'typescript', 'typescript-eslint'];
// How long resolving one lock may take: far more than it takes on a slow connection.
const RESOLVE_MS = 5 * MINUTE_MS;
const GIT_MS = 30 * SECOND_MS;
const OUTPUT_BYTES = 16 * 1024 * 1024;

// The files that decide the lanes disagree; `problems` lists each disagreement.
export class LanesDisagree extends Error {
  name = 'LanesDisagree';
  constructor(problems) {
    super(`The Paseo pins and the SDK locks disagree:\n${problems.join('\n')}`);
    this.problems = problems;
  }
}

// What npm installed is not what the lock holds; `problems` lists each difference.
export class InstalledTreeDiffers extends Error {
  name = 'InstalledTreeDiffers';
  constructor(problems) {
    super(`The installed packages differ from the lock:\n${problems.join('\n')}`);
    this.problems = problems;
  }
}

// Resolving the SDK changed the manifest beyond its three packages.
export class ManifestChanged extends Error {
  name = 'ManifestChanged';
  constructor(version) {
    super(`Locking Paseo SDK ${version} changed package.json beyond the SDK packages`);
    this.version = version;
  }
}

const readJson = async path => JSON.parse(await readFile(path, 'utf8'));
const difference = (left, right) => [...left].filter(item => !right.has(item));

// The SDK the root package pins, and the stable pins that need a patch. All
// arguments are what the files hold: the version-to-alias map, the simulation
// package's dependencies and the root package's devDependencies.
export function sdkPins({ packages, aliases, devDependencies }) {
  const problems = [];
  const expected = new Set([...packages].map(([version, alias]) => `${alias} npm:@getpaseo/cli@${version}`));
  const declared = new Set(Object.entries(aliases).filter(([, spec]) => spec.startsWith('npm:@getpaseo/cli@'))
    .map(entry => entry.join(' ')));
  for (const pin of difference(expected, declared)) problems.push(`tests/simulation/package.json lacks ${pin}`);
  for (const pin of difference(declared, expected)) problems.push(`tests/simulation/paseo-versions.mjs lacks ${pin}`);
  const versions = stableVersions(packages.keys());
  const roots = new Set(SDK_PACKAGES.map(name => devDependencies[name]));
  const [minimum] = roots;
  if (roots.size !== 1 || !versions.includes(minimum))
    problems.push(`package.json must pin ${SDK_PACKAGES.join(', ')} to one stable tested version, not ${[...roots].join(', ')}`);
  if (problems.length) throw new LanesDisagree(problems);
  return { versions, minimum, newer: versions.filter(version => version !== minimum) };
}

// The Check workflow's lanes: every stable pin on Linux and Windows, and the
// newest on macOS too, since GitHub often has no macOS runner for a job per
// version. `patches` are the file names in tests/ci/sdk-locks/.
export function lanes(pins, patches) {
  const needed = new Set(pins.newer.map(version => version + PATCH));
  const present = new Set(patches);
  const problems = [...difference(needed, present).map(name => `${LOCKS}/${name} is missing: run npm run sdk-locks:generate`),
    ...difference(present, needed).map(name => `${LOCKS}/${name} belongs to no tested version: run npm run sdk-locks:generate`)];
  if (problems.length) throw new LanesDisagree(problems);
  const newest = [...pins.versions].sort(new Intl.Collator('en', { numeric: true }).compare).at(-1);
  const lane = (os, version) => ({ os, 'paseo-sdk': version, patch: version === pins.minimum ? '' : `${LOCKS}/${version}${PATCH}` });
  return [...pins.versions.flatMap(version => [lane('ubuntu-latest', version), lane('windows-latest', version)]),
    lane('macos-latest', newest)];
}

// Checks that every package npm installed is the locked one, and that the
// packages a lane must have once are there once, the SDK's at `version`.
// Optional packages of another platform are in the lock and not installed.
// Returns the versions worth reading in the job log.
export function checkInstalled(version, lock, inventory) {
  const installed = inventory.filter(({ location }) => location !== '');
  const problems = installed.filter(item => lock.packages[item.location]?.version !== item.version)
    .map(({ location, version: actual }) => `${location}: locked ${lock.packages[location]?.version ?? 'nowhere'}, installed ${actual}`);
  for (const name of SINGLE) {
    const copies = installed.filter(item => item.name === name);
    if (copies.length !== 1 || copies[0].location !== `node_modules/${name}`)
      problems.push(`${name}: expected one copy at node_modules/${name}, found ${copies.map(copy => copy.location).join(', ') || 'none'}`);
    else if (SDK_PACKAGES.includes(name) && copies[0].version !== version)
      problems.push(`${name}: expected ${version}, installed ${copies[0].version}`);
  }
  if (problems.length) throw new InstalledTreeDiffers(problems);
  return [...SINGLE, ...TOOLS].map(name => `${name}@${lock.packages[`node_modules/${name}`]?.version ?? 'none'}`);
}

const readPins = async root => sdkPins({
  packages: paseoPackages,
  aliases: (await readJson(join(root, 'tests/simulation/package.json'))).dependencies,
  devDependencies: (await readJson(join(root, 'package.json'))).devDependencies,
});
const patchNames = async root => (await readdir(join(root, LOCKS))).filter(name => name.endsWith(PATCH));

// One newer SDK's patch: npm resolves the lock in a folder of its own, from
// the root package files and nothing installed, and git writes the difference.
async function resolvePatch(root, npm, version) {
  const folder = await mkdtemp(join(tmpdir(), 'compact-sdk-lock-'));
  try {
    const run = async (command, args, timeout) =>
      (await promisify(execFile)(command, args, { cwd: folder, timeout, maxBuffer: OUTPUT_BYTES, windowsHide: true })).stdout;
    const git = (...args) => run('git', ['-c', 'core.autocrlf=false', ...args], GIT_MS);
    for (const name of INPUTS) await copyFile(join(root, name), join(folder, name));
    await git('init', '-q');
    await git('add', '-f', '--', ...INPUTS);
    const expected = await readJson(join(folder, 'package.json'));
    await run(process.execPath, [npm, 'install', '--package-lock-only', '--save-dev', '--save-exact', '--ignore-scripts', '--no-audit',
      '--no-fund', ...SDK_PACKAGES.map(name => `${name}@${version}`)], RESOLVE_MS);
    for (const name of SDK_PACKAGES) expected.devDependencies[name] = version;
    if (!isDeepStrictEqual(await readJson(join(folder, 'package.json')), expected)) throw new ManifestChanged(version);
    // One line of context: with more, the plugin's own version, two lines
    // above the SDK packages in the lock, would make every release rewrite
    // every patch.
    return await git('diff', '--unified=1', '--no-ext-diff', '--no-color', '--no-renames', '--full-index', '--diff-algorithm=myers',
      '--src-prefix=a/', '--dst-prefix=b/', '--', ...INPUTS);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

// Rewrites the patches under `root` once every one of them is resolved, and
// removes those of versions no longer tested.
export async function generate(root, npm) {
  const { newer } = await readPins(root);
  const patches = await waitAll(newer.map(async version => [version + PATCH, await resolvePatch(root, npm, version)]));
  const kept = new Map(patches);
  for (const [name, patch] of kept) await writeFile(join(root, LOCKS, name), patch);
  for (const name of await patchNames(root)) if (!kept.has(name)) await rm(join(root, LOCKS, name));
  return [...kept.keys()];
}

const commands = {
  async matrix() {
    const pins = await readPins(plugin);
    console.log(`versions=${JSON.stringify(pins.versions)}`);
    console.log(`checks=${JSON.stringify({ include: lanes(pins, await patchNames(plugin)) })}`);
  },
  async installed(version, inventory) {
    const found = checkInstalled(version, await readJson(join(plugin, 'package-lock.json')), await readJson(inventory));
    console.log(`Paseo SDK ${version} on ${process.platform}: every installed package is the locked one\n${found.join('\n')}`);
  },
  async generate() {
    const { npm_execpath: npm } = process.env;
    if (npm === undefined) throw new TypeError('Run through npm run sdk-locks:generate');
    console.log((await generate(plugin, npm)).map(name => `${LOCKS}/${name}`).join('\n'));
  },
};
const USAGE = 'usage: node tests/ci/sdk-locks.mjs matrix | installed <version> <inventory.json> | generate';
if (import.meta.main) {
  const [name, ...args] = process.argv.slice(2);
  if (!Object.hasOwn(commands, name ?? '') || args.length !== commands[name].length) {
    console.error(USAGE);
    process.exitCode = 2;
  } else await commands[name](...args);
}
