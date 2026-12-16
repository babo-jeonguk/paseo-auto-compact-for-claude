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

// A file with `text` in a folder of the test's.
async function file(scope, text = 'a') {
  const path = join(await scope.folder('compact-files-'), 'a.txt');
  await writeFile(path, text);
  return path;
}

// Opens `path` through `files` and registers its close with the test's scope
// at once, so the file is closed before its folder goes whatever fails; the
// close the test calls itself is that same one.
async function opened(scope, files, path) {
  const reader = await files.open(path, 'r');
  let closing = null;
  const close = () => closing ??= reader.close();
  scope.defer(close);
  return { reader, close };
}

test('a recorded call and each call on a file it opened give the caller their own outcome, under their names', async (t) => {
  const scope = cleanupScope(t);
  const path = await file(scope, 'tail');
  const disk = recordedFiles();
  const { reader, close } = await opened(scope, disk.files, path);
  const stat = await reader.stat();
  const buffer = Buffer.alloc(stat.size);
  assert.equal((await reader.read(buffer, 0, buffer.length, 0)).bytesRead, 4);
  assert.equal(buffer.toString('utf8'), 'tail');
  await close();
  await assert.rejects(disk.files.readFile(join(path, '..', 'missing'), 'utf8'), { code: 'ENOENT' });
  await disk.settled();
  assert.equal(disk.busy(), false);
  assert.deepEqual(disk.calls, ['open', 'stat', 'read', 'close', 'readFile']);
});

test('a call on an opened file is in flight until it settles', async (t) => {
  const scope = cleanupScope(t);
  const path = await file(scope);
  const step = held(scope);
  // The opened file's read is held; nothing else about it is.
  const base = { ...systemFiles, open: async (...args) => {
    const real = await systemFiles.open(...args);
    return { stat: () => real.stat(), close: () => real.close(),
      read: async (...rest) => { await step.promise; return real.read(...rest); } };
  } };
  const disk = recordedFiles(base);
  const { reader } = await opened(scope, disk.files, path);
  await disk.settled();
  // Made after the file is open, so the open file is part of what was there.
  const clock = testClock();
  const reading = clock.watch(reader.read(Buffer.alloc(1), 0, 1, 0));
  assert.equal(disk.busy(), true);
  const settling = clock.watch(disk.settled());
  await clock.drained();
  assert.equal(settling.settled, false, 'the held read is still in flight');
  step.resolve();
  await settling.outcome;
  assert.equal(disk.busy(), false);
  assert.equal((await reading.outcome).bytesRead, 1);
});

test('settling waits for a call in flight, and for the call the code continuing after it starts', async (t) => {
  const scope = cleanupScope(t);
  const first = held(scope), second = held(scope);
  // Both calls are held, and neither reaches the disk, so nothing but the holds
  // is pending.
  const clock = testClock();
  const base = { ...systemFiles, readFile: async () => { await first.promise; return 'a'; },
    lstat: async () => { clock.changed(); await second.promise; return { isFile: () => true }; } };
  const disk = recordedFiles(base);
  const reading = clock.watch(disk.files.readFile('a.txt', 'utf8').then(() => disk.files.lstat('a.txt')));
  const settling = clock.watch(disk.settled());
  await clock.drained();
  assert.equal(settling.settled, false, 'the read is still in flight');
  first.resolve();
  // The settle may be taking its turn now, so the wait is on the call itself.
  await clock.until(() => disk.calls.length === 2);
  assert.deepEqual(disk.calls, ['readFile', 'lstat'], 'the code after the read started another call');
  assert.equal(settling.settled, false, 'the call it started is still in flight');
  second.resolve();
  await settling.outcome;
  assert.equal(disk.busy(), false);
  assert.equal((await reading.outcome).isFile(), true);
});

test('settling takes no turn when nothing was recorded since it last resolved, and one turn after a call ended', async (t) => {
  const scope = cleanupScope(t);
  const path = await file(scope);
  const disk = recordedFiles();
  let clean = false;
  disk.settled().then(() => { clean = true; });
  await null;
  assert.equal(clean, true, 'resolved within the microtasks queued with it');
  await disk.files.readFile(path, 'utf8');
  let after = false;
  const settling = disk.settled().then(() => { after = true; });
  await null;
  await null;
  assert.equal(after, false, 'the code after the read has its turn first');
  await settling;
  let again = false;
  disk.settled().then(() => { again = true; });
  await null;
  assert.equal(again, true);
});

