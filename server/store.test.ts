import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { createCachedStore, createStore, StateUnreadable } from "./store";
import type { State, StateStore } from "./model";
import { claudeProvider } from "./gateway";
import { syncJobs } from "./operations";
import { StatusSchema } from "../shared/rpc";
import { cleanupScope, type CleanupScope } from "../tests/support/scope";
import { held } from "../tests/support/gate";
import { present } from "../tests/support/present";
import { anInstanceOf, sameAs } from "../tests/support/same";
import { readLegacyState, readState } from "../tests/support/stored-files";
import { diskOf } from "../tests/support/recorded-files";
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
  const inner: StateStore = {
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

test("repeated state reads are served from memory after the first read", async () => {
  const file = countingStore();
  const store = createCachedStore(file.inner);
  for (let i = 0; i < 5; i++) assert.deepEqual((await store.read()).disabled, ["a"]);
  assert.equal(file.counts.reads, 1);
});

test("a successful write is what later reads return, without reading the file again", async () => {
  const file = countingStore();
  const store = createCachedStore(file.inner);
  const state = await store.read();
  state.disabled.push("b");
  await store.write(state);
  assert.deepEqual((await store.read()).disabled, ["a", "b"]);
  assert.deepEqual(file.saved.disabled, ["a", "b"]);
  assert.equal(file.counts.reads, 1);
  assert.equal(file.counts.writes, 1);
});

test("a write before any read is cached too", async () => {
  const file = countingStore();
  const store = createCachedStore(file.inner);
  await store.write({ version: 1, disabled: ["z"], jobs: [], operations: [] });
  assert.deepEqual((await store.read()).disabled, ["z"]);
  assert.equal(file.counts.reads, 0);
});

test("a failed write leaves the last persisted snapshot readable", async () => {
  const file = countingStore();
  const store = createCachedStore(file.inner);
  const state = await store.read();
  state.disabled = ["never-persisted"];
  const full = new Error("disk full");
  file.failWrite(full);
  await assert.rejects(store.write(state), sameAs(full));
  assert.deepEqual((await store.read()).disabled, ["a"]);
  assert.deepEqual(file.saved.disabled, ["a"]);
});

test("callers cannot change the cached snapshot through a read or a written object", async () => {
  const file = countingStore();
  const store = createCachedStore(file.inner);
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

test("a read error is not cached: the next read asks the file again", async () => {
  const file = countingStore();
  const cold = createCachedStore(file.inner);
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
  const store = createCachedStore(file.inner);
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
  const missing = createCachedStore(createStore(path, diskOf(systemFiles)));
  assert.deepEqual(await missing.read(), { version: 1, disabled: [], jobs: [], operations: [] });
  await writeFile(join(root, "corrupt.json"), "{not json");
  const corrupt = createCachedStore(createStore(join(root, "corrupt.json"), diskOf(systemFiles)));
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
  const inner: StateStore = {
    read: () => {
      reads++;
      const reply = held<State>(scope);
      replies.push(reply);
      return reply.promise;
    },
    write: async () => {},
  };
  const store = createCachedStore(inner);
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
