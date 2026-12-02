import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createDurableWrites, type DurableFiles } from "./durable";
import { createScheduler } from "./scheduler";
import { Stopped } from "./deadline";
import { createCachedStore, createStore } from "./store";
import type { Gateway, Observation, State } from "./model";
import { DEFAULT_SETTINGS } from "../shared/settings";
import { HISTORY_RETENTION_MS } from "./retention";
import { cleanupScope, type CleanupScope } from "../tests/support/scope";
import { testReporter, type TestReporter } from "../tests/support/report";
import { changes } from "../tests/support/changes";
import { drainer } from "../tests/support/drained";
import { fakeTimers } from "../tests/support/timers";
import { heldFiles } from "../tests/support/files";
import { gate } from "../tests/support/gate";
import { present } from "../tests/support/present";
import { paseoHome, pluginHost } from "../tests/support/plugin-host";
import contribute from "../index.server";
import { createHash } from "node:crypto";
import type { PluginSessionOpenRequest } from "@getpaseo/plugin/server";

// A plugin reload under one daemon: the host stops the old instance, which
// closes its durable writes and drains them, and starts the next one only once
// that has ended. These tests play that handoff with two instances on one
// state file and check what the next instance finds and keeps.
const agent: Observation = { agentId: "a", title: null, workspace: "/work", provider: "claude",
  revision: new Date(1_000_000).toISOString(), tokens: 210_000, eligible: true, idle: true, sessionId: "native-a" };
const native = { id: "op", launchId: "launch", generation: "generation", sessionId: "native-a", revision: 1 };

function instance(scope: CleanupScope, path: string, files?: DurableFiles, gateway: Partial<Gateway> = {},
  reporter: TestReporter = testReporter(scope), options: Partial<Parameters<typeof createScheduler>[0]> = {}) {
  const writes = createDurableWrites(files);
  const scheduler = createScheduler({
    store: createCachedStore(createStore(path, writes)),
    gateway: { list: async () => {}, refresh: async () => structuredClone(agent),
      compact: async () => ({ status: "completed", detail: "done" }), ...gateway },
    settings: async () => ({ ...DEFAULT_SETTINGS }),
    now: () => 1_000_000,
    timers: fakeTimers(),
    reporter,
    ...options,
  });
  scope.defer(() => scheduler.stop());
  // What the plugin's cleanup does: close the writes, stop, then drain. The
  // failures the writes hand over once closed are kept in `torndown`.
  const torndown: unknown[] = [];
  const stop = () => { writes.close(error => { torndown.push(error); }); scheduler.stop(); return writes.drain(); };
  return { writes, scheduler, stop, torndown };
}
const stored = async (path: string): Promise<State> => JSON.parse(await readFile(path, "utf8"));

test("a state write already issued when the plugin stops lands before the next instance starts", async (t) => {
  const scope = cleanupScope(t);
  const path = join(await scope.folder("compact-shutdown-"), "state.json");
  const { files, holdRename } = heldFiles(scope);
  const drained = drainer();
  const old = instance(scope, path, files);
  await old.scheduler.ready;
  const held = holdRename(path);
  // The stop ends the caller's wait, though the rename it issued still lands.
  const toggling = assert.rejects(old.scheduler.toggle("old", false), Stopped);
  await held.reached;
  let stopped = false;
  const stopping = old.stop().then(() => { stopped = true; });
  await drained();
  assert.equal(stopped, false, "stopping waits for the issued rename");
  held.release();
  await stopping;
  await toggling;
  const next = instance(scope, path);
  await next.scheduler.ready;
  await next.scheduler.toggle("new", false);
  assert.deepEqual((await stored(path)).disabled.sort(), ["new", "old"]);
});

test("a state write not yet published when the plugin stops is never published", async (t) => {
  const scope = cleanupScope(t);
  const path = join(await scope.folder("compact-shutdown-"), "state.json");
  const { files, holdWrite } = heldFiles(scope);
  const old = instance(scope, path, files);
  await old.scheduler.ready;
  const held = holdWrite(path);
  const toggling = assert.rejects(old.scheduler.toggle("old", false), Stopped);
  await held.reached;
  const stopping = old.stop();
  held.release();
  await stopping;
  await toggling;
  assert.deepEqual((await stored(path)).disabled, [], "the fenced write left the file as it was");
  const next = instance(scope, path);
  await next.scheduler.ready;
  await next.scheduler.toggle("new", false);
  assert.deepEqual((await stored(path)).disabled, ["new"]);
});

