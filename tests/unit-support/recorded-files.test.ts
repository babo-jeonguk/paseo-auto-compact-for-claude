import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { readFile, writeFile } from "node:fs/promises";
import { systemFiles, type Files } from "../../server/runtime/files";
import { recordedFiles, type RecordedFiles } from "../support/recorded-files";
import { cleanupScope, type CleanupScope } from "../support/scope";
import { held } from "../support/gate";
import { testClock } from "../support/test-clock";
import { fakeTimers } from "../support/timers";
import { heldFiles } from "../support/files";
import { waitAll } from "../../shared/wait-all";

type Step = ReturnType<typeof held<void>>;

// The real files with `writeFile` held until the test releases `step`, as a
// slow disk would hold it.
const heldWrite = (step: Step): Files => ({ ...systemFiles,
  writeFile: async (path, data, options) => { await step.promise; return systemFiles.writeFile(path, data, options); } });

// A file with `text` in a folder of the test's.
async function file(scope: CleanupScope, text = "a") {
  const path = join(await scope.folder("compact-files-"), "a.txt");
  await writeFile(path, text);
  return path;
}

// Opens `path` through `files` and registers its close with the test's scope,
// so the file is closed before its folder goes whatever fails; the close the
// test calls itself is that same one. A file whose test ended while it was
// opening is closed at once, as a folder created late is removed, and the end
// is thrown with a failed close kept beside it.
async function opened(scope: CleanupScope, files: Files, path: string) {
  const reader = await files.open(path, "r");
  let closing: Promise<void> | null = null;
  const close = () => closing ??= reader.close();
  try {
    scope.defer(close);
  } catch (ended) {
    await close().catch((failure: unknown) => {
      throw new AggregateError([ended, failure], "the test ended while a file was opening, and its close failed");
    });
    throw ended;
  }
  return { reader, close };
}

test("a recorded call and each call on a file it opened give the caller their own outcome, under their names", async (t) => {
  const scope = cleanupScope(t);
  const path = await file(scope, "tail");
  const disk = recordedFiles();
  const { reader, close } = await opened(scope, disk.files, path);
  const stat = await reader.stat();
  const buffer = Buffer.alloc(stat.size);
  assert.equal((await reader.read(buffer, 0, buffer.length, 0)).bytesRead, 4);
  assert.equal(buffer.toString("utf8"), "tail");
  await close();
  await assert.rejects(disk.files.rm(join(path, "..", "missing")), { code: "ENOENT" });
  await disk.settled();
  assert.equal(disk.busy(), false);
  assert.deepEqual(disk.calls, ["open", "stat", "read", "close", "rm"]);
});

