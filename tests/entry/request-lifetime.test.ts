import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { AccessDenied, RequestFailed } from "../../index.server";
import { DEFAULT_SETTINGS } from "../../shared/settings";
import { compactRpc, listRpc, operationRpc, sessionRpc, skipRpc, toggleRpc, undoSkipRpc } from "../../shared/rpc";
import { INSPECT_TIMEOUT_MS, MANUAL_REQUEST_MS } from "../../server/runtime/deadline";
import { PluginDenied } from "../../server/paseo/gateway";
import { AccountDenied } from "../../server/runtime/report";
import { TICK_INTERVAL_MS } from "../../server/reservation/scheduler";
import type { GatewayAgentRefetch, GatewayTimelineEvent, HandlerContext } from "../../server/paseo/host";
import { accessRefused, emptyQueue, hostAgent, paseoHome, paseoHost, pluginHost, requestOf, requestPaseo, startEntry, type TestPage } from "../support/plugin-host";
import { publicOperation } from "../../server/state/operation-identity";
import { storedOperation } from "../support/builders";
import { heldFiles } from "../support/files";
import { gate } from "../support/gate";
import { observerFiles } from "../support/observer-files";
import { claudeOpenRequest } from "../support/open-request";
import { present } from "../support/present";
import { readState } from "../support/stored-files";
import { testReporter } from "../support/report";
import { anInstanceOf, assertSame, sameAs } from "../support/same";
import { cleanupScope, type CleanupScope } from "../support/scope";
import { testClock } from "../support/test-clock";

// Paseo 0.23 closes a request's connection once its handler returns, and gives
// the plugin one of its own (`service`); earlier hosts give every request the
// one connection the plugin keeps.
const NOW = 1_000_000;
const REVISION = new Date(1000).toISOString();

async function plugin(scope: CleanupScope, { service = true, holdSend = false } = {}) {
  const home = await paseoHome(scope, "compact-lifetime-");
  const clock = testClock(NOW);
  const logged = testReporter(scope, clock.changed);
  // Each command sent, with whose connection it went out on.
  const sends: Array<{ id: string; by: "plugin" | "caller" }> = [];
  // What a read of the conversation on a request's connection meets first.
  let callerRefresh = async () => {};
  const sending = gate(scope);
  let emit: ((event: GatewayTimelineEvent) => void) | undefined;
  // Whose command the history shows completed.
  let shownId = () => sends[0].id;
  const finished = (operationId: string): TestPage => ({ entries: [
    { turnId: "turn", item: { type: "user_message", clientMessageId: operationId } },
    { turnId: "turn", item: { type: "compaction", status: "completed", trigger: "manual" } }] });
  const connection = (by: "plugin" | "caller") => paseoHost({ config: { get: async () => ({ config: { providers: {} } }) },
    agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false } }), ref: () => ({ refresh: async () => {
        if (by === "caller") await callerRefresh();
        return hostAgent(home);
      }, queue: emptyQueue,
      send: async (_text, { messageId }) => {
        sends.push({ id: messageId, by });
        clock.changed();
        if (holdSend) await sending.pass();
      },
      timeline: { refetch: async () => finished(shownId()), subscribe: listener => {
        emit = listener;
        return { ready: Promise.resolve(), release: async () => {} };
      } } }) } });
  const own = connection("plugin");
  const start = () => {
    const started = pluginHost(DEFAULT_SETTINGS, service ? { service: own } : {});
    return { host: started, stop: startEntry(scope, started.server, { clock, log: logged.log }) };
  };
  let { host, stop } = start();
  await host.hook("agent.open.before")({ request: claudeOpenRequest(home) }, { paseo: own });
  const observer = await observerFiles(home);
  // One request on a connection of its own, which ends with its answer.
  const request = async <T>(call: (context: HandlerContext) => Promise<T>): Promise<T> => {
    if (!service) return call({ paseo: own });
    const owner = requestOf(connection("caller"));
    const caller = requestPaseo(owner.paseo);
    try { return await call({ ...owner, paseo: caller.paseo }); }
    finally { caller.close(); }
  };
  return { clock, logged, sends, sending, request, observer,
    statePath: join(home, "plugin-data", "auto-compact-for-claude", "state.json"),
    showCompleted(operationId: string) { shownId = () => operationId; },
    // The plugin stopped, and started again on what `between` leaves.
    async restart(between: () => Promise<void>) {
      await stop();
      await between();
      ({ host, stop } = start());
    },
    // Whether the operation is saved.
    async accepted(operationId: string) {
      const saved = await readState(join(home, "plugin-data", "auto-compact-for-claude", "state.json")).catch((error: unknown) => {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
        throw error;
      });
      return !!saved?.operations.some(operation => operation.id === operationId);
    },
    onCallerRefresh(next: () => Promise<void>) { callerRefresh = next; },
    compact: (operationId: string) => request(context =>
      host.handler(compactRpc)({ agentId: "a", revision: REVISION, operationId }, context)),
    status: () => request(context => host.handler(sessionRpc)({ agentId: "a" }, context)),
    operation: (operationId: string) => request(async context =>
      (await host.handler(operationRpc)({ operationId }, context)).operation),
    // Claude's own completion: its boundary on the live timeline and its receipt.
    async complete(operationId: string) {
      const parsed = await observer.readRequest();
      assert.ok(parsed.kind === "prepared", "the request sent is prepared");
      for (const entry of finished(operationId).entries)
        present(emit, "the live timeline")({ agentId: "a", event: { type: "timeline", turnId: "turn", item: entry.item } });
      await observer.writeReceipt(operationId, { ...parsed.request, status: "completed", reason: "Native PostCompact",
        observedAt: parsed.request.preparedAt });
      await clock.jump(2_000);
      await clock.drained();
    },
  };
}

