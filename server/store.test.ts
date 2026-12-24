import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { createCachedStore, createStore, StateUnreadable, StateWriteUnknown, type Saved, type StateFile } from "./store";
import type { State } from "./model";
import { claudeProvider } from "./gateway";
import { syncJobs } from "./activity-history";
import { StatusSchema } from "../shared/rpc";
import { cleanupScope, type CleanupScope } from "../tests/support/scope";
import { held } from "../tests/support/gate";
import { present } from "../tests/support/present";
import { storedOperation } from "../tests/support/builders";
import { anInstanceOf, sameAs } from "../tests/support/same";
import { readLegacyState, readState } from "../tests/support/stored-files";
import { diskOf, recordedFiles } from "../tests/support/recorded-files";
import { createDurableWrites } from "./durable";
import { Stopped } from "./deadline";
import { heldFiles } from "../tests/support/files";
import { testReporter } from "../tests/support/report";
import { drainer } from "../tests/support/drained";
import { systemFiles } from "./files";

const released = new URL("../tests/fixtures/state-v1.0.2.json", import.meta.url);
// v1.0.2's own state schema, verbatim: what a rollback reads.
const V102StateSchema = z.object({
  version: z.literal(1),
  disabled: z.array(z.string()),
  jobs: z.array(
    z.object({
      agentId: z.string(),
      revision: z.string(),
      endedAt: z.number(),
      status: StatusSchema,
      detail: z.string(),
      attemptedAt: z.number().optional(),
      activityKey: z.string().optional(),
      sessionId: z.string().optional(),
      skip: z.object({
        id: z.string().min(1),
        dueAt: z.number(),
        sessionId: z.string().min(1),
      }).optional(),
    })
  ),
});

test("file store retains off policies and processed revisions across instances", async (t) => {
  const root = await cleanupScope(t).folder("compact-store-");
  const path = join(root, "state.json");
  const first = createStore(path, diskOf(systemFiles));
  assert.equal((await first.read()).jobs.length, 0);
  await writeFile(path, JSON.stringify({
    version: 1,
    disabled: ["a"],
    jobs: [
      {
        agentId: "a",
        revision: "revision",
        endedAt: 100,
        attemptedAt: 200,
        status: "completed",
        detail: "Completed",
      },
      {
        agentId: "b",
        revision: "skipped-revision",
        endedAt: 300,
        status: "skipped",
        detail: "This reservation skipped; session policy unchanged",
        skip: { id: "skip-id", dueAt: 1000, sessionId: "native-b" },
      },
    ],
  }));
  assert.deepEqual(await createStore(path, diskOf(systemFiles)).read(), await first.read());
  assert.match(present((await createStore(path, diskOf(systemFiles)).read()).jobs[0].operationId, "the job's operation"), /^legacy-[0-9a-f]{64}$/);
  assert.deepEqual((await createStore(path, diskOf(systemFiles)).read()).jobs[1].skip,
    { id: "skip-id", dueAt: 1000, sessionId: "native-b" });
  await writeFile(path, "{broken");
  await assert.rejects(first.read(), sameAs(anInstanceOf(StateUnreadable,
    { name: "StateUnreadable", path, cause: anInstanceOf(SyntaxError) })));
  assert.equal(await readFile(path, "utf8"), "{broken");
});

test("provider inheritance follows exact Claude root, rejects substring names and cycles", () => {
  const providers = {
    work: { extends: "team" },
    team: { extends: "claude" },
    a: { extends: "b" },
    b: { extends: "a" },
  };
  assert.equal(claudeProvider(providers, "work"), true);
  assert.equal(claudeProvider(providers, "claude"), true);
  assert.equal(claudeProvider(providers, "not-claude"), false);
  assert.equal(claudeProvider(providers, "a"), false);
});

test("migration expires old pending work while preserving settings-independent off choices and history", async (t) => {
  const root = await cleanupScope(t).folder("compact-store-migrate-");
  const path = join(root, "state.json");
  const store = createStore(path, diskOf(systemFiles));
  await writeFile(path, JSON.stringify({ version: 1, disabled: ["a"], jobs: [
    { agentId: "a", revision: "old", endedAt: 1_000_000, status: "scheduled", detail: "Old reservation" },
    { agentId: "b", revision: "done", endedAt: 100, status: "completed", detail: "Completed" },
    { agentId: "c", revision: "new", endedAt: 1_000_000, status: "scheduled", detail: "Native reservation",
      activityKey: "launch:generation:1", sessionId: "native" },
  ] }));
  const restored = await store.read();
  assert.deepEqual(restored.disabled, ["a"]);
  assert.equal(restored.jobs[0].status, "expired");
  assert.equal(restored.jobs[1].status, "completed");
  assert.equal(restored.jobs[2].status, "scheduled");
});

