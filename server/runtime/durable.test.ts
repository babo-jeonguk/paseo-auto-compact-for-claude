import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createDurableWrites } from "./durable";
import { systemFiles, type Files } from "./files";
import { createReporter } from "./report";
import { Stopped } from "./deadline";
import { cleanupScope, type CleanupScope } from "../../tests/support/scope";
import { anInstanceOf, assertSame } from "../../tests/support/same";
import { drainer } from "../../tests/support/drained";
import { heldFiles } from "../../tests/support/files";
import { gate, held as heldWork } from "../../tests/support/gate";

// The owner the writes are given as they close; `handed` is what it received.
function teardown() {
  const handed: unknown[] = [];
  return { handed, owner: (error: unknown) => { handed.push(error); } };
}

async function folder(t: Parameters<typeof cleanupScope>[0]) {
  const root = await cleanupScope(t).folder("compact-durable-");
  return { root, path: join(root, "file.json") };
}

test("a replacement publishes the whole file and leaves no temporary file behind", async (t) => {
  const { root, path } = await folder(t);
  const writes = createDurableWrites(systemFiles);
  await writeFile(path, "before");
  await writes.replace(path, "after");
  assert.equal(await readFile(path, "utf8"), "after");
  assert.deepEqual(await readdir(root), ["file.json"]);
});

test("once closed, durable writes start nothing and touch no file", async (t) => {
  const { root, path } = await folder(t);
  const writes = createDurableWrites(systemFiles);
  await writeFile(path, "before");
  const shutdown = teardown();
  writes.close(shutdown.owner);
  let started = false;
  await assert.rejects(writes.run(async () => { started = true; }), Stopped);
  await assert.rejects(writes.replace(path, "after"), Stopped);
  assert.equal(started, false);
  assert.equal(await readFile(path, "utf8"), "before");
  assert.deepEqual(await readdir(root), ["file.json"]);
  await writes.drain();
  assert.deepEqual(shutdown.handed, [], "work refused at close was never in flight");
});

test("a replacement whose rename was not issued when writes close is never published", async (t) => {
  const scope = cleanupScope(t);
  const { root, path } = await folder(t);
  const { files, holdWrite } = heldFiles(scope);
  const writes = createDurableWrites(files);
  const drained = drainer();
  await writeFile(path, "before");
  const held = holdWrite(path);
  const replacing = writes.replace(path, "after").then(() => null, (error: unknown) => error);
  await held.reached;
  const shutdown = teardown();
  writes.close(shutdown.owner);
  let ended = false;
  const draining = writes.drain().then(() => { ended = true; });
  await drained();
  assert.equal(ended, false, "the drain waits for the write already under way");
  held.release();
  await draining;
  assert.ok(await replacing instanceof Stopped, "the fenced replacement fails");
  assert.equal(await readFile(path, "utf8"), "before", "its rename was never issued");
  assert.deepEqual(await readdir(root), ["file.json"], "its temporary file is removed");
  assertSame(shutdown.handed, [anInstanceOf(Stopped)], "the fence's own stop is handed to the owner, and nothing else");
});

test("a rename already issued when writes close is drained until it lands, whoever stopped waiting on it", async (t) => {
  const scope = cleanupScope(t);
  const { path } = await folder(t);
  const { files, holdRename, until } = heldFiles(scope);
  const writes = createDurableWrites(files);
  const drained = drainer();
  await writeFile(path, "before");
  const held = holdRename(path);
  // The rename the caller issued is accounted for by the drain, and the
  // caller's own promise settles once it has landed.
  const replacing = writes.replace(path, "after");
  await held.reached;
  const shutdown = teardown();
  writes.close(shutdown.owner);
  let ended = false;
  const draining = writes.drain().then(() => { ended = true; });
  await drained();
  assert.equal(ended, false, "the drain waits for the issued rename");
  held.release();
  await draining;
  await until(held.landed);
  assert.equal(await readFile(path, "utf8"), "after", "an issued rename completes before the drain ends");
  assert.equal(await replacing, undefined, "the issued replacement succeeds");
  assertSame(shutdown.handed, []);
});