for (const save of ["checkpoint", "marker"] as const) for (const phase of ["issued", "unpublished"] as const) {
  test(`a worker ${save === "marker" ? "dispatch marker" : "checkpoint"} ${phase === "issued" ? "already issued" : "not yet published"} when the plugin stops cannot replace the next instance's state`, async (t) => {
    const scope = cleanupScope(t);
    const path = join(await scope.folder("compact-shutdown-"), "state.json");
    const { files, holdRename, holdWrite } = heldFiles(scope);
    // The save's hold, armed as the worker reaches the save.
    let held: ReturnType<typeof holdWrite> | undefined, saveEnded: unknown = null;
    const armed = changes();
    const old = instance(scope, path, files, {
      compact: async (_agentId, _expected, execution) => {
        held = phase === "issued" ? holdRename(path) : holdWrite(path);
        armed.changed();
        const evidence = { native: { ...native, id: execution.id } };
        saveEnded = await (save === "marker" ? execution.dispatch(evidence, new AbortController().signal)
          : execution.checkpoint(evidence)).then(() => "saved", (error: unknown) => error);
        return { status: "unknown", detail: "stopped" };
      },
    });
    await old.scheduler.ready;
    const accepted = await old.scheduler.compactNow("a", present(agent.revision, "a's revision"), "op");
    assert.equal(accepted.status, "running");
    await armed.until(() => held !== undefined);
    const hold = present(held, "the save's hold");
    await hold.reached;
    const stopping = old.stop();
    hold.release();
    await stopping;
    assert.ok(saveEnded instanceof Stopped, `the stopped worker's wait on its save ends with the stop, not ${String(saveEnded)}`);
    // The next instance never sends work its predecessor may have sent.
    let sends = 0;
    const next = instance(scope, path, undefined, { compact: async () => { sends++; return { status: "completed", detail: "done" }; } });
    await next.scheduler.ready;
    await next.scheduler.toggle("new", false);
    const state = await stored(path);
    assert.deepEqual(state.disabled, ["new"], "the next instance's change is kept");
    const operation = present(state.operations.find(entry => entry.id === "op"), "the operation");
    if (phase === "issued") assert.equal(operation.evidence?.native?.id, "op", "the issued save landed before the handoff");
    else assert.equal(operation.evidence?.native, undefined, "the fenced save was never published");
    if (save === "marker" && phase === "issued") {
      assert.equal(operation.evidence?.dispatchStartedAt, 1_000_000, "the marker landed with the time the worker admitted it at");
      assert.equal(operation.state, "observing");
      await next.scheduler.tick();
      assert.equal(sends, 0, "a request whose marker landed is observed, never resent");
    }
  });
}

test("at startup, requests an earlier instance left prepared are retired against the stored operations", async (t) => {
  const scope = cleanupScope(t);
  const path = join(await scope.folder("compact-shutdown-"), "state.json");
  const operation = (id: string, state: State["operations"][number]["state"], marked: boolean, preparation?: string) => ({
    id, agentId: "a", revision: present(agent.revision, "a's revision"), target: { sessionId: "native-a", activityKey: null }, kind: "manual",
    state, createdAt: 1, updatedAt: 1, inputFingerprint: null, sendBy: 2_000_000,
    result: ["requested", "dispatching", "observing"].includes(state) ? null : { code: "unknown", message: "ended" },
    evidence: { native: { ...native, id, ...(preparation ? { preparation } : {}) }, ...(marked ? { dispatchStartedAt: 999_000 } : {}) },
  });
  await writeFile(path, JSON.stringify({ version: 1, disabled: [], jobs: [], operations: [
    operation("observed", "observing", true, "p"), operation("unsent", "dispatching", false, "p"),
    operation("finished", "unknown", true, "p") ] }));
  const decisions = new Map<string, unknown>();
  const recovery = changes();
  let recovered = false;
  const next = instance(scope, path, undefined, {
    recover: async decide => {
      for (const id of ["observed", "unsent", "finished", "missing"]) decisions.set(id, decide({ id, preparation: "p" }));
      recovered = true;
      recovery.changed();
    },
  });
  await next.scheduler.ready;
  await recovery.until(() => recovered);
  assert.deepEqual(Object.fromEntries(decisions), {
    observed: null, unsent: { sent: false }, finished: { sent: true }, missing: { sent: false },
  });
});