test("the state v1.0.2 really wrote migrates to legacy history and keeps every guard", async (t) => {
  const root = await cleanupScope(t).folder("compact-v1.0.2-");
  const path = join(root, "state.json");
  const legacy = await readLegacyState(fileURLToPath(released));
  await writeFile(path, JSON.stringify(legacy));
  const store = createStore(path, diskOf(systemFiles)), migrated = await store.read();
  assert.deepEqual(await store.read(), migrated, "migration IDs must be deterministic");
  const byAgent = (id: string) => migrated.operations.find(op => op.agentId === id);
  assert.deepEqual(migrated.operations.map(op => op.agentId).sort(), ["automatic", "failed", "interrupted", "manual"]);
  // v1.0.2 did not record who asked; nothing pretends to know.
  assert(migrated.operations.every(op => op.kind === "legacy" && op.result?.code === "legacy_outcome"));
  assert.equal(byAgent("interrupted")?.state, "unknown");
  assert.equal(byAgent("failed")?.state, "failed");
  assert.equal(byAgent("manual")?.state, "succeeded");
  assert.deepEqual(migrated.disabled, ["off"]);
  const job = (id: string) => present(migrated.jobs.find(entry => entry.agentId === id), `${id}'s job`);
  assert.equal(job("reserved").status, "scheduled");
  assert.deepEqual(job("skipped").skip,
    present(legacy.jobs.find(entry => entry.agentId === "skipped"), "the skipped legacy job").skip);
  await store.write(syncJobs(migrated));
  const written = await readState(path);
  assert.equal(written.version, 1, "additive fields keep the version v1.0.2 reads");
  assert.deepEqual(await createStore(path, diskOf(systemFiles)).read(), migrated);
  await assert.rejects(store.write({ ...migrated, operations: [migrated.operations[0], migrated.operations[0]] }),
    sameAs(anInstanceOf(z.ZodError)));
  assert.deepEqual(await createStore(path, diskOf(systemFiles)).read(), migrated, "invalid write must not replace saved state");
  await writeFile(path, JSON.stringify({ ...written, version: 2 }));
  await assert.rejects(store.read(), sameAs(anInstanceOf(StateUnreadable, { path })));
});

test("a rollback to v1.0.2 reads our state, keeps attempted activities guarded and rolls forward again", async (t) => {
  const root = await cleanupScope(t).folder("compact-rollback-");
  const path = join(root, "state.json");
  const target = { sessionId: "native-a", activityKey: "launch:generation:1" };
  const operation = (id: string, state: "succeeded" | "expired" | "requested") => ({ id, agentId: id, revision: "rev", target,
    kind: "manual" as const, state, createdAt: 50, updatedAt: 60, inputFingerprint: "f",
    result: state === "requested" ? null : { code: state, message: state } });
  const state = syncJobs({ version: 1, disabled: ["off"], operations: ["succeeded", "expired", "requested"]
    .map(entry => operation(entry, entry as "succeeded")), jobs: ["succeeded", "expired", "requested"].map(id => ({
    agentId: id, revision: "rev", endedAt: 10, status: "scheduled" as const, detail: "", operationId: id,
    sessionId: "native-a", activityKey: "launch:generation:1" })) });
  await createStore(path, diskOf(systemFiles)).write(state);
  // What v1.0.2 sees: its schema accepts the file and drops what it does not know.
  const seen = V102StateSchema.parse(JSON.parse(await readFile(path, "utf8")));
  const job = (id: string) => present(seen.jobs.find(entry => entry.agentId === id), `${id}'s job`);
  assert.deepEqual([job("succeeded").status, job("succeeded").attemptedAt], ["completed", 50], "v1.0.2 will not repeat it");
  assert.deepEqual([job("expired").status, job("expired").attemptedAt], ["expired", undefined], "v1.0.2 may retry it manually");
  assert.equal(job("requested").status, "running", "v1.0.2 recovers it as unknown, never resends");
  assert.equal("operations" in seen, false);
  // v1.0.2 writes the file back without operations; this release migrates it again.
  await writeFile(path, JSON.stringify(seen));
  const forward = await createStore(path, diskOf(systemFiles)).read();
  assert.deepEqual(forward.disabled, ["off"]);
  assert.deepEqual(forward.operations.map(op => [op.agentId, op.kind, op.state]),
    [["succeeded", "legacy", "succeeded"], ["requested", "legacy", "unknown"]]);
});

