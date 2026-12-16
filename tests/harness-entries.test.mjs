import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanupScope } from './support/scope.ts';

const plugin = join(dirname(fileURLToPath(import.meta.url)), '..');
// Every simulation and E2E entry point a package script starts, with the
// Node flags it starts it with. CI starts the same files the same way.
const scripts = Object.values(JSON.parse(await readFile(join(plugin, 'package.json'), 'utf8')).scripts);
const entries = new Map();
for (const script of scripts) {
  const words = script.split(' ');
  if (words[0] !== 'node') continue;
  const at = words.findIndex(word => /^tests\/(simulation|e2e)\/[^/]+\.mjs$/.test(word));
  if (at > 0) entries.set(words[at], words.slice(1, at));
}
// The focused tools no package script starts, with the flags docs/testing.md
// starts them with.
const focused = new Map(['tests/simulation/restart-reconnect.mjs', 'tests/simulation/lifecycle.mjs',
  'tests/simulation/browser.mjs'].map(entry => [entry, ['--no-maglev']]));

test('the package scripts start the simulation and E2E entry points this test knows', () => {
  assert.deepEqual([...entries.keys()].sort(), ['tests/e2e/android.mjs', 'tests/e2e/desktop.mjs', 'tests/e2e/run.mjs',
    'tests/simulation/bundle.mjs', 'tests/simulation/matrix.mjs', 'tests/simulation/run.mjs']);
});

// --help answers only once every module the entry imports has loaded, so a
// product module its graph cannot load fails here, as it would in CI.
for (const [entry, flags] of [...entries, ...focused])
  test(`${entry} loads every module it imports when started as its callers start it`, async (t) => {
    const scope = cleanupScope(t);
    const { stdout } = await scope.run(process.execPath, [...flags, join(plugin, entry), '--help'], { timeout: 30_000 });
    assert.ok(stdout.trim().length > 0, `${entry} prints how to run it`);
  });
