// What the fast check's lanes install. The root package pins the minimum
// Paseo SDK; every newer stable pin has a committed patch in
// tests/ci/sdk-locks/ that turns the root package.json and package-lock.json
// into that SDK's own complete lock. A lane applies its patch and runs
// `npm ci` once, so what it installs depends on the commit alone
// (docs/testing.md "Updating pins").
//
//   matrix <pr|weekly>              prints the Check workflow's lanes as a job output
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
import { npmInstallEnv } from '../../scripts/npm-env.ts';
import { compareStableVersions, isExactStableVersion, paseoPackages, stableVersions } from '../simulation/paseo-versions.mjs';

const plugin = fileURLToPath(new URL('../..', import.meta.url));
const LOCKS = 'tests/ci/sdk-locks';
const PATCH = '.patch';
const PROFILES = ['pr', 'weekly'];
const INPUTS = ['package.json', 'package-lock.json'];
export const SDK_PACKAGES = ['@getpaseo/client', '@getpaseo/plugin', '@getpaseo/protocol'];
// The product, its tests and the SDK share these, so a lane has one copy of each.
const SINGLE = [...SDK_PACKAGES, '@getpaseo/relay', 'react', 'zod'];
// The tools the check itself runs, the same in every lane.
const TOOLS = ['eslint', 'typescript', 'typescript-eslint'];
// How long resolving one lock may take: far more than it takes on a slow connection.
const RESOLVE_MS = 5 * MINUTE_MS;
// Git only reads and compares two small files here; the bound ends a hung one.
const GIT_MS = 30 * SECOND_MS;
const OUTPUT_BYTES = 16 * 1024 * 1024;

// The files that decide the lanes disagree. Each of `problems` names the
// `file` to change, the `item` in it and what is `wrong`.
export class LanesDisagree extends Error {
  name = 'LanesDisagree';
  constructor(problems) {
    super(`The Paseo pins and the SDK locks disagree:\n${problems.map(({ file, item, wrong }) => `${file}: ${item} ${wrong}`).join('\n')}`);
    this.problems = problems;
  }
}