// A store that counts what reaches the file, standing in for the file store.
function countingStore(initial: State = { version: 1, disabled: ["a"], jobs: [], operations: [] }) {
  let saved = structuredClone(initial);
  const counts = { reads: 0, writes: 0 };
  let failRead: Error | null = null, failWrite: Error | null = null;
  let gate: Promise<void> | null = null;
  const inner: StateFile = {
    async read() {
      counts.reads++;
      const snapshot = structuredClone(saved);
      if (gate) await gate;
      if (failRead) throw failRead;
      return snapshot;
    },
    async write(state) {
      counts.writes++;
      if (failWrite) throw failWrite;
      saved = structuredClone(state);
      return { kind: "saved" };
    },
  };
  return {
    inner, counts,
    get saved() { return saved; },
    failRead(error: Error | null) { failRead = error; },
    failWrite(error: Error | null) { failWrite = error; },
    hold(scope: CleanupScope) { const step = held<void>(scope); gate = step.promise; return () => { gate = null; step.resolve(); }; },
  };
}

test("a stored retry time is kept for unsent work and dropped from work that may have been sent", async (t) => {
  const root = await cleanupScope(t).folder("compact-store-");
  const path = join(root, "state.json");
  // Earlier releases left the retry time on work they then sent. A marker of
  // time 0 is a marker too.
  const pending = (id: string, evidence?: { dispatchStartedAt: number }) => storedOperation({ id, state: evidence ? "observing" : "requested",
    sendBy: 10_000, attempt: 1, nextAttemptAt: 5_000, ...(evidence ? { evidence } : {}) });
  await writeFile(path, JSON.stringify({ version: 1, disabled: [], jobs: [],
    operations: [pending("unsent"), pending("sent", { dispatchStartedAt: 4_000 }), pending("sent-at-0", { dispatchStartedAt: 0 })] }));
  const store = createStore(path, diskOf(systemFiles));
  const retries = (state: State) => state.operations.map(({ id, nextAttemptAt }) => [id, nextAttemptAt]);
  const expected = [["unsent", 5_000], ["sent", undefined], ["sent-at-0", undefined]];
  const state = await store.read();
  assert.deepEqual(retries(state), expected);
  await store.write(state);
  assert.deepEqual(retries(await readState(path)), expected, "the next save leaves the file without it");
});

test("repeated state reads are served from memory after the first read", async (t) => {
  const file = countingStore();
  const store = createCachedStore(file.inner, testReporter(cleanupScope(t)));
  for (let i = 0; i < 5; i++) assert.deepEqual((await store.read()).disabled, ["a"]);
  assert.equal(file.counts.reads, 1);
});

test("a successful write is what later reads return, without reading the file again", async (t) => {
  const file = countingStore();
  const store = createCachedStore(file.inner, testReporter(cleanupScope(t)));
  const state = await store.read();
  state.disabled.push("b");
  await store.write(state);
  assert.deepEqual((await store.read()).disabled, ["a", "b"]);
  assert.deepEqual(file.saved.disabled, ["a", "b"]);
  assert.equal(file.counts.reads, 1);
  assert.equal(file.counts.writes, 1);
});

test("a write before any read is cached too", async (t) => {
  const file = countingStore();
  const store = createCachedStore(file.inner, testReporter(cleanupScope(t)));
  await store.write({ version: 1, disabled: ["z"], jobs: [], operations: [] });
  assert.deepEqual((await store.read()).disabled, ["z"]);
  assert.equal(file.counts.reads, 0);
});