for (const service of [true, false]) {
  test(`a Compact now is answered once its command is sent and completes after its connection has gone (${
    service ? "the plugin has its own connection" : "an earlier host"})`, async (t) => {
    const f = await plugin(cleanupScope(t), { service, holdSend: true });
    const id = randomUUID();
    const answer = f.clock.watch(f.compact(id));
    await f.clock.until(() => f.sends.length > 0);
    // The same request again and a status read, each on another connection
    // that closes while the first still sends.
    const repeated = await f.compact(id);
    assert.deepEqual([repeated.code, repeated.operationId], ["existing", id]);
    assert.equal((await f.status()).row?.status, "running");
    await f.clock.jump(TICK_INTERVAL_MS);
    assert.equal(answer.settled, false, "the connection stays open until the command is acknowledged");
    f.sending.release();
    const reply = await answer.outcome;
    assert.deepEqual([reply.code, reply.status, reply.operationId], ["accepted", "running", id]);
    assert.notEqual((await f.operation(id))?.state, "succeeded", "an acknowledged send is no completion");
    await f.complete(id);
    assert.equal((await f.operation(id))?.state, "succeeded");
    assert.deepEqual(f.sends, [{ id, by: service ? "caller" : "plugin" }]);
  });
}

test("a Compact now whose send is never acknowledged is answered within the request's bound, and only evidence completes it", async (t) => {
  const f = await plugin(cleanupScope(t), { holdSend: true });
  const id = randomUUID();
  const answer = f.clock.watch(f.compact(id));
  await f.clock.until(() => f.sends.length > 0);
  // The closing connection then fails the send, long after its wait ended.
  const reply = await f.clock.endsAt(answer, MANUAL_REQUEST_MS, "the request");
  assert.deepEqual([reply.code, reply.status], ["accepted", "running"]);
  await f.clock.jump(TICK_INTERVAL_MS);
  assert.equal((await f.operation(id))?.state, "observing");
  await f.complete(id);
  assert.equal((await f.operation(id))?.state, "succeeded");
  assert.deepEqual(f.sends, [{ id, by: "caller" }]);
});

