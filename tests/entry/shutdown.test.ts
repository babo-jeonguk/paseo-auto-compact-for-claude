import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createDurableWrites } from "../../server/runtime/durable";
import { systemFiles, type Files } from "../../server/runtime/files";
import { host, pending, Stopped } from "../../server/runtime/deadline";
import { createCachedStore, createStore } from "../../server/state/store";
import { deadlineOf, type CompactOutcome, type Gateway, type Observation, type State } from "../../server/state/model";
import { DEFAULT_SETTINGS } from "../../shared/settings";
import { HISTORY_RETENTION_MS } from "../../server/compaction/retention";
import { cleanupScope, type CleanupScope } from "../support/scope";
import { testReporter, type TestReporter } from "../support/report";
import { schedulerWithCaller, type TestGateway } from "../support/requests";
import { changes } from "../support/changes";
import { drainer } from "../support/drained";
import { fakeTimers } from "../support/timers";
import { heldFiles } from "../support/files";
import { gate } from "../support/gate";
import { present } from "../support/present";
import { claudeOpenRequest } from "../support/open-request";
import { paseoHome, paseoHost, pluginHost, startEntry } from "../support/plugin-host";
import { testClock } from "../support/test-clock";
import { createHash } from "node:crypto";
import { readManifest, readState } from "../support/stored-files";

// A plugin reload under one daemon: the host stops the old instance, which
// closes its durable writes and drains them, and starts the next one only once
// that has ended. These tests play that handoff with two instances on one
// state file and check what the next instance finds and keeps.
const agent = { agentId: "a", title: null, workspace: "/work", provider: "claude",
  revision: new Date(1_000_000).toISOString(), tokens: 210_000, eligible: true, idle: true, sessionId: "native-a" } satisfies Observation;
const native = { id: "op", launchId: "launch", generation: "generation", sessionId: "native-a", revision: 1 };

function instance(scope: CleanupScope, path: string, files: Files = systemFiles, gateway: Partial<TestGateway> = {},
  reporter: TestReporter = testReporter(scope), options: Partial<Parameters<typeof schedulerWithCaller>[0]> = {}) {
  const writes = createDurableWrites(files);
  const { compact = async () => ({ status: "completed" as const, reason: "completed" as const, detail: "done" }) } = gateway;
  const scheduler = schedulerWithCaller({
    store: createCachedStore(createStore(path, { files, writes }), reporter),
    gateway: { list: () => pending(host("list"), Promise.resolve()), refresh: () => pending(host("agent"), Promise.resolve(structuredClone(agent))),
      automatic: async () => ({ status: "completed", reason: "completed", detail: "done" }), ...gateway, compact },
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
const stored = (path: string): Promise<State> => readState(path);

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
        saveEnded = await (save === "marker" ? execution.dispatch(evidence, new AbortController().signal, Infinity)
          : execution.checkpoint(evidence)).then(() => "saved", (error: unknown) => error);
        return { status: "unknown", reason: "unconfirmed", detail: "stopped" };
      },
    });
    await old.scheduler.ready;
    const request = old.scheduler.compactNow("a", agent.revision, "op");
    await armed.until(() => held !== undefined);
    const hold = present(held, "the save's hold");
    await hold.reached;
    const stopping = old.stop();
    await assert.rejects(request, Stopped);
    hold.release();
    await stopping;
    assert.ok(saveEnded instanceof Stopped, `the stopped worker's wait on its save ends with the stop, not ${String(saveEnded)}`);
    // The next instance never sends work its predecessor may have sent.
    let sends = 0;
    const next = instance(scope, path, undefined, { compact: async () => { sends++; return { status: "completed", reason: "completed", detail: "done" }; } });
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

// A gateway that models the send for the worker and the store: the marker is
// saved, the attempt is asked whether it is still current, then the command
// goes out, in the real gateway's order. Its other checks are the gateway's own
// tests'. The outcome stays unproven, so later passes observe the request,
// unless a test gives another. `beforeMarker` runs as the worker reaches the
// marker's save, and `released` lists the requests the worker retired.
function sendingGateway({ now = () => 1_000_000, beforeMarker = () => {},
  outcome = () => ({ status: "unknown", reason: "unconfirmed", detail: "not proven" }) }:
{ now?: () => number; beforeMarker?: () => void; outcome?: () => CompactOutcome } = {}) {
  const signal = changes();
  const seen = { attempts: 0, sends: 0, marker: null as unknown, released: [] as string[] };
  const compact: TestGateway["compact"] = async (_agentId, _expected, execution) => {
    seen.attempts++;
    beforeMarker();
    signal.changed();
    try {
      await execution.dispatch({ native: { ...native, id: execution.id } }, new AbortController().signal, Infinity);
      seen.marker = "saved";
    } catch (error) {
      seen.marker = error;
      throw error;
    } finally { signal.changed(); }
    if (execution.current(now())) seen.sends++;
    execution.submitted();
    return outcome();
  };
  const release: NonNullable<Gateway["release"]> = async operation => { seen.released.push(operation.id); };
  return { gateway: { compact, release }, seen, until: signal.until };
}
const requestOf = async (path: string) => present((await stored(path)).operations.find(entry => entry.id === "op"), "the operation");