test("startup recovery decides against the operations left after history cleanup", async (t) => {
  const scope = cleanupScope(t);
  const path = join(await scope.folder("compact-shutdown-"), "state.json");
  const now = 1_000_000 + HISTORY_RETENTION_MS + 1;
  // Finished and sent long enough ago that startup's history cleanup removes it.
  await writeFile(path, JSON.stringify({ version: 1, disabled: [], jobs: [], operations: [{
    id: "old", agentId: "a", revision: present(agent.revision, "a's revision"), target: { sessionId: "native-a", activityKey: null },
    kind: "manual", state: "unknown", createdAt: 1, updatedAt: 1, inputFingerprint: null, sendBy: 2,
    result: { code: "unknown", message: "ended" },
    evidence: { native: { ...native, id: "old", preparation: "p" }, dispatchStartedAt: 1 } }] }));
  const recovery = changes();
  const decisions: unknown[] = [];
  instance(scope, path, undefined, { recover: async decide => {
    decisions.push(decide({ id: "old", preparation: "p" }));
    recovery.changed();
  } }, undefined, { now: () => now, receipts: { remove: async () => {}, sweep: async () => {} } });
  await recovery.until(() => decisions.length > 0);
  assert.deepEqual(decisions, [{ sent: false }], "an operation no longer retained is retired as unsent");
  assert.deepEqual((await stored(path)).operations, []);
});

test("a startup recovery held at the file system holds no state change, and its failures are reported once it ends", async (t) => {
  const scope = cleanupScope(t);
  const path = join(await scope.folder("compact-shutdown-"), "state.json");
  const held = gate(scope);
  const signal = changes();
  const reporter = testReporter(scope, signal.changed);
  const failure = new Error("one conversation's request could not be read");
  const next = instance(scope, path, undefined, {
    recover: async () => {
      await held.pass();
      throw failure;
    },
  }, reporter);
  await held.reached;
  await next.scheduler.ready;
  await next.scheduler.toggle("other", false);
  assert.deepEqual((await stored(path)).disabled, ["other"], "a state change does not wait for the held recovery");
  held.release();
  await signal.until(() => reporter.reports.length > 0);
  reporter.assertReports([{ subject: "recovery", error: failure }]);
});

// The plugin itself, as Paseo runs it: the cleanup contribute() returns is the
// stop the host awaits before it starts the next instance.
async function plugin(scope: CleanupScope, files: DurableFiles) {
  const home = await paseoHome(scope, "compact-cleanup-");
  const { server, hook } = pluginHost();
  // What the plugin logs; a test fails on an entry it did not expect.
  const reporter = testReporter(scope);
  const cleanup = contribute(server, { files, log: reporter.log });
  let stopping: Promise<void> | undefined;
  const stop = () => stopping ??= cleanup();
  scope.defer(stop);
  type Before = (input: { request: PluginSessionOpenRequest }, context: unknown) => Promise<PluginSessionOpenRequest>;
  const request = { agentId: "a", workspaceId: "w", provider: "claude", purpose: "interactive", reason: "create",
    cwd: home, title: "Conversation", labels: {}, metadata: {}, background: false, tools: [], mcpServers: {},
    env: {} } as PluginSessionOpenRequest;
  const paseo = { config: { get: async () => ({ config: { providers: {} } }) } };
  const manifest = join(home, "plugin-data", "auto-compact-for-claude", "observers",
    createHash("sha256").update("a").digest("hex"), "current.json");
  return { open: () => hook<Before>("agent.open.before")({ request }, { paseo }), request, manifest, stop, reporter };
}

test("the plugin's stop resolves only once a write it had already issued has landed", async (t) => {
  const scope = cleanupScope(t);
  const { files, holdRename } = heldFiles(scope);
  const f = await plugin(scope, files);
  const held = holdRename(f.manifest);
  const opening = f.open();
  await held.reached;
  // Whether the rename had landed at the moment the stop resolved.
  const stopped = f.stop().then(() => held.landed());
  held.release();
  assert.equal(await stopped, true, "the stop waited for the issued rename");
  await opening;
  assert.equal(typeof JSON.parse(await readFile(f.manifest, "utf8")).launchId, "string");
});

test("the plugin's stop closes its writes first, so a publication not yet issued never lands", async (t) => {
  const scope = cleanupScope(t);
  const { files, holdWrite } = heldFiles(scope);
  const f = await plugin(scope, files);
  const held = holdWrite(f.manifest);
  const opening = f.open();
  await held.reached;
  const stopping = f.stop();
  held.release();
  await stopping;
  assert.deepEqual(await opening, f.request, "the session opens without an observer");
  await assert.rejects(readFile(f.manifest, "utf8"), { code: "ENOENT" });
});