test("a write that did not land leaves the last persisted snapshot readable", async (t) => {
  const file = countingStore();
  const store = createCachedStore(file.inner, testReporter(cleanupScope(t)));
  const state = await store.read();
  state.disabled = ["never-persisted"];
  const full = new Error("disk full");
  file.failWrite(full);
  await assert.rejects(store.write(state), sameAs(full));
  assert.deepEqual((await store.read()).disabled, ["a"]);
  assert.equal(file.counts.reads, 1, "the file did not change, so what was read of it still holds");
  assert.deepEqual(file.saved.disabled, ["a"]);
});

test("callers cannot change the cached snapshot through a read or a written object", async (t) => {
  const file = countingStore();
  const store = createCachedStore(file.inner, testReporter(cleanupScope(t)));
  const first = await store.read();
  first.disabled.push("mutated-after-read");
  assert.deepEqual((await store.read()).disabled, ["a"]);
  const next = await store.read();
  next.disabled = ["written"];
  await store.write(next);
  next.disabled.push("mutated-after-write");
  assert.deepEqual((await store.read()).disabled, ["written"]);
  const a = await store.read(), b = await store.read();
  assert.notEqual(a, b);
  assert.notEqual(a.disabled, b.disabled);
});

test("a read error is not cached: the next read asks the file again", async (t) => {
  const file = countingStore();
  const cold = createCachedStore(file.inner, testReporter(cleanupScope(t)));
  const unreadable = new Error("EIO: state file");
  file.failRead(unreadable);
  await assert.rejects(cold.read(), sameAs(unreadable));
  await assert.rejects(cold.read(), sameAs(unreadable));
  file.failRead(null);
  assert.deepEqual((await cold.read()).disabled, ["a"]);
  assert.equal(file.counts.reads, 3);
});

test("a write that lands while the first read is in flight is not replaced by that older read", async (t) => {
  const file = countingStore();
  const store = createCachedStore(file.inner, testReporter(cleanupScope(t)));
  const release = file.hold(cleanupScope(t));
  const stale = store.read();
  await store.write({ version: 1, disabled: ["newer"], jobs: [], operations: [] });
  release();
  assert.deepEqual((await stale).disabled, ["a"], "the in-flight read still answers with what it read");
  assert.deepEqual((await store.read()).disabled, ["newer"]);
});

test("the cached file store keeps today's unreadable-state failure and missing-file default", async (t) => {
  const root = await cleanupScope(t).folder("compact-cached-store-");
  const path = join(root, "state.json");
  const missing = createCachedStore(createStore(path, diskOf(systemFiles)), testReporter(cleanupScope(t)));
  assert.deepEqual(await missing.read(), { version: 1, disabled: [], jobs: [], operations: [] });
  await writeFile(join(root, "corrupt.json"), "{not json");
  const corrupt = createCachedStore(createStore(join(root, "corrupt.json"), diskOf(systemFiles)), testReporter(cleanupScope(t)));
  const unreadable = anInstanceOf(StateUnreadable, { path: join(root, "corrupt.json"), cause: anInstanceOf(SyntaxError) });
  await assert.rejects(corrupt.read(), sameAs(unreadable));
  await assert.rejects(corrupt.read(), sameAs(unreadable));
  await writeFile(join(root, "corrupt.json"), JSON.stringify({ version: 1, disabled: ["x"], jobs: [], operations: [] }));
  assert.deepEqual((await corrupt.read()).disabled, ["x"]);
});

test("a read error clears a snapshot that a concurrent read cached, so the next read asks the file", async (t) => {
  const scope = cleanupScope(t);
  const unreadable = new Error("EIO: state file");
  const replies: ReturnType<typeof held<State>>[] = [];
  let reads = 0;
  const inner: StateFile = {
    read: () => {
      reads++;
      const reply = held<State>(scope);
      replies.push(reply);
      return reply.promise;
    },
    write: async () => ({ kind: "saved" }),
  };
  const store = createCachedStore(inner, testReporter(cleanupScope(t)));
  const first = store.read(), second = store.read();
  replies[0].resolve({ version: 1, disabled: ["cached"], jobs: [], operations: [] });
  assert.deepEqual((await first).disabled, ["cached"]);
  replies[1].reject(unreadable);
  await assert.rejects(second, sameAs(unreadable));
  const third = store.read();
  assert.equal(reads, 3, "the read after an error goes to the file again");
  replies[2].reject(unreadable);
  await assert.rejects(third, sameAs(unreadable));
});

