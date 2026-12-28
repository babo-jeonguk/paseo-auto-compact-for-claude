import assert from 'node:assert/strict';
import { test } from 'node:test';
import { globSync } from 'node:fs';
import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanupScope } from '../support/scope.ts';
import { SDK_INDEPENDENT_TESTS, unitRunArgs, unitTestFiles } from '../support/unit-files.mjs';

const plugin = fileURLToPath(new URL('../..', import.meta.url));
// How long a dry-run pack may take: far more than npm takes to list a small
// package on a slow CI runner.
const PACK_MS = 30_000;

// Writes an empty file at each path under `root`.
async function files(root, paths) {
  for (const path of paths) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), '');
  }
}

// A unit test is found wherever it lives, so a nested one is run as well as
// linted; the process suites, the programs the cleanup scope starts and
// dependencies are not unit tests.
test('the test command finds every unit test file, nested ones included, and nothing else', async (t) => {
  const root = await cleanupScope(t).folder('compact-discovery-');
  const found = ['client/nested/a.test.tsx', 'scripts/b.test.mjs', 'server/c.test.ts', 'server/nested/d.test.ts',
    'tests/e.test.mjs', 'tests/nested/f.test.mjs'];
  await files(root, [...found, 'server/g.ts', 'tests/simulation/h.test.mjs', 'tests/e2e/i.test.mjs',
    'tests/support/j.test.mjs', 'node_modules/k/l.test.mjs', 'tests/simulation/node_modules/m/n.test.ts',
    'test-results/o.test.mjs']);
  assert.deepEqual(unitTestFiles(root), found);
});

test('the test command runs the plugin\'s own unit tests, this one included', () => {
  const files = unitTestFiles(plugin);
  assert.ok(files.includes('tests/tools/unit-discovery.test.mjs'));
  const present = globSync(['client/**/*.test.mjs', 'server/**/*.test.ts', 'shared/*.test.mjs', 'scripts/*.test.ts',
    'tests/{entry,harness,observer,tools,unit-support}/*.test.{mjs,ts}'], { cwd: plugin })
    .map(path => path.replaceAll('\\', '/'));
  for (const file of present) assert.ok(files.includes(file), `${file} is run`);
});

// The other lanes report success without the files left out, so the full run
// has to hold them, and nothing else may be missing.
test('a run for one SDK leaves out the listed files alone, and the full run holds them', () => {
  const full = unitRunArgs(plugin), sdk = unitRunArgs(plugin, { sdk: true });
  assert.deepEqual(full.filter(arg => !sdk.includes(arg)), SDK_INDEPENDENT_TESTS);
});

// Widening what the test command finds must not widen what ships: the
// package's file list leaves out every unit-test extension, wherever it lives.
test('the published package leaves out every unit test file, wherever it lives', async (t) => {
  assert.ok(process.env.npm_execpath, 'run the unit tests through npm, which names its own CLI in npm_execpath');
  const scope = cleanupScope(t);
  const root = await scope.folder('compact-pack-');
  await copyFile(join(plugin, 'package.json'), join(root, 'package.json'));
  // Every TypeScript module under scripts/ is a CI script, today's and any added later.
  const ciScripts = [...globSync('scripts/*.ts', { cwd: plugin }).map(path => path.replaceAll('\\', '/'))
    .filter(path => !path.endsWith('.test.ts')), 'scripts/added-later.ts'];
  assert.ok(ciScripts.includes('scripts/run-claude-code-update.ts'), 'the real CI scripts are found');
  await files(root, ['client/real.tsx', 'server/real.ts', 'scripts/real.mjs', ...ciScripts,
    'client/nested/a.test.tsx', 'client/b.test.ts', 'scripts/nested/c.test.mjs',
    'server/d.test.ts', 'shared/nested/e.test.ts', 'scripts/f.test.mjs']);
  const { stdout } = await scope.run(process.execPath,
    [process.env.npm_execpath, 'pack', '--dry-run', '--json', '--ignore-scripts'],
    { cwd: root, timeout: PACK_MS, env: { ...process.env, npm_config_cache: join(root, '.npm') } });
  const packed = JSON.parse(stdout)[0].files.map(file => file.path).sort();
  assert.deepEqual(packed.filter(path => /\.test\.(ts|tsx|mjs)$/.test(path)), [], 'no unit test file is packed');
  assert.deepEqual(packed.filter(path => path.startsWith('scripts/') && path.endsWith('.ts')), [],
    'no CI script is packed');
  for (const path of ['client/real.tsx', 'server/real.ts', 'scripts/real.mjs'])
    assert.ok(packed.includes(path), `${path} is packed`);
});