test("a marker that was saved is followed by its one send even when its temporary file cannot be removed", async (t) => {
  const scope = cleanupScope(t);
  const drained = drainer();
  const path = join(await scope.folder("compact-shutdown-"), "state.json");
  const { files, holdRemove } = heldFiles(scope);
  let removal: ReturnType<typeof holdRemove> | undefined;
  const sending = sendingGateway({ beforeMarker: () => { removal = holdRemove(path); } });
  const reporter = testReporter(scope);
  const old = instance(scope, path, files, sending.gateway, reporter);
  await old.scheduler.ready;
  const request = old.scheduler.compactNow("a", agent.revision, "op");
  await sending.until(() => removal !== undefined);
  const held = present(removal, "the marker's removal hold");
  await held.reached;
  await drained();
  assert.equal(sending.seen.sends, 0, "nothing is sent while the save is unfinished");
  const failure = new Error("EACCES: temporary file");
  held.fail(failure);
  await sending.until(() => sending.seen.marker !== null);
  assert.equal(sending.seen.marker, "saved");
  assert.equal((await request).code, "accepted");
  await old.scheduler.toggle("other", false);
  await old.scheduler.tick();
  assert.deepEqual({ attempts: sending.seen.attempts, sends: sending.seen.sends }, { attempts: 1, sends: 1 });
  reporter.assertReports([{ subject: "state", error: failure }]);
  await old.stop();
  const next = instance(scope, path, undefined, sending.gateway);
  await next.scheduler.ready;
  await next.scheduler.tick();
  assert.deepEqual({ attempts: sending.seen.attempts, sends: sending.seen.sends }, { attempts: 1, sends: 1 }, "never sent again");
  const operation = await requestOf(path);
  assert.deepEqual([operation.state, operation.evidence?.dispatchStartedAt], ["observing", 1_000_000]);
});

test("a marker whose rename failed though the file holds it is followed by its one send, and never sent again", async (t) => {
  const scope = cleanupScope(t);
  const path = join(await scope.folder("compact-shutdown-"), "state.json");
  const failure = new Error("EIO: rename");
  const { files, failRename } = heldFiles(scope);
  const sending = sendingGateway({ beforeMarker: () => failRename(path, failure, true) });
  const reporter = testReporter(scope);
  const old = instance(scope, path, files, sending.gateway, reporter);
  await old.scheduler.ready;
  await old.scheduler.compactNow("a", agent.revision, "op");
  await sending.until(() => sending.seen.marker !== null);
  assert.equal(sending.seen.marker, "saved");
  await old.scheduler.toggle("other", false);
  await old.scheduler.tick();
  reporter.assertReports([{ subject: "state", error: failure }]);
  await old.stop();
  const next = instance(scope, path, undefined, sending.gateway);
  await next.scheduler.ready;
  await next.scheduler.tick();
  assert.deepEqual({ attempts: sending.seen.attempts, sends: sending.seen.sends }, { attempts: 1, sends: 1 });
  assert.equal((await requestOf(path)).evidence?.dispatchStartedAt, 1_000_000);
});

test("a marker that landed unknown to its save sends nothing, is observed and ends unknown", async (t) => {
  const scope = cleanupScope(t);
  const clock = testClock();
  const path = join(await scope.folder("compact-shutdown-"), "state.json");
  const failure = new Error("EIO: rename"), unreadable = new Error("EIO: state file");
  const { files, failRename, failRead } = heldFiles(scope, clock.files);
  const sending = sendingGateway({ now: clock.now, beforeMarker: () => {
    failRename(path, failure, true);
    failRead(path, unreadable);
  } });
  const reporter = testReporter(scope, clock.changed);
  const only = instance(scope, path, files, sending.gateway, reporter, { now: clock.now, timers: clock.timers });
  await only.scheduler.ready;
  await only.scheduler.compactNow("a", agent.revision, "op");
  await clock.until(() => reporter.reports.length > 1);
  reporter.assertReports([{ subject: "operation op", error: unreadable }, { subject: "operation op", error: failure }]);
  // Another conversation's save starts from the file, so the marker stays.
  await only.scheduler.toggle("other", false);
  const observed = await requestOf(path);
  assert.deepEqual([observed.state, observed.evidence?.dispatchStartedAt], ["observing", 1_000_000]);
  await clock.to(clock.elapsedAt(deadlineOf(observed)));
  await only.scheduler.tick();
  assert.equal((await requestOf(path)).result?.code, "unknown");
  assert.deepEqual({ attempts: sending.seen.attempts, sends: sending.seen.sends }, { attempts: 1, sends: 0 });
});