// What npm installed is not what the lane needs. Each of `problems` holds a
// `location` with the version `expected` and `installed` there, null for none.
export class InstalledTreeDiffers extends Error {
  name = 'InstalledTreeDiffers';
  constructor(problems) {
    super(`The installed packages differ from the lock:\n${problems.map(({ location, expected, installed }) =>
      `${location}: expected ${expected ?? 'nothing'}, installed ${installed ?? 'nothing'}`).join('\n')}`);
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
// Whether a file in the locks folder is one `generate` wrote for some version.
const isLock = name => name.endsWith(PATCH) && isExactStableVersion(name.slice(0, -PATCH.length));
const difference = (left, right) => [...left].filter(item => !right.has(item));

// The SDK the root package pins, and the stable pins that need a patch. All
// arguments are what the files hold: the version-to-alias map, the simulation
// package's dependencies and the root package's devDependencies.
export function sdkPins({ packages, aliases, devDependencies }) {
  const problems = [];
  const expected = new Set([...packages].map(([version, alias]) => `${alias} npm:@getpaseo/cli@${version}`));
  const declared = new Set(Object.entries(aliases).filter(([, spec]) => spec.startsWith('npm:@getpaseo/cli@'))
    .map(entry => entry.join(' ')));
  for (const item of difference(expected, declared)) problems.push({ file: 'tests/simulation/package.json', item, wrong: 'is missing' });
  for (const item of difference(declared, expected)) problems.push({ file: 'tests/simulation/paseo-versions.mjs', item, wrong: 'is missing' });
  const versions = stableVersions(packages.keys());
  for (const item of versions) if (!isExactStableVersion(item)) problems.push({ file: 'tests/simulation/paseo-versions.mjs', item, wrong: 'is not an exact version' });
  const minimum = devDependencies[SDK_PACKAGES[0]];
  for (const item of SDK_PACKAGES) if (devDependencies[item] !== minimum || !versions.includes(minimum))
    problems.push({ file: 'package.json', item, wrong: `is pinned to ${devDependencies[item]}: the SDK packages share one stable tested version` });
  if (problems.length) throw new LanesDisagree(problems);
  return { versions, minimum, newer: versions.filter(version => version !== minimum) };
}

// The Check workflow's lanes: every stable pin on Linux and Windows, and the
// newest on macOS too, since GitHub often has no macOS runner for a job per
// version. The `newest` lanes also run what no SDK version changes and build
// the bundles of every pin. In the weekly profile the `weekly` lanes, Linux with
// the oldest and newest pins, also run the suites a pull request does not.
// `files` are the names in tests/ci/sdk-locks/, which holds patches only.
export function lanes(pins, files, profile) {
  const needed = new Set(pins.newer.map(version => version + PATCH));
  const present = new Set(files);
  const problems = [...difference(needed, present).map(item => ({ file: LOCKS, item, wrong: 'is missing: run npm run sdk-locks:generate' })),
    ...difference(present, needed).map(item => ({ file: LOCKS, item, wrong: isLock(item)
      ? 'is of no tested version: run npm run sdk-locks:generate' : 'is no SDK lock: move it elsewhere' }))];
  if (problems.length) throw new LanesDisagree(problems);
  const sorted = [...pins.versions].sort(compareStableVersions);
  const oldest = sorted[0], newest = sorted.at(-1);
  const lane = (os, platform, version) => ({ os, platform, 'paseo-sdk': version, newest: version === newest,
    weekly: profile === 'weekly' && platform === 'linux' && [oldest, newest].includes(version), patch: version === pins.minimum ? '' : `${LOCKS}/${version}${PATCH}` });
  return [...pins.versions.flatMap(version => [lane('ubuntu-latest', 'linux', version), lane('windows-latest', 'win32', version)]),
    lane('macos-latest', 'darwin', newest)];
}

// Checks that every package npm installed is the locked one, that the packages
// a lane must have once are there once, the SDK's at `version`, and that the
// check's tools are there. Optional packages of another platform are in the
// lock and not installed. Returns what is installed, for the job log.
export function checkInstalled(version, lock, inventory) {
  const installed = new Map(inventory.filter(({ location }) => location !== '').map(item => [item.location, item]));
  const problems = [];
  const expect = (location, expected) => {
    const found = installed.get(location)?.version ?? null;
    if (found === null || found !== expected) problems.push({ location, expected, installed: found });
  };
  for (const location of installed.keys()) expect(location, lock.packages[location]?.version ?? null);
  for (const name of [...SINGLE, ...TOOLS]) {
    const home = `node_modules/${name}`;
    if (!installed.has(home)) expect(home, lock.packages[home]?.version ?? null);
    else if (SDK_PACKAGES.includes(name) && lock.packages[home]?.version !== version) expect(home, version);
  }
  for (const [location, { name, version: copy }] of installed)
    if (SINGLE.includes(name) && location !== `node_modules/${name}`) problems.push({ location, expected: null, installed: copy });
  if (problems.length) throw new InstalledTreeDiffers(problems);
  return [...SINGLE, ...TOOLS].map(name => `${name}@${installed.get(`node_modules/${name}`).version}`);
}

const readPins = async root => sdkPins({
  packages: paseoPackages,
  aliases: (await readJson(join(root, 'tests/simulation/package.json'))).dependencies,
  devDependencies: (await readJson(join(root, 'package.json'))).devDependencies,
});
const lockFiles = root => readdir(join(root, LOCKS));

// One newer SDK's patch: npm resolves the lock in a folder of its own, from
// the root package files and nothing installed, and git writes the difference.
async function resolvePatch(root, npm, version) {
  const folder = await mkdtemp(join(tmpdir(), 'compact-sdk-lock-'));
  try {
    const run = async (command, args, timeout, env) =>
      (await promisify(execFile)(command, args, { cwd: folder, timeout, maxBuffer: OUTPUT_BYTES, windowsHide: true, env })).stdout;
    const git = (...args) => run('git', ['-c', 'core.autocrlf=false', ...args], GIT_MS);
    for (const name of INPUTS) await copyFile(join(root, name), join(folder, name));
    await git('init', '-q');
    await git('add', '-f', '--', ...INPUTS);
    const expected = await readJson(join(folder, 'package.json'));
    await run(process.execPath, [npm, 'install', '--package-lock-only', '--save-dev', '--save-exact', '--ignore-scripts', '--no-audit',
      '--no-fund', ...SDK_PACKAGES.map(name => `${name}@${version}`)], RESOLVE_MS, npmInstallEnv(process.env));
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
// removes those of versions no longer tested. Any other file there is not its own.
async function generate(root, npm) {
  const { newer } = await readPins(root);
  const patches = await waitAll(newer.map(async version => [version + PATCH, await resolvePatch(root, npm, version)]));
  const kept = new Map(patches);
  for (const [name, patch] of kept) await writeFile(join(root, LOCKS, name), patch);
  for (const name of await lockFiles(root)) if (isLock(name) && !kept.has(name)) await rm(join(root, LOCKS, name));
  return [...kept.keys()];
}

const commands = {
  async matrix(profile) {
    if (!PROFILES.includes(profile)) throw new RangeError(`Unknown profile: ${profile}`);
    const pins = await readPins(plugin);
    console.log(`checks=${JSON.stringify({ include: lanes(pins, await lockFiles(plugin), profile) })}`);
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
const USAGE = 'usage: node tests/ci/sdk-locks.mjs matrix <pr|weekly> | installed <version> <inventory.json> | generate';
if (import.meta.main) {
  const [name, ...args] = process.argv.slice(2);
  if (!Object.hasOwn(commands, name ?? '') || args.length !== commands[name].length) {
    console.error(USAGE);
    process.exitCode = 2;
  } else await commands[name](...args);
}