test("a Compact now whose send Paseo refuses is answered as refused, and is observed and never sent again", async (t) => {
  const f = await plugin(cleanupScope(t), { holdSend: true });
  const id = randomUUID();
  const answer = assert.rejects(f.compact(id), sameAs(anInstanceOf(AccessDenied)));
  await f.clock.until(() => f.sends.length > 0);
  // Any report the plugin logs of the refusal fails the test.
  f.sending.fail(accessRefused());
  await answer;
  await f.clock.jump(TICK_INTERVAL_MS);
  assert.equal((await f.operation(id))?.state, "observing", "Paseo may have sent what it refuses to answer for");
  assert.equal((await f.compact(id)).code, "existing");
  await f.complete(id);
  assert.equal((await f.operation(id))?.state, "succeeded");
  assert.deepEqual(f.sends, [{ id, by: "caller" }]);
});

test("a manual request an earlier instance never sent ends unsent after a restart, not sent on the plugin's own connection", async (t) => {
  const scope = cleanupScope(t);
  const home = await paseoHome(scope, "compact-lifetime-restart-");
  const data = join(home, "plugin-data", "auto-compact-for-claude"), id = randomUUID();
  await mkdir(data, { recursive: true });
  await writeFile(join(data, "state.json"), JSON.stringify({ version: 1, disabled: [], jobs: [], operations: [
    storedOperation({ id, state: "requested", revision: REVISION, target: { sessionId: "native-a", activityKey: null },
      createdAt: NOW, updatedAt: NOW, sendBy: NOW + 600_000 })] }));
  const clock = testClock(NOW);
  // Its own connection refuses every call the test did not expect, a send included.
  const host = pluginHost(DEFAULT_SETTINGS, { service: paseoHost({ config: { get: async () => ({ config: { providers: {} } }) },
    agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false } }) } }) });
  startEntry(scope, host.server, { clock, log: testReporter(scope).log });
  await clock.jump(TICK_INTERVAL_MS);
  // A live connection Paseo allows the conversation, which sends nothing either.
  const caller = paseoHost({ agents: { ref: () => ({ refresh: async () => hostAgent(home) }) } });
  const { operation } = await host.handler(operationRpc)({ operationId: id }, requestOf(caller));
  assert.deepEqual([operation?.state, operation?.result?.code], ["expired", "expired_before_dispatch"]);
});

test("an operation that keeps its request's ID apart is recovered only on the evidence of its own ID and preparation", async (t) => {
  const f = await plugin(cleanupScope(t));
  const id = randomUUID(), requested = randomUUID();
  await f.compact(id);
  await f.restart(async () => {
    // As a release that gives the operation an ID of its own writes it.
    const { operations: [operation], ...rest } = await readState(f.statePath);
    await writeFile(f.statePath, JSON.stringify({ ...rest, operations: [{ ...operation, requestId: requested }] }));
  });
  const parsed = await f.observer.readRequest();
  assert.ok(parsed.kind === "prepared", "the request sent is prepared");
  const receipt = { ...parsed.request, status: "completed", reason: "Native PostCompact", observedAt: parsed.request.preparedAt };
  const state = async () => {
    await f.clock.jump(TICK_INTERVAL_MS);
    await f.clock.drained();
    return (await f.operation(requested))?.state;
  };
  for (const [name, shown, file, evidence] of [
    ["another preparation", id, id, { ...receipt, preparation: randomUUID() }],
    ["a receipt under the request's ID", id, requested, { ...receipt, id: requested }],
    ["a command under the request's ID", requested, id, receipt],
  ] as const) {
    f.showCompleted(shown);
    await f.observer.writeReceipt(file, evidence);
    assert.equal(await state(), "observing", name);
  }
  f.showCompleted(id);
  assert.equal(await state(), "succeeded");
  assert.equal(f.sends.length, 1);
});

