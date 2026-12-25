import assert from 'node:assert/strict';
import { test } from 'node:test';
import { writeFile } from 'node:fs/promises';
import { ZodError } from 'zod';
import { join } from 'node:path';
import { cleanupScope } from '../support/scope.ts';
import { readRequest, readState } from '../support/stored-files.ts';

test('a request read for one kind answers it, and fails on another kind', async (t) => {
  const launch = await cleanupScope(t).folder('compact-stored-request-');
  await writeFile(join(launch, 'request.json'), JSON.stringify({ status: 'settled', id: 'op-1' }));
  assert.deepEqual(await readRequest(launch, 'settled'), { kind: 'settled', id: 'op-1' });
  assert.equal((await readRequest(launch)).kind, 'settled');
  await assert.rejects(readRequest(launch, 'prepared'), assert.AssertionError);
});

test('a state file the product could not read fails where the test reads it', async (t) => {
  const path = join(await cleanupScope(t).folder('compact-stored-state-'), 'state.json');
  await writeFile(path, JSON.stringify({ version: 1, disabled: [], jobs: [], operations: [] }));
  assert.deepEqual(await readState(path), { version: 1, disabled: [], jobs: [], operations: [] });
  await writeFile(path, JSON.stringify({ version: 2, disabled: [], jobs: [], operations: [] }));
  await assert.rejects(readState(path), ZodError);
});