// One conversation's request about to be sent, and the same request with its
// dispatch marker, as the worker saves them.
const unsent: State = { version: 1, disabled: [], jobs: [], operations: [{ id: "op", agentId: "a", revision: "rev",
  target: { sessionId: "native-a", activityKey: null }, kind: "manual", state: "dispatching", createdAt: 1_000,
  updatedAt: 1_000, inputFingerprint: "f", owner: "worker", attempt: 1, result: null }] };
const marked: State = { ...unsent, operations: [{ ...unsent.operations[0], state: "observing", updatedAt: 2_000,
  evidence: { dispatchStartedAt: 2_000 } }] };

// The cached store on real files, with what it saved and reported since the
// request was saved.
async function savedRequest(t: TestContext) {
  const scope = cleanupScope(t);
  const path = join(await scope.folder("compact-committed-"), "state.json");
  const { files, holdWrite, holdRemove, holdRename, failRename, failRead } = heldFiles(scope);
  const recorded = recordedFiles(files);
  const writes = createDurableWrites(recorded.files);
  const reporter = testReporter(scope);
  const saves: { before: State | null; after: State }[] = [];
  const store = createCachedStore(createStore(path, { files: recorded.files, writes }), reporter,
    (before, after) => saves.push({ before, after }));
  await store.write(unsent);
  assert.deepEqual(saves.splice(0), [{ before: null, after: unsent }]);
  // How often the state file was read since the request was saved.
  const before = recorded.calls.length;
  return { path, store, reporter, saves, writes, holdWrite: () => holdWrite(path), holdRemove: () => holdRemove(path), holdRename: () => holdRename(path),
    failRename: (error: Error, landed: boolean) => failRename(path, error, landed),
    failRead: (...errors: Error[]) => failRead(path, ...errors),
    get fileReads() { return recorded.calls.slice(before).filter(name => name === "readFile").length; } };
}

test("a save that replaced the file is kept when its temporary file cannot be removed, and the next save builds on it", async (t) => {
  const drained = drainer();
  const f = await savedRequest(t);
  const removal = f.holdRemove();
  let ended = false;
  const saving = f.store.write(marked).finally(() => { ended = true; });
  await removal.reached;
  assert.deepEqual(await f.store.read(), marked, "read back as soon as the file is replaced");
  await drained();
  assert.equal(ended, false, "the save waits for the whole replacement");
  assert.deepEqual(f.saves, []);
  const failure = new Error("EACCES: temporary file");
  removal.fail(failure);
  await saving;
  f.reporter.assertReports([{ subject: "state", error: failure }]);
  assert.deepEqual(f.saves, [{ before: unsent, after: marked }], "one save is announced once");
  const next = await f.store.read();
  next.disabled.push("b");
  await f.store.write(next);
  assert.deepEqual(await readState(f.path), { ...marked, disabled: ["b"] }, "another conversation's change keeps the marker");
  assert.deepEqual(await f.store.read(), { ...marked, disabled: ["b"] });
  assert.equal(f.fileReads, 0, "a rename that succeeded needs no look at the file");
});

test("a save whose rename failed though the file holds what it wrote is saved, and its failures are reported once", async (t) => {
  const f = await savedRequest(t);
  const failure = new Error("EIO: rename"), cleanup = new Error("EACCES: temporary file");
  f.failRename(failure, true);
  const removal = f.holdRemove();
  const saving = f.store.write(marked);
  await removal.reached;
  assert.deepEqual(await f.store.read(), unsent, "not taken for saved before the file was looked at");
  removal.fail(cleanup);
  await saving;
  f.reporter.assertReports([{ subject: "state", error: failure }, { subject: "state", error: cleanup }]);
  assert.deepEqual(f.saves, [{ before: unsent, after: marked }]);
  assert.deepEqual(await f.store.read(), marked);
  assert.equal(f.fileReads, 1, "the file is compared once and then served from memory");
  assert.deepEqual(await readState(f.path), marked);
});