test("a request Paseo refuses for lack of access is answered as that, changes nothing, gives nothing out and is no defect", async (t) => {
  const scope = cleanupScope(t);
  const home = await paseoHome(scope, "compact-lifetime-denied-");
  const data = join(home, "plugin-data", "auto-compact-for-claude"), id = randomUUID();
  await mkdir(data, { recursive: true });
  const stored = { version: 1, disabled: [], jobs: [], operations: [storedOperation({ id, updatedAt: NOW, createdAt: NOW,
    result: { code: "unknown", message: "ended" } })] };
  await writeFile(join(data, "state.json"), JSON.stringify(stored));
  const host = pluginHost(DEFAULT_SETTINGS, { service: paseoHost() });
  // Any report the plugin logs fails the test.
  startEntry(scope, host.server, { clock: testClock(NOW), log: testReporter(scope).log });
  const refuse = async () => { throw accessRefused(); };
  const context = requestOf(paseoHost({ config: { get: refuse }, providers: { snapshot: refuse },
    agents: { list: refuse, ref: () => ({ refresh: refuse }) } }));
  for (const [name, call] of [
    ["status", () => host.handler(sessionRpc)({ agentId: "a" }, context)],
    ["list", () => host.handler(listRpc)({}, context)],
    ["toggle", () => host.handler(toggleRpc)({ agentId: "a", enabled: false }, context)],
    ["skip", () => host.handler(skipRpc)({ agentId: "a", revision: REVISION }, context)],
    ["undo", () => host.handler(undoSkipRpc)({ agentId: "a", revision: REVISION, skipId: "skip" }, context)],
    ["compact", () => host.handler(compactRpc)({ agentId: "a", revision: REVISION, operationId: randomUUID() }, context)],
    ["a stored result", () => host.handler(compactRpc)({ agentId: "a", revision: REVISION, operationId: id }, context)],
    ["a result's lookup", () => host.handler(operationRpc)({ operationId: id }, context)],
  ] as const) await assert.rejects(call, sameAs(anInstanceOf(AccessDenied)), name);
  const { disabled, operations } = await readState(join(data, "state.json"));
  assert.deepEqual([disabled, operations.map(operation => operation.id)], [[], [id]]);
});