// How a save of the worker's ends when its rename fails: the file holds it, does
// not, or holds it but could not be read when the save looked.
type Landing = "saved" | "not saved" | "unknown";
function failingSave(files: ReturnType<typeof heldFiles>, path: string, landing: Landing) {
  const failure = new Error("EIO: rename"), unreadable = new Error("EIO: state file");
  return {
    failure, unreadable,
    arm() {
      files.failRename(path, failure, landing !== "not saved");
      if (landing === "unknown") files.failRead(path, unreadable);
    },
  };
}

for (const landing of ["saved", "not saved", "unknown"] as const) {
  test(`a final outcome whose rename failed (${landing}) is finished once, ${landing === "saved" ? "at once" : "on the next pass"}`, async (t) => {
    const scope = cleanupScope(t);
    const path = join(await scope.folder("compact-shutdown-"), "state.json");
    const disk = heldFiles(scope);
    const save = failingSave(disk, path, landing);
    // Armed as the attempt ends, so it is the final outcome's save that fails.
    const sending = sendingGateway({ outcome: () => {
      save.arm();
      return { status: "completed", reason: "completed", detail: "done" };
    } });
    const signal = changes();
    const reporter = testReporter(scope, signal.changed);
    const release: NonNullable<Gateway["release"]> = async operation => { await sending.gateway.release(operation); signal.changed(); };
    const only = instance(scope, path, disk.files, { ...sending.gateway, release }, reporter);
    await only.scheduler.ready;
    await only.scheduler.compactNow("a", agent.revision, "op");
    if (landing === "saved") {
      await signal.until(() => sending.seen.released.length > 0);
      reporter.assertReports([{ subject: "state", error: save.failure }]);
    } else {
      // A run reports what it met beside its cause first, and its cause as it ends.
      const expected = landing === "unknown" ? [save.unreadable, save.failure] : [save.failure];
      await signal.until(() => reporter.reports.length >= expected.length);
      reporter.assertReports(expected.map(error => ({ subject: "operation op", error })));
      assert.deepEqual(sending.seen.released, [], "its request is retired only once its outcome is known to be saved");
    }
    await only.scheduler.tick();
    await only.scheduler.tick();
    assert.equal((await requestOf(path)).state, "succeeded");
    assert.deepEqual(sending.seen, { attempts: 1, sends: 1, marker: "saved", released: ["op"] });
  });
}

for (const landing of ["saved", "unknown"] as const) {
  test(`a retry whose save's rename failed (${landing}) wakes at its saved time${landing === "unknown" ? " once a pass has read it" : ""}`, async (t) => {
    const scope = cleanupScope(t);
    const clock = testClock();
    const path = join(await scope.folder("compact-shutdown-"), "state.json");
    const disk = heldFiles(scope, clock.files);
    const save = failingSave(disk, path, landing);
    const fault = new Error("EIO: before the marker");
    const attempts: number[] = [];
    const reporter = testReporter(scope, clock.changed);
    const only = instance(scope, path, disk.files, { compact: async (_agentId, _expected, execution) => {
      attempts.push(clock.now());
      clock.changed();
      if (attempts.length === 1) {
        save.arm();
        throw fault;
      }
      await execution.dispatch({}, new AbortController().signal, Infinity);
      return { status: "completed", reason: "completed", detail: "done" };
    } }, reporter, { now: clock.now, timers: clock.timers });
    await only.scheduler.ready;
    const request = only.scheduler.compactNow("a", agent.revision, "op");
    if (landing === "saved") {
      await clock.until(() => reporter.reports.length > 0);
      reporter.assertReports([{ subject: "state", error: save.failure }], "the attempt's own fault goes on to the retry");
    } else {
      await clock.until(() => reporter.reports.length > 2);
      reporter.assertReports([save.failure, save.unreadable, fault].map(error => ({ subject: "operation op", error })));
      // A pass before the saved time attempts nothing, and restores the wake.
      await only.scheduler.tick();
    }
    const saved = present((await requestOf(path)).nextAttemptAt, "the saved retry time");
    assert.ok(saved > clock.now(), "the retry is still ahead");
    assert.equal(attempts.length, 1);
    await clock.to(clock.elapsedAt(saved) - 1);
    assert.equal(attempts.length, 1, "not before its time");
    await clock.to(clock.elapsedAt(saved));
    assert.deepEqual(attempts, [1_000_000, saved]);
    assert.equal((await requestOf(path)).state, "succeeded");
    assert.equal((await request).operationId, "op", "the request waited for its retry");
  });
}