test("a drain covers every write in flight, and work run through the writes is drained with them", async (t) => {
  const scope = cleanupScope(t);
  const { path } = await folder(t);
  const { files, holdRename } = heldFiles(scope);
  const writes = createDurableWrites(files);
  const drained = drainer();
  const held = holdRename(path);
  const work = heldWork<void>(scope);
  const running = writes.run(() => work.promise);
  const replacing = writes.replace(path, "after");
  await held.reached;
  const shutdown = teardown();
  writes.close(shutdown.owner);
  let ended = false;
  const draining = writes.drain().then(() => { ended = true; });
  held.release();
  await replacing;
  await drained();
  assert.equal(ended, false, "the run still holds the drain");
  work.resolve();
  await running;
  await draining;
  assert.deepEqual(shutdown.handed, []);
});

// A rename onto the target that is held once called, then fails with
// `failure` when released, as a disk that fails a rename the OS had issued.
function failingRename(scope: CleanupScope, failure: Error) {
  const held = gate(scope);
  const files: Files = { ...systemFiles, rename: async () => { await held.pass(); throw failure; } };
  return { files, held };
}

test("a write that fails once writes have closed is logged once at teardown, through nested writes, and its caller still gets it", async (t) => {
  const { path } = await folder(t);
  const failure = new Error("EIO: rename");
  const { files, held } = failingRename(cleanupScope(t), failure);
  const writes = createDurableWrites(files);
  const lines: { subject: string; error: unknown }[] = [];
  const reporter = createReporter((subject, error) => { lines.push({ subject, error }); }, { now: () => 0 });
  // A writer that replaces a file inside work it runs through the writes, as
  // the observer's preparation does.
  const nested = writes.run(() => writes.replace(path, "after")).then(() => null, (error: unknown) => error);
  await held.reached;
  reporter.dispose();
  writes.close(reporter.teardown);
  held.release();
  assert.equal(await nested, failure, "the caller receives the original failure");
  await writes.drain();
  assertSame(lines, [{ subject: "shutdown", error: failure }], "the failure is logged once, however many writes saw it");
});

test("a write that fails before writes close is its caller's alone", async (t) => {
  const { path } = await folder(t);
  const failure = new Error("EIO: rename");
  const { files, held } = failingRename(cleanupScope(t), failure);
  const writes = createDurableWrites(files);
  const replacing = writes.replace(path, "after").then(() => null, (error: unknown) => error);
  await held.reached;
  held.release();
  assert.equal(await replacing, failure);
  const shutdown = teardown();
  writes.close(shutdown.owner);
  await writes.drain();
  assert.deepEqual(shutdown.handed, []);
});

test("a replacement whose publication and temporary-file removal both fail keeps both failures", async (t) => {
  const { path } = await folder(t);
  const publication = new Error("EIO: rename"), cleanup = new Error("EACCES: rm");
  const files: Files = { ...systemFiles, rename: async () => { throw publication; }, rm: async () => { throw cleanup; } };
  const outcome = await createDurableWrites(files).replace(path, "after").then(() => null, (error: unknown) => error);
  assert.ok(outcome instanceof AggregateError, "one rejection carries both");
  assert.deepEqual(outcome.errors, [publication, cleanup]);
});

test("a replacement says when it asks for the rename and when that succeeded, and neither when it never got there", async (t) => {
  const { path } = await folder(t);
  const failure = new Error("EIO: injected");
  const steps = async (fail: "nothing" | "writeFile" | "rename") => {
    const said: string[] = [];
    const files: Files = { ...systemFiles,
      writeFile: async (...args) => { if (fail === "writeFile") throw failure; return systemFiles.writeFile(...args); },
      rename: async (from, to) => { said.push("rename"); if (fail === "rename") throw failure; return systemFiles.rename(from, to); } };
    const ended = await createDurableWrites(files).replace(path, "after", () => said.push("published"), () => said.push("issued"))
      .then(() => null, (error: unknown) => error);
    assert.equal(ended, fail === "nothing" ? null : failure);
    return said;
  };
  assert.deepEqual(await steps("nothing"), ["issued", "rename", "published"]);
  assert.deepEqual(await steps("rename"), ["issued", "rename"]);
  assert.deepEqual(await steps("writeFile"), []);
});

test("a replacement that published but could not remove its temporary file rejects with that failure, and the file is published", async (t) => {
  const { path } = await folder(t);
  const cleanup = new Error("EACCES: rm");
  const files: Files = { ...systemFiles, rm: async () => { throw cleanup; } };
  await writeFile(path, "before");
  const outcome = await createDurableWrites(files).replace(path, "after").then(() => null, (error: unknown) => error);
  assert.equal(outcome, cleanup);
  assert.equal(await readFile(path, "utf8"), "after");
});