for (const service of [true, false]) {
  test(`a request about saved state whose conversation Paseo does not return ${
    service ? "changes nothing and gives nothing out" : "is served on an earlier host, which has no account to ask for"}`, async (t) => {
    const failure = new Error("directory unavailable");
    // A conversation Paseo does not have is answered as one it refuses.
    const cases: [string, typeof AccessDenied | typeof RequestFailed, (home: string) => Promise<GatewayAgentRefetch | null>][] = [
      ["fails", RequestFailed, async () => { throw failure; }],
      ["never answers", RequestFailed, () => new Promise(() => {})],
      ["has none", AccessDenied, async () => null],
      ["resolves the ID to another", AccessDenied, async home => {
        const found = hostAgent(home);
        return { ...found, agent: { ...found.agent, id: "a-other" } };
      }],
    ];
    for (const [name, refused, refresh] of cases) {
      const scope = cleanupScope(t);
      const home = await paseoHome(scope, "compact-lifetime-unanswered-");
      const data = join(home, "plugin-data", "auto-compact-for-claude"), id = randomUUID();
      const stored = storedOperation({ id, updatedAt: NOW, createdAt: NOW, result: { code: "unknown", message: "ended" } });
      const clock = testClock(NOW);
      await mkdir(data, { recursive: true });
      await writeFile(join(data, "state.json"), JSON.stringify({ version: 1, disabled: [],
        jobs: [{ agentId: "a", revision: REVISION, endedAt: NOW - 60_000, status: "scheduled", detail: "Scheduled",
          activityKey: "activity-a", sessionId: "native-a" }],
        operations: [stored] }));
      const context = requestOf(paseoHost({ config: { get: async () => ({ config: { providers: {} } }) },
        agents: { ref: () => ({ refresh: () => refresh(home), queue: emptyQueue }) } }));
      const host = pluginHost(DEFAULT_SETTINGS, service ? { service: paseoHost() } : {});
      const logged = testReporter(scope);
      startEntry(scope, host.server, { clock, log: logged.log });
      const settled = async (call: Promise<unknown>) => {
        const answer = clock.watch(call.then(value => ({ value }), (error: unknown) => ({ error })));
        if (name === "never answers") await clock.jump(MANUAL_REQUEST_MS);
        return answer.outcome;
      };
      const looked = await settled(host.handler(operationRpc)({ operationId: id }, context));
      const others = [
        await settled(host.handler(toggleRpc)({ agentId: "a", enabled: false }, context)),
        await settled(host.handler(skipRpc)({ agentId: "a", revision: REVISION }, context)),
      ];
      const { disabled, jobs } = await readState(join(data, "state.json"));
      if (service) {
        const stored = await settled(host.handler(compactRpc)({ agentId: "a", revision: REVISION, operationId: id }, context));
        for (const answer of [looked, ...others, stored])
          assertSame(answer, { error: anInstanceOf(refused) }, name);
        assert.deepEqual([disabled, jobs.map(job => job.status)], [[], ["scheduled"]], name);
      } else {
        assert.deepEqual(looked, { value: { operation: publicOperation(stored) } }, name);
        assert.deepEqual([disabled, jobs.map(job => job.status)], [["a"], ["skipped"]], name);
      }
      // What the log says of an unanswered host is the reporter's to decide.
      logged.assertReported(all => all.some(({ error }) => error instanceof AccessDenied || error instanceof AccountDenied), false, name);
    }
  });
}

test("a Compact now whose account loses access before the command is sent is answered as refused, and ends unsent", async (t) => {
  const f = await plugin(cleanupScope(t));
  const id = randomUUID();
  // Taken away once the request is saved as accepted, before its command goes out.
  f.onCallerRefresh(async () => { if (await f.accepted(id)) throw accessRefused(); });
  await assert.rejects(f.compact(id), sameAs(anInstanceOf(AccessDenied)));
  f.onCallerRefresh(async () => {});
  await f.clock.jump(TICK_INTERVAL_MS);
  const operation = await f.operation(id);
  assert.deepEqual([operation?.state, operation?.result?.code], ["failed", "failed_before_dispatch"]);
  assert.deepEqual(f.sends, []);
});

test("only a refusal of the account that asked answers its request as refused, and only then is nothing logged", async (t) => {
  const refusal = accessRefused();
  const refuse = async () => { throw refusal; };
  const config = { get: async () => ({ config: { providers: {} } }) };
  const allowed = (home: string) => ({ ref: () => ({ refresh: async () => hostAgent(home), queue: emptyQueue }) });
  const refused = { ref: () => ({ refresh: refuse, queue: emptyQueue }) };
  const cases = [
    ["the account's own connection", AccessDenied, () => ({ service: paseoHost({ config }), agents: refused })],
    ["the plugin's, inside the account's read", RequestFailed, (home: string) => ({ service: paseoHost({ config: { get: refuse } }), agents: allowed(home) })],
    ["the one connection an earlier host has", RequestFailed, () => ({ service: undefined, agents: refused })],
  ] as const;
  for (const [name, answer, make] of cases) {
    const scope = cleanupScope(t);
    const { service, agents } = make(await paseoHome(scope, "compact-lifetime-whose-"));
    const host = pluginHost(DEFAULT_SETTINGS, service ? { service } : {});
    const logged = testReporter(scope);
    startEntry(scope, host.server, { clock: testClock(NOW), log: logged.log });
    await assert.rejects(host.handler(sessionRpc)({ agentId: "a" }, requestOf(paseoHost({ config, agents }))), sameAs(anInstanceOf(answer)), name);
    logged.assertReported(all => all.map(({ error }) => error),
      answer === AccessDenied ? [] : [anInstanceOf(PluginDenied, { cause: refusal })], name);
  }
});