test("a stop while a saved marker's temporary file is removed sends nothing, and the drain waits for the removal", async (t) => {
  const scope = cleanupScope(t);
  const drained = drainer();
  const path = join(await scope.folder("compact-shutdown-"), "state.json");
  const { files, holdRemove } = heldFiles(scope);
  let removal: ReturnType<typeof holdRemove> | undefined;
  const sending = sendingGateway({ beforeMarker: () => { removal = holdRemove(path); } });
  const reporter = testReporter(scope);
  const old = instance(scope, path, files, sending.gateway, reporter);
  await old.scheduler.ready;
  const request = old.scheduler.compactNow("a", agent.revision, "op");
  await sending.until(() => removal !== undefined);
  const held = present(removal, "the marker's removal hold");
  await held.reached;
  let stopped = false;
  const stopping = old.stop().then(() => { stopped = true; });
  await assert.rejects(request, Stopped);
  await sending.until(() => sending.seen.marker !== null);
  assert.ok(sending.seen.marker instanceof Stopped, `the save's caller stops waiting, not ${String(sending.seen.marker)}`);
  await drained();
  assert.equal(stopped, false, "the stop waits for the write it had issued");
  const failure = new Error("EACCES: temporary file");
  held.fail(failure);
  await stopping;
  assert.deepEqual([...new Set(old.torndown)], [failure]);
  await drained();
  reporter.assertReports([{ subject: "state", error: failure }]);
  const next = instance(scope, path, undefined, sending.gateway);
  await next.scheduler.ready;
  await next.scheduler.tick();
  assert.deepEqual({ attempts: sending.seen.attempts, sends: sending.seen.sends }, { attempts: 1, sends: 0 });
  assert.equal((await requestOf(path)).evidence?.dispatchStartedAt, 1_000_000);
});

test("at startup, requests an earlier instance left prepared are retired against the stored operations", async (t) => {
  const scope = cleanupScope(t);
  const path = join(await scope.folder("compact-shutdown-"), "state.json");
  const operation = (id: string, state: State["operations"][number]["state"], marked: boolean, preparation?: string) => ({
    id, agentId: "a", revision: agent.revision, target: { sessionId: "native-a", activityKey: null }, kind: "manual",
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
    id: "old", agentId: "a", revision: agent.revision, target: { sessionId: "native-a", activityKey: null },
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

// The plugin itself, as Paseo runs it: the cleanup its entry returns is the
// stop the host awaits before it starts the next instance.
async function plugin(scope: CleanupScope) {
  const home = await paseoHome(scope, "compact-cleanup-");
  const { server, hook } = pluginHost();
  // What the plugin logs; a test fails on an entry it did not expect.
  const reporter = testReporter(scope);
  // The entry's files are the clock's recorded files, with writes and renames
  // the test can hold before they reach them.
  const clock = testClock();
  const held = heldFiles(scope, clock.files);
  const stop = startEntry(scope, server, { clock, files: () => held.files, log: reporter.log });
  const request = claudeOpenRequest(home);
  const paseo = paseoHost({ config: { get: async () => ({ config: { providers: {} } }) } });
  const manifest = join(home, "plugin-data", "auto-compact-for-claude", "observers",
    createHash("sha256").update("a").digest("hex"), "current.json");
  return { open: () => hook("agent.open.before")({ request }, { paseo }), request, manifest, stop, reporter,
    holdRename: held.holdRename, holdWrite: held.holdWrite };
}

test("the plugin's stop resolves only once a write it had already issued has landed", async (t) => {
  const scope = cleanupScope(t);
  const f = await plugin(scope);
  const held = f.holdRename(f.manifest);
  const opening = f.open();
  await held.reached;
  // Whether the rename had landed at the moment the stop resolved.
  const stopped = f.stop().then(() => held.landed());
  held.release();
  assert.equal(await stopped, true, "the stop waited for the issued rename");
  await opening;
  assert.equal(typeof (await readManifest(dirname(f.manifest))).launchId, "string");
});

test("the plugin's stop closes its writes first, so a publication not yet issued never lands", async (t) => {
  const scope = cleanupScope(t);
  const f = await plugin(scope);
  const held = f.holdWrite(f.manifest);
  const opening = f.open();
  await held.reached;
  const stopping = f.stop();
  held.release();
  await stopping;
  assert.deepEqual(await opening, f.request, "the session opens without an observer");
  await assert.rejects(readFile(f.manifest, "utf8"), { code: "ENOENT" });
});
