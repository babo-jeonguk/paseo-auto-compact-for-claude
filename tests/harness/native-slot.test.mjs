import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { acquireNativeSlot, NativeSlotOwned } from '../simulation/execution.mjs';
import { cleanupScope } from '../support/scope.ts';
import { anInstanceOf, sameAs } from '../support/same.ts';
import { fakeHarnessClock } from '../support/timers.ts';

// The run's clock, whose wall time stamps the slot's owner.
const clock = fakeHarnessClock();

test('independent native runs cannot share a machine slot; cleanup permits the next run', async (t) => {
  const directory = join(await cleanupScope(t).folder('compact-slot-'), 'lock');
  const release = await acquireNativeSlot(clock, directory);
  await assert.rejects(acquireNativeSlot(clock, directory),
    sameAs(anInstanceOf(NativeSlotOwned, { name: 'NativeSlotOwned', directory, cause: anInstanceOf(Error, { code: 'EEXIST' }) })));
  await release();
  await (await acquireNativeSlot(clock, directory))();
});

test('an owner file that cannot be read fails with that read failure, not as a slot still starting', async (t) => {
  const directory = join(await cleanupScope(t).folder('compact-slot-'), 'lock');
  const release = await acquireNativeSlot(clock, directory);
  // A folder in place of the owner file cannot be read as a file on any platform.
  await rm(join(directory, 'owner.json'));
  await mkdir(join(directory, 'owner.json'));
  await assert.rejects(acquireNativeSlot(clock, directory), sameAs(anInstanceOf(Error, { code: 'EISDIR' })));
  await rm(join(directory, 'owner.json'), { recursive: true });
  await release();
});

test('a slot whose owner has not written its file yet is owned, by an owner still starting', async (t) => {
  const directory = join(await cleanupScope(t).folder('compact-slot-'), 'lock');
  // The lock folder is taken before its owner file is written.
  await mkdir(directory);
  await assert.rejects(acquireNativeSlot(clock, directory),
    sameAs(anInstanceOf(NativeSlotOwned, { directory, owner: 'initializing' })));
});