test("a refusal of the account that arrives after its request was answered is not logged, and a fault beside it is", async (t) => {
  const scope = cleanupScope(t), broken = new Error("EIO"), held = gate(scope), clock = testClock(NOW), logged = testReporter(scope);
  await paseoHome(scope, "compact-lifetime-late-");
  const host = pluginHost(DEFAULT_SETTINGS, { service: paseoHost() });
  startEntry(scope, host.server, { clock, log: logged.log });
  const context = requestOf(paseoHost({ config: { get: async () => { await held.pass(); throw broken; } },
    providers: { snapshot: async () => { await held.pass(); throw accessRefused(); } },
    agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false } }) } }));
  const answer = clock.watch(assert.rejects(host.handler(listRpc)({}, context), sameAs(anInstanceOf(RequestFailed))));
  await held.reached;
  await clock.endsAt(answer, INSPECT_TIMEOUT_MS, "the list, its providers' read included");
  held.release();
  await clock.drained();
  logged.assertReported(all => all.map(({ error }) => error), [broken]);
});

test("a switch saved just before its request's time ends is answered as changed, and its connection asks Paseo nothing afterwards", async (t) => {
  const scope = cleanupScope(t), home = await paseoHome(scope, "compact-lifetime-switch-"), clock = testClock(NOW);
  const path = join(home, "plugin-data", "auto-compact-for-claude", "state.json");
  const held = heldFiles(scope, clock.files), reading = gate(scope), logged = testReporter(scope, clock.changed);
  const host = pluginHost(DEFAULT_SETTINGS, { service: paseoHost({ config: { get: async () => ({ config: { providers: {} } }) },
    agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false } }) } }) });
  startEntry(scope, host.server, { clock, files: () => held.files, log: logged.log });
  let saved = false;
  const calls: string[] = [];
  const caller = paseoHost({ agents: { ref: () => ({
    refresh: async () => { calls.push("agent"); if (saved) await reading.pass(); return hostAgent(home); },
    queue: { list: async () => { calls.push("queue"); return { items: [] }; } } }) } });
  await clock.jump(TICK_INTERVAL_MS);
  const save = held.holdRename(path);
  const cameAt = clock.timers.now();
  const answer = clock.watch(host.handler(toggleRpc)({ agentId: "a", enabled: false }, requestOf(caller)));
  await save.reached;
  await clock.to(cameAt + MANUAL_REQUEST_MS - 1_000);
  saved = true;
  save.release();
  await reading.reached;
  assert.deepEqual(await clock.endsAt(answer, cameAt + MANUAL_REQUEST_MS, "the request"), { changed: true, row: null });
  assert.deepEqual((await readState(path)).disabled, ["a"]);
  const asked = calls.length;
  reading.release();
  await clock.drained();
  assert.equal(calls.length, asked);
});

test("a request refused for lack of access is answered as that when something else failed beside it, which is reported", async (t) => {
  const scope = cleanupScope(t);
  await paseoHome(scope, "compact-lifetime-mixed-");
  const host = pluginHost(DEFAULT_SETTINGS, { service: paseoHost() });
  const logged = testReporter(scope);
  startEntry(scope, host.server, { clock: testClock(NOW), log: logged.log });
  const failure = new Error("config unreadable");
  const paseo = paseoHost({
    config: { get: async () => { throw failure; } },
    providers: { snapshot: async () => { throw accessRefused(); } },
    agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false } }) },
  });
  await assert.rejects(host.handler(listRpc)({}, requestOf(paseo)), sameAs(anInstanceOf(AccessDenied)));
  logged.assertReports([{ subject: listRpc.name, error: failure }]);
});