test("a call on an opened file is in flight until it settles", async (t) => {
  const scope = cleanupScope(t);
  const path = await file(scope);
  const step = held<void>(scope);
  // The opened file's read is held; nothing else about it is.
  const base: Files = { ...systemFiles, open: async (at, flags) => {
    const real = await systemFiles.open(at, flags);
    return { stat: () => real.stat(), close: () => real.close(),
      read: async (buffer, offset, length, position) => { await step.promise; return real.read(buffer, offset, length, position); } };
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
  assert.equal(settling.settled, false, "the held read is still in flight");
  step.resolve();
  await settling.outcome;
  assert.equal(disk.busy(), false);
  assert.equal((await reading.outcome).bytesRead, 1);
});

test("settling waits for a call in flight, and for the call the code continuing after it starts on that code's event-loop turn", async (t) => {
  const scope = cleanupScope(t);
  const first = held<void>(scope), second = held<void>(scope);
  // Both calls are held, and neither reaches the disk, so nothing but the holds
  // is pending.
  const clock = testClock();
  const base: Files = { ...systemFiles, writeFile: async () => { await first.promise; },
    rename: async () => { clock.changed(); await second.promise; } };
  const disk = recordedFiles(base);
  // The code after the write runs a chain of microtasks before its next call,
  // as code awaiting work of its own does; every one of them runs within the
  // event-loop turn the settle gives it, however long the chain.
  const writing = clock.watch(disk.files.writeFile("a.txt", "a").then(async () => {
    for (let step = 0; step < 100; step++) await Promise.resolve();
    return disk.files.rename("a.txt", "b.txt");
  }));
  const settling = clock.watch(disk.settled());
  await clock.drained();
  assert.equal(settling.settled, false, "the write is still in flight");
  first.resolve();
  // The settle may be taking its turn now, so the wait is on the call itself.
  await clock.until(() => disk.calls.length === 2);
  assert.deepEqual(disk.calls, ["writeFile", "rename"], "the code after the write started another call");
  // Every turn the settle takes has run, and the rename it must wait for is
  // still held.
  await clock.drained();
  assert.equal(settling.settled, false, "the call it started is still in flight");
  second.resolve();
  await settling.outcome;
  assert.equal(disk.busy(), false);
  await writing.outcome;
});

// The order in which a settle and a fake timer callback due at once end, the
// tick started first: its callback runs on the next event-loop turn, so a
// settle that resolves at once ends first, and one that waits a turn ends
// after it.
async function settleOrder(disk: RecordedFiles) {
  const order: string[] = [];
  const fake = fakeTimers();
  fake.setTimeout(() => order.push("turn"), 0);
  const ticking = fake.tick(0);
  const settling = disk.settled().then(() => { order.push("settled"); });
  await waitAll([ticking, settling]);
  return order;
}

test("a settle resolves at once when nothing was recorded since the last one, and on a later event-loop turn once a call ended", async (t) => {
  const scope = cleanupScope(t);
  const path = await file(scope);
  const disk = recordedFiles();
  assert.equal(disk.busy(), false, "nothing was recorded yet");
  assert.deepEqual(await settleOrder(disk), ["settled", "turn"]);
  assert.equal(await disk.files.readFile(path, "utf8"), "a");
  assert.equal(disk.busy(), true, "the read ended, and the code after it has not had its turn yet");
  assert.deepEqual(await settleOrder(disk), ["turn", "settled"]);
  assert.equal(disk.busy(), false, "nothing was recorded since the last settle");
  assert.deepEqual(await settleOrder(disk), ["settled", "turn"]);
});

test("callers that settle at the same time share one wait, busy until it ends", async (t) => {
  const scope = cleanupScope(t);
  const step = held<void>(scope);
  const disk = recordedFiles({ ...systemFiles, writeFile: async () => { await step.promise; } });
  const writing = disk.files.writeFile("a.txt", "a");
  const one = disk.settled(), two = disk.settled();
  assert.equal(one, two);
  step.resolve();
  await writing;
  assert.equal(disk.busy(), true, "still settling after the call ended");
  await one;
  assert.equal(disk.busy(), false);
});

test("a write or rename a test holds on the clock's files reaches them only once released, so a settle does not wait on the hold", async (t) => {
  const scope = cleanupScope(t);
  const path = await file(scope);
  const clock = testClock();
  const held = heldFiles(scope, clock.files);
  const write = held.holdWrite(path);
  const writing = clock.watch(held.files.writeFile(`${path}.tmp`, "b"));
  await write.reached;
  // A wait that includes the held step would end only at the runner's bound.
  await clock.disk.settled();
  assert.deepEqual(clock.disk.calls, [], "the held write has not reached the files");
  write.release();
  await writing.outcome;
  const rename = held.holdRename(path);
  const renaming = clock.watch(held.files.rename(`${path}.tmp`, path));
  await rename.reached;
  await clock.disk.settled();
  assert.deepEqual(clock.disk.calls, ["writeFile"], "the held rename has not reached the files");
  rename.release();
  await renaming.outcome;
  assert.deepEqual(clock.disk.calls, ["writeFile", "rename"]);
  assert.equal(await readFile(path, "utf8"), "b");
});

test("a tick moves the time at once when no disk work is pending, and once it has ended when some is", async (t) => {
  const scope = cleanupScope(t);
  const path = await file(scope);
  const clean = testClock();
  const ticking = clean.tick(100);
  assert.equal(clean.timers.now(), 100, "moved within the call");
  await ticking;
  const step = held<void>(scope);
  const clock = testClock(1_000_000, recordedFiles(heldWrite(step)));
  const writing = clock.watch(clock.files.writeFile(path, "b"));
  const moving = clock.tick(100);
  await clock.drained();
  assert.equal(clock.timers.now(), 0, "no move while the write is in flight");
  step.resolve();
  await moving;
  assert.equal(clock.timers.now(), 100);
  await writing.outcome;
  assert.equal(await readFile(path, "utf8"), "b");
});

test("a move to a time waits for a write already in flight before the first due timer runs", async (t) => {
  const scope = cleanupScope(t);
  const path = await file(scope);
  const step = held<void>(scope);
  const clock = testClock(1_000_000, recordedFiles(heldWrite(step)));
  const ran: number[] = [];
  clock.timers.setTimeout(() => { ran.push(clock.timers.now()); clock.changed(); }, 5);
  const writing = clock.watch(clock.files.writeFile(path, "b"));
  const moving = clock.to(10);
  await clock.drained();
  assert.deepEqual([clock.timers.now(), ran], [0, []], "neither time nor the timer moved while the write is in flight");
  step.resolve();
  await moving;
  assert.deepEqual([clock.timers.now(), ran], [10, [5]]);
  await writing.outcome;
  assert.equal(await readFile(path, "utf8"), "b");
});

test("a move waits before each due timer for the disk work the last one started after its turn, so its continuation can clear a later timer", async (t) => {
  const scope = cleanupScope(t);
  const path = await file(scope);
  const step = held<void>(scope);
  const clock = testClock(1_000_000, recordedFiles(heldWrite(step)));
  const ran: [string, number][] = [];
  const continued: Promise<void>[] = [];
  const later = clock.timers.setTimeout(() => ran.push(["later", clock.timers.now()]), 20);
  clock.timers.setTimeout(() => {
    ran.push(["first", clock.timers.now()]);
    clock.changed();
    // The write starts after a chain of microtasks the callback queued, all of
    // which run on the turn the move gives the callback before it waits.
    continued.push(clock.watch((async () => {
      for (let hop = 0; hop < 100; hop++) await Promise.resolve();
      await clock.files.writeFile(path, "b");
      clock.timers.clearTimeout(later);
    })()).outcome);
  }, 10);
  const moving = clock.to(30);
  await clock.until(() => ran.length === 1);
  await clock.drained();
  assert.equal(clock.timers.now(), 10, "held at the first timer while its write is in flight");
  step.resolve();
  await moving;
  assert.deepEqual(ran, [["first", 10]], "the write ended and cleared the later timer before it came due");
  assert.equal(clock.timers.now(), 30);
  assert.equal(continued.length, 1);
  await waitAll(continued);
});

test("a timer whose read clears a peer due at the same time runs alone", async (t) => {
  const scope = cleanupScope(t);
  const path = await file(scope);
  const clock = testClock();
  const ran: string[] = [];
  const continued: Promise<void>[] = [];
  let peer: ReturnType<typeof clock.timers.setTimeout>;
  clock.timers.setTimeout(() => {
    ran.push("first");
    continued.push(clock.watch(clock.files.readFile(path, "utf8").then(() => clock.timers.clearTimeout(peer))).outcome);
  }, 10);
  peer = clock.timers.setTimeout(() => ran.push("peer"), 10);
  await clock.to(10);
  assert.deepEqual(ran, ["first"]);
  assert.equal(continued.length, 1);
  await waitAll(continued);
});

test("the write the last due timer starts may still arm a timer due before the move ends", async (t) => {
  const scope = cleanupScope(t);
  const path = await file(scope);
  const step = held<void>(scope);
  const clock = testClock(1_000_000, recordedFiles(heldWrite(step)));
  const ran: number[] = [];
  const continued: Promise<void>[] = [];
  clock.timers.setTimeout(() => {
    ran.push(clock.timers.now());
    clock.changed();
    continued.push(clock.watch(clock.files.writeFile(path, "b")
      .then(() => { clock.timers.setTimeout(() => ran.push(clock.timers.now()), 5); })).outcome);
  }, 10);
  const moving = clock.to(30);
  await clock.until(() => ran.length === 1);
  await clock.drained();
  step.resolve();
  await moving;
  assert.deepEqual(ran, [10, 15]);
  assert.equal(continued.length, 1);
  await waitAll(continued);
});
