import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join } from 'node:path';
import { writeFile } from 'node:fs/promises';
import { systemFiles } from '../server/files.ts';
import { recordedFiles } from './support/recorded-files.ts';
import { cleanupScope } from './support/scope.ts';
import { held } from './support/gate.ts';
import { testClock } from './support/test-clock.ts';

// The real files with `readFile` held until the test releases `step`, as a
// slow disk would hold it.
const heldRead = (step) => ({ ...systemFiles, readFile: async (...args) => { await step.promise; return systemFiles.readFile(...args); } });

test('a recorded call and each call on a file it opened are in flight until they settle, and give the caller their own outcome', async (t) => {
  const scope = cleanupScope(t);
  const folder = await scope.folder('compact-files-');
  const path = join(folder, 'tail.txt');
  await writeFile(path, 'tail');
  const disk = recordedFiles();
  const opening = disk.files.open(path, 'r');
  assert.equal(disk.busy(), true, 'busy from the call on');
  const reader = await opening;
  const stat = await reader.stat();
  const buffer = Buffer.alloc(stat.size);
  assert.equal((await reader.read(buffer, 0, buffer.length, 0)).bytesRead, 4);
  assert.equal(buffer.toString('utf8'), 'tail');
  await reader.close();
  await assert.rejects(disk.files.readFile(join(folder, 'missing'), 'utf8'), { code: 'ENOENT' });
  await disk.settled();
  assert.equal(disk.busy(), false);
  assert.deepEqual(disk.calls, ['open', 'stat', 'read', 'close', 'readFile']);
});

test('settling waits for a call in flight, and for the call the code continuing after it starts', async (t) => {
  const scope = cleanupScope(t);
  const folder = await scope.folder('compact-files-');
  const path = join(folder, 'a.txt');
  await writeFile(path, 'a');
  const step = held(scope);
  const disk = recordedFiles(heldRead(step));
  const clock = testClock();
  const reading = disk.files.readFile(path, 'utf8').then(() => disk.files.lstat(path));
  const settling = clock.watch(disk.settled());
  await clock.drained();
  assert.equal(settling.settled, false, 'the held read is still in flight');
  step.resolve();
  await settling.outcome;
  assert.deepEqual(disk.calls, ['readFile', 'lstat'], 'the read its continuation started was waited on too');
  assert.equal(disk.busy(), false);
  assert.equal((await reading).isFile(), true);
});

test('a tick moves the time at once when no disk work is pending, and once it has ended when some is', async (t) => {
  const scope = cleanupScope(t);
  const folder = await scope.folder('compact-files-');
  const path = join(folder, 'a.txt');
  await writeFile(path, 'a');
  const clean = testClock();
  const ticking = clean.tick(100);
  assert.equal(clean.timers.now(), 100, 'moved within the call');
  await ticking;
  const step = held(scope);
  const clock = testClock(1_000_000, recordedFiles(heldRead(step)));
  const reading = clock.files.readFile(path, 'utf8');
  const moving = clock.tick(100);
  await clock.drained();
  assert.equal(clock.timers.now(), 0, 'no move while the read is in flight');
  step.resolve();
  await moving;
  assert.equal(clock.timers.now(), 100);
  assert.equal(await reading, 'a');
});

test("a move waits before each due timer for the disk work the last one started, so its continuation can clear a later timer", async (t) => {
  const scope = cleanupScope(t);
  const folder = await scope.folder('compact-files-');
  const path = join(folder, 'a.txt');
  await writeFile(path, 'a');
  const step = held(scope);
  const clock = testClock(1_000_000, recordedFiles(heldRead(step)));
  const ran = [];
  const later = clock.timers.setTimeout(() => ran.push(['later', clock.timers.now()]), 20);
  clock.timers.setTimeout(() => {
    ran.push(['first', clock.timers.now()]);
    clock.changed();
    clock.files.readFile(path, 'utf8').then(() => clock.timers.clearTimeout(later));
  }, 10);
  const moving = clock.to(30);
  await clock.until(() => ran.length === 1);
  await clock.drained();
  assert.equal(clock.timers.now(), 10, 'held at the first timer while its read is in flight');
  step.resolve();
  await moving;
  assert.deepEqual(ran, [['first', 10]], 'the read ended and cleared the later timer before it came due');
  assert.equal(clock.timers.now(), 30);
});

test('a timer whose read clears a peer due at the same time runs alone', async (t) => {
  const scope = cleanupScope(t);
  const folder = await scope.folder('compact-files-');
  const path = join(folder, 'a.txt');
  await writeFile(path, 'a');
  const clock = testClock();
  const ran = [];
  let peer;
  clock.timers.setTimeout(() => {
    ran.push('first');
    clock.files.readFile(path, 'utf8').then(() => clock.timers.clearTimeout(peer));
  }, 10);
  peer = clock.timers.setTimeout(() => ran.push('peer'), 10);
  await clock.to(10);
  assert.deepEqual(ran, ['first']);
});

test('the read the last due timer starts may still arm a timer due before the move ends', async (t) => {
  const scope = cleanupScope(t);
  const folder = await scope.folder('compact-files-');
  const path = join(folder, 'a.txt');
  await writeFile(path, 'a');
  const step = held(scope);
  const clock = testClock(1_000_000, recordedFiles(heldRead(step)));
  const ran = [];
  clock.timers.setTimeout(() => {
    ran.push(clock.timers.now());
    clock.changed();
    clock.files.readFile(path, 'utf8').then(() => clock.timers.setTimeout(() => ran.push(clock.timers.now()), 5));
  }, 10);
  const moving = clock.to(30);
  await clock.until(() => ran.length === 1);
  await clock.drained();
  step.resolve();
  await moving;
  assert.deepEqual(ran, [10, 15]);
});