test("a save whose rename failed and whose bytes the file does not hold fails as the write did, and the state stays as it was", async (t) => {
  const failure = new Error("EIO: rename");
  const cases: [string, (path: string) => Promise<void>][] = [
    ["the earlier state", async () => {}],
    // The same state in another form is not what this save wrote.
    ["the same state written otherwise", path => writeFile(path, JSON.stringify(marked))],
    ["no file", path => rm(path)],
  ];
  for (const [what, arrange] of cases) {
    const f = await savedRequest(t);
    await arrange(f.path);
    f.failRename(failure, false);
    await assert.rejects(f.store.write(marked), sameAs(failure), what);
    assert.deepEqual(f.saves, [], `${what}: a save that failed is not announced`);
    f.reporter.assertReports([], what);
    assert.deepEqual(await f.store.read(), unsent, what);
    assert.equal(f.fileReads, 1, `${what}: the comparison is the only read`);
  }
});

for (const landed of [false, true]) {
  test(`a save whose rename failed ${landed ? "after" : "before"} it replaced a file that cannot be read is unknown, and the next reads ask the file`, async (t) => {
    const f = await savedRequest(t);
    const failure = new Error("EIO: rename"), compared = new Error("EIO: compared"), unreadable = new Error("EIO: state file");
    f.failRename(failure, landed);
    f.failRead(compared, unreadable);
    await assert.rejects(f.store.write(marked), sameAs(anInstanceOf(StateWriteUnknown, { path: f.path, errors: [failure, compared] })));
    assert.deepEqual(f.saves, []);
    f.reporter.assertReports([]);
    await assert.rejects(f.store.read(), sameAs(anInstanceOf(StateUnreadable, { path: f.path, cause: unreadable })));
    assert.deepEqual(await f.store.read(), landed ? marked : unsent);
  });
}

test("a stop before a failed rename is compared starts no read, and the save stays unknown", async (t) => {
  const f = await savedRequest(t);
  const rename = f.holdRename();
  const failure = new Error("EIO: rename");
  const saving = assert.rejects(f.store.write(marked), sameAs(anInstanceOf(StateWriteUnknown,
    { path: f.path, errors: [failure, anInstanceOf(Stopped)] })));
  await rename.reached;
  const torndown: unknown[] = [];
  f.writes.close(error => { torndown.push(error); });
  rename.fail(failure);
  await saving;
  await f.writes.drain();
  assert.equal(f.fileReads, 0);
  assert.ok(torndown.includes(failure), "the teardown still gets the failure");
});

test("a save whose issued rename failed is saved when the file held the same bytes before", async (t) => {
  const f = await savedRequest(t);
  const failure = new Error("EIO: rename");
  f.failRename(failure, false);
  await f.store.write(unsent);
  f.reporter.assertReports([{ subject: "state", error: failure }]);
  assert.deepEqual(f.saves, [{ before: unsent, after: unsent }]);
  assert.deepEqual(await f.store.read(), unsent);
  assert.equal(f.fileReads, 1);
});

test("a save that failed before it asked for its rename never landed, though the file already holds the same state", async (t) => {
  const f = await savedRequest(t);
  const write = f.holdWrite();
  const failure = new Error("ENOSPC: temporary file");
  const failing = assert.rejects(f.store.write(unsent), sameAs(failure));
  await write.reached;
  write.fail(failure);
  await failing;
  const fenced = f.holdWrite();
  const stopping = assert.rejects(f.store.write(unsent), sameAs(anInstanceOf(Stopped)));
  await fenced.reached;
  f.writes.close(() => {});
  fenced.release();
  await stopping;
  assert.equal(f.fileReads, 0);
  assert.deepEqual(f.saves, []);
  f.reporter.assertReports([]);
});

test("the state file says once that it holds the state, also when only its bytes tell", async (t) => {
  const scope = cleanupScope(t);
  const path = join(await scope.folder("compact-store-"), "state.json");
  const { files, failRename } = heldFiles(scope);
  const file = createStore(path, diskOf(files));
  const failure = new Error("EIO: rename");
  let published = 0;
  assert.deepEqual(await file.write(unsent, () => { published++; }), { kind: "saved" });
  assert.equal(published, 1);
  failRename(path, failure, true);
  const saved = await file.write(marked, () => { published++; });
  assert.ok(saved.kind === "saved-with-failure" && saved.error === failure);
  assert.equal(published, 2);
});

