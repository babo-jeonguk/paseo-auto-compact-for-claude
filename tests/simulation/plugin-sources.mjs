// What a run installs as the plugin, and what its report says the run tested:
// one choice for both, so a report never names a package the run did not stage
// (docs/testing.md, "The run").
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { SECOND_MS } from '../../shared/units.ts';
import { packageFiles } from './execution.mjs';
import { runCommand } from './process-tree.mjs';

// How long git may take to list the harness's tracked files.
const GIT_LIST_MS = 30 * SECOND_MS;
// The folders whose tracked files are the harness the run tested.
const HARNESS_FOLDERS = ['tests/simulation', 'tests/e2e', 'tests/support'];

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

// sha256 of every tracked harness file, by its path under the checkout. One
// deleted from the working tree is recorded as null: it was not part of the run.
async function harnessHashes(checkout, listed) {
  const entries = [];
  for (const path of listed) {
    try {
      entries.push([path, sha256(await readFile(join(checkout, path)))]);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      entries.push([path, null]);
    }
  }
  return Object.fromEntries(entries);
}

// Reads the package once, as npm lists it (a listed file that is missing fails
// here), and gives the install that stages those bytes, without node_modules
// or test files, so Paseo compiles the plugin as a real user installation.
// `staged(hashes)` is called once every file is written, before Paseo is asked.
async function checkoutInstall(run, temp, checkout, staged) {
  const files = [];
  for (const path of await packageFiles(run, checkout, { cache: join(temp, 'npm-cache'), signal: run.signal }))
    files.push({ path, bytes: await readFile(join(checkout, path)) });
  return async (fixture) => {
    const target = join(fixture.root, 'plugin');
    for (const { path, bytes } of files) {
      const destination = join(target, path);
      await mkdir(dirname(destination), { recursive: true });
      await writeFile(destination, bytes);
    }
    staged(Object.fromEntries(files.map(({ path, bytes }) => [path, sha256(bytes)])));
    assert.equal((await fixture.client.installDirectoryPlugin(target)).status, 'running');
  };
}

// The inventory of a run (checks.mjs) that installs the checkout's package,
// or, given a `target`, `{ source, ref }` through Paseo's CLI. It reads what
// it needs of `checkout` before the run's setup, and gives
//
// - `install(fixture)`: installs the plugin, once the fixture's daemon is up;
// - `sources`: the report's record. `harness` has the harness files' hashes,
//   and `package` the package files', once they are staged: it is absent
//   before, and in a run that installs a target.
export function pluginSources(target) {
  return async (run, temp, checkout) => {
    const listed = await runCommand(run, 'git ls-files', 'git', ['ls-files', '-z', ...HARNESS_FOLDERS],
      { cwd: checkout, signal: run.signal, timeout: GIT_LIST_MS });
    const sources = {};
    const install = target
      ? async (fixture) => { await fixture.paseo('plugin', 'install', target.source, '--ref', target.ref, '--json'); }
      : await checkoutInstall(run, temp, checkout, (hashes) => { sources.package = hashes; });
    sources.harness = await harnessHashes(checkout, listed.stdout.split('\0').filter(Boolean));
    return { sources, install };
  };
}