test('callers that settle at the same time share one wait, busy until it ends', async (t) => {
  const scope = cleanupScope(t);
  const step = held(scope);
  const disk = recordedFiles({ ...systemFiles, readFile: async () => { await step.promise; return 'a'; } });
  const reading = disk.files.readFile('a.txt', 'utf8');
  const one = disk.settled(), two = disk.settled();
  assert.equal(one, two);
  step.resolve();
  assert.equal(await reading, 'a');
  assert.equal(disk.busy(), true, 'still settling after the call ended');
  await one;
  assert.equal(disk.busy(), false);
});

test('a tick moves the time at once when no disk work is pending, and once it has ended when some is', async (t) => {
  const scope = cleanupScope(t);
  const path = await file(scope);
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

test('a move to a time waits for a read already in flight before the first due timer runs', async (t) => {
  const scope = cleanupScope(t);
  const path = await file(scope);
  const step = held(scope);
  const clock = testClock(1_000_000, recordedFiles(heldRead(step)));
  const ran = [];
  clock.timers.setTimeout(() => { ran.push(clock.timers.now()); clock.changed(); }, 5);
  const reading = clock.watch(clock.files.readFile(path, 'utf8'));
  const moving = clock.to(10);
  await clock.drained();
  assert.deepEqual([clock.timers.now(), ran], [0, []], 'neither time nor the timer moved while the read is in flight');
  step.resolve();
  await moving;
  assert.deepEqual([clock.timers.now(), ran], [10, [5]]);
  assert.equal(await reading.outcome, 'a');
});

test("a move waits before each due timer for the disk work the last one started, so its continuation can clear a later timer", async (t) => {
  const scope = cleanupScope(t);
  const path = await file(scope);
  const step = held(scope);
  const clock = testClock(1_000_000, recordedFiles(heldRead(step)));
  const ran = [];
  let continuation = null;
  const later = clock.timers.setTimeout(() => ran.push(['later', clock.timers.now()]), 20);
  clock.timers.setTimeout(() => {
    ran.push(['first', clock.timers.now()]);
    clock.changed();
    continuation = clock.watch(clock.files.readFile(path, 'utf8').then(() => clock.timers.clearTimeout(later)));
  }, 10);
  const moving = clock.to(30);
  await clock.until(() => ran.length === 1);
  await clock.drained();
  assert.equal(clock.timers.now(), 10, 'held at the first timer while its read is in flight');
  step.resolve();
  await moving;
  assert.deepEqual(ran, [['first', 10]], 'the read ended and cleared the later timer before it came due');
  assert.equal(clock.timers.now(), 30);
  assert.ok(continuation);
  await continuation.outcome;
});

test('a timer whose read clears a peer due at the same time runs alone', async (t) => {
  const scope = cleanupScope(t);
  const path = await file(scope);
  const clock = testClock();
  const ran = [];
  let peer;
  let continuation = null;
  clock.timers.setTimeout(() => {
    ran.push('first');
    continuation = clock.watch(clock.files.readFile(path, 'utf8').then(() => clock.timers.clearTimeout(peer)));
  }, 10);
  peer = clock.timers.setTimeout(() => ran.push('peer'), 10);
  await clock.to(10);
  assert.deepEqual(ran, ['first']);
  assert.ok(continuation);
  await continuation.outcome;
});

test('the read the last due timer starts may still arm a timer due before the move ends', async (t) => {
  const scope = cleanupScope(t);
  const path = await file(scope);
  const step = held(scope);
  const clock = testClock(1_000_000, recordedFiles(heldRead(step)));
  const ran = [];
  let continuation = null;
  clock.timers.setTimeout(() => {
    ran.push(clock.timers.now());
    clock.changed();
    continuation = clock.watch(clock.files.readFile(path, 'utf8')
      .then(() => clock.timers.setTimeout(() => ran.push(clock.timers.now()), 5)));
  }, 10);
  const moving = clock.to(30);
  await clock.until(() => ran.length === 1);
  await clock.drained();
  step.resolve();
  await moving;
  assert.deepEqual(ran, [10, 15]);
  assert.ok(continuation);
  await continuation.outcome;
});
