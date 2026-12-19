// Staging the plugin (tests/simulation/fixture.mjs): what is staged is the
// package the run's inventory captured, byte for byte, so the report's hashes
// name what the daemon installed.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { stagePlugin } from './simulation/fixture.mjs';
import { cleanupScope } from './support/scope.ts';

test('stagePlugin writes the captured bytes of every packaged file, in its folders, and reads no source', async (t) => {
  const target = join(await cleanupScope(t).folder('compact-staging-'), 'plugin');
  const packaged = [
    { path: 'package.json', bytes: Buffer.from('{"name":"captured"}\n') },
    { path: 'server/index.ts', bytes: Buffer.from('export const captured = true;\n') },
  ];
  assert.equal(await stagePlugin(packaged, target), target);
  assert.equal(await readFile(join(target, 'package.json'), 'utf8'), '{"name":"captured"}\n');
  assert.equal(await readFile(join(target, 'server/index.ts'), 'utf8'), 'export const captured = true;\n');
});