test("a save is compared with what was known when it began, not with a read of its own bytes", async (t) => {
  const scope = cleanupScope(t);
  const landing = held<void>(scope);
  const saves: (State | null)[][] = [];
  const store = createCachedStore({
    read: async () => structuredClone(marked),
    write: async (_state, published): Promise<Saved> => {
      await landing.promise;
      published?.();
      return { kind: "saved" };
    },
  }, testReporter(scope), (before, after) => saves.push([before, after]));
  const saving = store.write(marked);
  assert.deepEqual(await store.read(), marked, "read from the file while the write was ending");
  landing.resolve();
  await saving;
  assert.deepEqual(saves, [[null, marked]], "what it replaced is not known, so everything may have changed");
});

test("what a save writes and what is read back are the state it was given, whatever its caller changes meanwhile", async (t) => {
  const f = await savedRequest(t);
  const given = structuredClone(marked);
  const saving = f.store.write(given);
  given.disabled.push("changed-meanwhile");
  await saving;
  assert.deepEqual(await readState(f.path), marked);
  assert.deepEqual(await f.store.read(), marked);
});

test("reads that began before the file was replaced neither undo the save nor survive a later read failure", async (t) => {
  const scope = cleanupScope(t);
  const reads: ReturnType<typeof held<State>>[] = [];
  const removal = held<Saved>(scope);
  const reporter = testReporter(scope);
  const saves: (State | null)[][] = [];
  const store = createCachedStore({
    read: () => {
      const reply = held<State>(scope);
      reads.push(reply);
      return reply.promise;
    },
    write: (_state, published) => {
      published?.();
      return removal.promise;
    },
  }, reporter, (before, after) => saves.push([before, after]));
  const stale = store.read(), failing = store.read();
  const saving = store.write(marked);
  reads[0].resolve(structuredClone(unsent));
  assert.deepEqual(await stale, unsent, "the older read answers with what it read");
  assert.deepEqual(await store.read(), marked);
  assert.equal(reads.length, 2, "the saved state is served from memory");
  const unreadable = new Error("EIO: state file"), failure = new Error("EACCES: temporary file");
  reads[1].reject(unreadable);
  await assert.rejects(failing, sameAs(unreadable));
  removal.resolve({ kind: "saved-with-failure", error: failure });
  await saving;
  reporter.assertReports([{ subject: "state", error: failure }]);
  assert.deepEqual(saves, [[null, marked]]);
  const next = store.read();
  assert.equal(reads.length, 3, "the end of the save does not put back what the failed read dropped");
  reads[2].resolve(structuredClone(marked));
  assert.deepEqual(await next, marked);
});

test("a read that began before a save with an unknown outcome is not kept when it ends after it", async (t) => {
  const file = countingStore();
  const store = createCachedStore(file.inner, testReporter(cleanupScope(t)));
  const release = file.hold(cleanupScope(t));
  const older = store.read();
  const failure = new StateWriteUnknown("state.json", [new Error("EIO: rename"), new Error("EIO: state file")]);
  file.failWrite(failure);
  await assert.rejects(store.write({ version: 1, disabled: ["newer"], jobs: [], operations: [] }), sameAs(failure));
  release();
  assert.deepEqual((await older).disabled, ["a"], "the older read answers with what it read");
  await store.read();
  assert.equal(file.counts.reads, 2, "the next read asks the file");
});

test("a blocked reservation reads back with its reason code; records without one, or from a rollback, still load", async (t) => {
  const root = await cleanupScope(t).folder("compact-blocked-");
  const path = join(root, "state.json");
  const job = (agentId: string, blockedReason?: string) => ({ agentId, revision: "rev", endedAt: 10,
    status: "blocked" as const, detail: "Claude observer unavailable", ...(blockedReason ? { blockedReason } : {}) });
  // Written before codes existed, and by a later release that added a code.
  await writeFile(path, JSON.stringify({ version: 1, disabled: [], operations: [],
    jobs: [job("old"), job("newer", "added_later")] }));
  const loaded = await createStore(path, diskOf(systemFiles)).read();
  assert.deepEqual(loaded.jobs.map(entry => entry.blockedReason), [undefined, "added_later"]);
  loaded.jobs.push(job("current", "observer_missing"));
  await createStore(path, diskOf(systemFiles)).write(loaded);
  assert.equal((await createStore(path, diskOf(systemFiles)).read()).jobs[2].blockedReason, "observer_missing");
  // A rollback drops the code and keeps the reservation.
  assert.equal(V102StateSchema.parse(JSON.parse(await readFile(path, "utf8"))).jobs.length, 3);
});
