import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { AccessDenied, RequestFailed } from "../../index.server";
import { INSPECT_TIMEOUT_MS } from "../../server/runtime/deadline";
import { DEFAULT_SETTINGS } from "../../shared/settings";
import { MINUTE_MS } from "../../shared/units";
import { clientDefectRpc, compactRpc, conversationChangedSubscription, listRpc, operationRpc, sessionRpc,
  skipRpc, stateChangedSubscription, toggleRpc, undoSkipRpc } from "../../shared/rpc";
import type { HandlerContext } from "../../server/paseo/host";
import { accessRefused, emptyQueue, hostAgent, OWNER, paseoHome, paseoHost, pluginHost, requestOf, startEntry } from "../support/plugin-host";
import { storedOperation } from "../support/builders";
import { changes } from "../support/changes";
import { heldFiles } from "../support/files";
import { gate } from "../support/gate";
import { testReporter } from "../support/report";
import { anInstanceOf, sameAs } from "../support/same";
import { cleanupScope } from "../support/scope";
import { readState } from "../support/stored-files";
import { testClock } from "../support/test-clock";

// On Paseo 0.23 an account that manages the host may still be held to some of
// its conversations, or to reading them. Conversation "a" is within reach
// here, "b" exists outside it, and "none" does not exist.
const NOW = 1_000_000;
const REVISION = new Date(1000).toISOString();
const READ_ONLY = ["daemon.manage", "workspace.read"];
// The message is what installed clients know a refusal by.
const refused = sameAs(anInstanceOf(AccessDenied, { message: "AUTO_COMPACT_ACCESS_DENIED" }));
async function plugin(t: TestContext, history: "completed" | "empty" | "unknown" = "unknown") {
  const scope = cleanupScope(t);
  const home = await paseoHome(scope, "compact-account-access-");
  const data = join(home, "plugin-data", "auto-compact-for-claude"), file = join(data, "state.json");
  const own = randomUUID(), foreign = randomUUID();
  const ended = (id: string, agentId: string) => storedOperation({ id, agentId, createdAt: NOW, updatedAt: NOW });
  const operations = [];
  if (history === "completed") {
    operations.push(ended(randomUUID(), "a"), { ...ended(own, "a"), state: "succeeded",
      result: { code: "completed", reason: "completed", message: "private detail" } });
  } else if (history === "unknown") operations.push(ended(own, "a"));
  operations.push(ended(foreign, "b"));
  await mkdir(data, { recursive: true });
  await writeFile(file, JSON.stringify({ version: 1, disabled: [], jobs: [{ agentId: "a", revision: REVISION, endedAt: NOW - 60_000,
    status: "scheduled", detail: "due", activityKey: "activity-a", sessionId: "native-a" }],
    operations }));
  const clock = testClock(NOW);
  const logged = testReporter(scope, clock.changed);
  const config = { get: async () => ({ config: { providers: {} } }) };
  let serviceReads = 0, atConfig = async () => {};
  const reach = { a: true, closed: false, internal: false, configFault: false };
  const service = paseoHost({ config: { get: async () => {
    serviceReads++;
    await atConfig();
    if (reach.configFault) throw new Error("configuration unavailable");
    return config.get();
  } },
    agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false } }),
      ref: () => ({ refresh: async () => hostAgent(home), queue: emptyQueue }) } });
  const host = pluginHost(DEFAULT_SETTINGS, { service });
  const disk = heldFiles(scope, clock.files);
  const shutdown = startEntry(scope, host.server, { clock, files: () => disk.files, log: logged.log });
  const current = () => {
    const found = hostAgent(home);
    if (reach.closed) found.agent.status = "closed";
    found.agent.internal = reach.internal;
    return found;
  };
  let atProviders = () => {}, atRead = async () => {};
  let queues = 0;
  const connection = paseoHost({ config, providers: { snapshot: async () => {
    atProviders();
    return { entries: [] };
  } }, agents: { list: async () => ({ entries: [current()], pageInfo: { hasMore: false } }),
    ref: id => ({ queue: { list: async () => { queues++; return { items: [] }; } }, refresh: async () => {
      await atRead();
      if (id === "none") return null;
      if (id === "b" || !reach.a) throw accessRefused();
      return current();
    } }) } });
  return { host, shutdown, clock, logged, file, disk, queues: () => queues, serviceReads: () => serviceReads,
    onConfig(next: () => Promise<void>) { atConfig = next; }, onProviders(next: () => void) { atProviders = next; }, onRead(next: () => Promise<void>) { atRead = next; }, own, foreign, reach,
    as: (permissions: readonly string[] = OWNER, current?: () => readonly string[]) => requestOf(connection, permissions, current),
    saved: async () => {
      // Let startup recovery and any pending saves finish replacing the file
      // before opening it outside the plugin's state store.
      await clock.to(clock.timers.now());
      const { disabled, jobs, operations } = await readState(file);
      return { disabled, jobs: jobs.map(job => job.status), operations: operations.map(operation => operation.id) };
    } };
}
type Plugin = Awaited<ReturnType<typeof plugin>>;
const changing = ({ host }: Plugin, agentId: string, context: HandlerContext, operationId: string = randomUUID()) => [
  ["toggle", () => host.handler(toggleRpc)({ agentId, enabled: false }, context)],
  ["skip", () => host.handler(skipRpc)({ agentId, revision: REVISION }, context)],
  ["undo", () => host.handler(undoSkipRpc)({ agentId, revision: REVISION, skipId: "skip" }, context)],
  ["compact", () => host.handler(compactRpc)({ agentId, revision: REVISION, operationId }, context)],
] as const;

test("slow provider reads allow a live status after the account reconfirms the conversation", async t => {
  const f = await plugin(t);
  await f.clock.to(f.clock.timers.now());
  const before = f.serviceReads();
  let reads = 0;
  f.onRead(async () => { reads++; });
  f.onConfig(async () => { await f.clock.jump(1_500); });
  const answer = await f.host.handler(sessionRpc)({ agentId: "a" }, f.as(READ_ONLY));
  assert.deepEqual([answer.row?.agentId, answer.access, f.serviceReads() - before], ["a", { write: false }, 1]);
  assert.ok(reads > 1, "authority was renewed");
});

test("a closed conversation shows only its own retained outcome until it reopens or loses access", async t => {
  const f = await plugin(t, "completed");
  f.reach.closed = true;
  const status = () => f.host.handler(sessionRpc)({ agentId: "a" }, f.as(READ_ONLY));
  await f.clock.to(f.clock.timers.now());
  const before = await readState(f.file);
  assert.deepEqual(await status(), { row: null, access: { write: false },
    closedHistory: { last: { state: "succeeded", code: "completed", reason: "completed" } } });
  await f.clock.to(f.clock.timers.now());
  assert.deepEqual(await readState(f.file), before);
  const reads = f.clock.disk.calls.length;
  await status();
  assert.deepEqual(f.clock.disk.calls.slice(reads), [], "a cached history read needs no observer or state file access");
  assert.equal(f.queues(), 0);
  assert.deepEqual((await f.host.handler(listRpc)({}, f.as())).rows, []);
  f.reach.internal = true;
  assert.deepEqual(await status(), { row: null, access: { write: false } });
  f.reach.internal = false;
  f.reach.a = false;
  await assert.rejects(status, refused);
  f.reach.a = true;
  f.reach.closed = false;
  assert.equal((await status()).row?.latestOperation?.id, f.own);
});

test("a closed conversation without retained operations never borrows another conversation’s result", async t => {
  const f = await plugin(t, "empty");
  f.reach.closed = true;
  const response = await f.host.handler(sessionRpc)({ agentId: "a" }, f.as(READ_ONLY));
  assert.deepEqual(response, { row: null, access: { write: false }, closedHistory: { last: null } });
});

test("a manager cannot change or compact a closed conversation", async t => {
  const f = await plugin(t);
  f.reach.closed = true;
  const writer = f.as();
  await f.clock.to(f.clock.timers.now());
  const before = await readState(f.file);
  for (const [name, call] of changing(f, "a", writer)) {
    const answer = await call();
    if ("changed" in answer) assert.deepEqual(answer, { changed: false, refusal: "conversation_closed", row: null }, name);
    else assert.deepEqual([answer.code, answer.reason, answer.operationId], ["blocked", "conversation_unavailable", null], name);
    await f.clock.to(f.clock.timers.now());
    assert.deepEqual(await readState(f.file), before, name);
  }
});

for (const action of ["toggle", "skip"]) {
  test(`a closed conversation refuses ${action} even if the provider configuration cannot be read`, async t => {
    const f = await plugin(t);
    f.reach.closed = true;
    f.reach.configFault = true;
    await f.clock.to(f.clock.timers.now());
    const before = await readState(f.file);
    const answer = action === "toggle"
      ? await f.host.handler(toggleRpc)({ agentId: "a", enabled: false }, f.as())
      : await f.host.handler(skipRpc)({ agentId: "a", revision: REVISION }, f.as());
    assert.deepEqual(answer, { changed: false, refusal: "conversation_closed", row: null });
    await f.clock.to(f.clock.timers.now());
    assert.deepEqual(await readState(f.file), before);
  });
}

test("a legacy status request rejects a prefix before reading the matched conversation", async t => {
  const scope = cleanupScope(t);
  const home = await paseoHome(scope, "compact-legacy-status-");
  const host = pluginHost(DEFAULT_SETTINGS);
  startEntry(scope, host.server, { log: testReporter(scope).log });
  let reads = 0;
  for (const status of ["closed", "idle"] as const) {
    const paseo = paseoHost({ config: { get: async () => {
      reads++;
      return { config: { providers: {} } };
    } }, agents: { ref: () => ({
      refresh: async () => ({ agent: { ...hostAgent(home).agent, id: "abc", status } }), queue: emptyQueue,
    }) } });
    assert.deepEqual(await host.handler(sessionRpc)({ agentId: "ab" }, { paseo }), { row: null });
    assert.equal(reads, 0);
  }
});

for (const request of ["toggle", "skip", "history"]) {
  test(`a queued ${request} follows the conversation confirmed after the wait`, async t => {
    const f = await plugin(t, "completed");
    await f.clock.to(f.clock.timers.now());
    const before = await readState(f.file);
    // Keep the state queue occupied with a write of the existing choice.
    const held = f.disk.holdRename(f.file);
    const earlier = f.host.handler(toggleRpc)({ agentId: "a", enabled: true }, f.as());
    await held.reached;
    f.reach.closed = request === "history";
    let reads = 0;
    f.onRead(async () => { reads++; });
    const answer = request === "history"
      ? f.host.handler(sessionRpc)({ agentId: "a" }, f.as(READ_ONLY))
      : request === "toggle"
      ? f.host.handler(toggleRpc)({ agentId: "a", enabled: false }, f.as())
      : f.host.handler(skipRpc)({ agentId: "a", revision: REVISION }, f.as());
    await f.clock.to(f.clock.timers.now());
    assert.ok(reads > 0);
    f.reach.closed = true;
    f.reach.internal = request === "history";
    held.release();
    await earlier;
    assert.deepEqual(await answer, request === "history"
      ? { row: null, access: { write: false } }
      : { changed: false, row: null, refusal: "conversation_closed" });
    await f.clock.to(f.clock.timers.now());
    assert.deepEqual(await readState(f.file), before);
  });
}

test("every request and subscription is open only to accounts that manage the host", async (t) => {
  const { host } = await plugin(t);
  for (const { name } of [sessionRpc, operationRpc, listRpc, toggleRpc, skipRpc, undoSkipRpc, compactRpc, clientDefectRpc,
    stateChangedSubscription, conversationChangedSubscription]) assert.equal(host.permissionsOf(name), undefined, name);
});

test("an account that may only read is told so with its conversation's status, and changes nothing", async (t) => {
  const f = await plugin(t);
  const reader = f.as(READ_ONLY);
  const { row, access } = await f.host.handler(sessionRpc)({ agentId: "a" }, reader);
  assert.deepEqual([row?.agentId, row?.latestOperation?.id, access], ["a", f.own, { write: false }]);
  assert.equal((await f.host.handler(operationRpc)({ agentId: "a", operationId: f.own }, reader)).operation?.id, f.own);
  const before = await f.saved();
  for (const [name, call] of changing(f, "a", reader)) await assert.rejects(call, refused, name);
  assert.deepEqual(await f.saved(), before);
  assert.deepEqual((await f.host.handler(sessionRpc)({ agentId: "a" }, f.as())).access, { write: true });
});

test("an account changes its conversation, unless its write access has ended since the request came", async (t) => {
  const f = await plugin(t);
  const before = await f.saved();
  for (const [name, call] of changing(f, "a", f.as(OWNER, () => READ_ONLY))) await assert.rejects(call, refused, name);
  // A session limited to reading stays so, whatever its account may do elsewhere.
  for (const [name, call] of changing(f, "a", f.as(READ_ONLY, () => OWNER))) await assert.rejects(call, refused, name);
  assert.deepEqual(await f.saved(), before);
  const result = await f.host.handler(toggleRpc)({ agentId: "a", enabled: false }, f.as());
  assert.deepEqual([result.changed, result.row?.enabled], [true, false]);
  assert.deepEqual((await f.saved()).disabled, ["a"]);
});

test("a conversation out of reach is answered as one that does not exist, and changes nothing", async (t) => {
  const f = await plugin(t);
  const before = await f.saved();
  for (const agentId of ["b", "none"]) {
    const context = f.as();
    for (const [name, call] of [...changing(f, agentId, context, f.foreign),
      ["status", () => f.host.handler(sessionRpc)({ agentId }, context)],
      ["result", () => f.host.handler(operationRpc)({ agentId, operationId: f.foreign }, context)],
    ] as const) await assert.rejects(call, refused, `${agentId} ${name}`);
  }
  assert.deepEqual(await f.saved(), before);
});

test("an operation is found in its own conversation, or by its ID alone as earlier clients ask, within the account's reach", async (t) => {
  const f = await plugin(t);
  const operation = async (input: { operationId: string; agentId?: string }) =>
    (await f.host.handler(operationRpc)(input, f.as())).operation?.id;
  assert.equal(await operation({ operationId: f.own, agentId: "a" }), f.own);
  assert.equal(await operation({ operationId: f.foreign, agentId: "a" }), undefined);
  assert.equal(await operation({ operationId: f.own }), f.own);
  await assert.rejects(operation({ operationId: f.foreign }), refused);
});

test("the list leaves out a conversation whose access ended while the providers were read", async (t) => {
  const f = await plugin(t);
  const listed = async () => (await f.host.handler(listRpc)({}, f.as())).rows.map(row => row.agentId);
  assert.deepEqual(await listed(), ["a"]);
  f.onProviders(() => { f.reach.a = false; });
  assert.deepEqual(await listed(), []);
});

test("a conversation's events name only it, and stop once the account may no longer read it", async (t) => {
  const f = await plugin(t);
  const events: Array<{ agentId: string | null; revision: number }> = [];
  const heard = changes();
  const stop = new AbortController();
  const ended = assert.rejects(f.host.handler(conversationChangedSubscription)({ agentId: "a" }, { ...f.as(READ_ONLY), signal: stop.signal,
    push: async event => { events.push(event); heard.changed(); } }), refused);
  await heard.until(() => events.length === 1);
  // A change to the host's settings is told as a change to this conversation.
  f.host.settingsChanged();
  await heard.until(() => events.length === 2);
  assert.deepEqual(events, [{ agentId: "a", revision: 0 }, { agentId: "a", revision: 1 }]);
  f.reach.a = false;
  f.host.settingsChanged();
  await ended;
  assert.equal(events.length, 2);
  await assert.rejects(f.host.handler(conversationChangedSubscription)({ agentId: "b" }, { ...f.as(READ_ONLY), signal: stop.signal,
    push: async event => { events.push(event); } }), refused);
  assert.equal(events.length, 2);
});

test("a conversation's events outlast a request's time, and none follows the refusal that ended them", async (t) => {
  const f = await plugin(t), heard = changes(), slow = gate(cleanupScope(t));
  const events: number[] = [];
  const ended = assert.rejects(f.host.handler(conversationChangedSubscription)({ agentId: "a" }, { ...f.as(READ_ONLY),
    signal: new AbortController().signal, push: async ({ revision }) => { events.push(revision); heard.changed(); } }), refused);
  await heard.until(() => events.length === 1);
  await f.clock.jump(2 * MINUTE_MS);
  const before = events.length;
  f.host.settingsChanged();
  await heard.until(() => events.length > before);
  const last = events.length;
  // One event is still being confirmed when Paseo refuses the account for the next.
  const fault = new Error("earlier confirmation failed");
  f.onRead(async () => { await slow.pass(); throw fault; });
  f.host.settingsChanged();
  await slow.reached;
  f.onRead(async () => { throw accessRefused(); });
  f.host.settingsChanged();
  await ended;
  slow.release();
  await f.clock.drained();
  assert.equal(events.length, last);
  f.logged.assertReports([{ subject: "conversation a", error: fault }]);
});

test("no event follows a confirmation that came too late, though its timer has yet to run", async (t) => {
  const f = await plugin(t), heard = changes();
  const events: number[] = [];
  const ended = assert.rejects(f.host.handler(conversationChangedSubscription)({ agentId: "a" }, { ...f.as(READ_ONLY),
    signal: new AbortController().signal, push: async ({ revision }) => { events.push(revision); heard.changed(); } }), sameAs(anInstanceOf(RequestFailed)));
  await heard.until(() => events.length === 1);
  const late = gate(cleanupScope(t));
  f.onRead(late.pass);
  f.host.settingsChanged();
  await late.reached;
  await f.clock.to(f.clock.timers.now());
  const moved = f.clock.tick(INSPECT_TIMEOUT_MS);
  late.release();
  await ended;
  await moved;
  assert.equal(events.length, 1);
});

test("a subscription closed while its opening is confirmed ends quietly at once, and only a fault Paseo meets later is logged", async (t) => {
  for (const [closed, later] of [["before", "nothing"], ["while asked", "an answer"], ["while asked", "a refusal"],
    ["while asked", "a fault"], ["shutdown", "a fault"]] as const) {
    const f = await plugin(t), asked = gate(cleanupScope(t)), stop = new AbortController(), broken = new Error("broken");
    let reads = 0;
    f.onRead(async () => {
      reads++;
      await asked.pass();
      if (later === "a refusal") throw accessRefused();
      if (later === "a fault") throw broken;
    });
    if (closed === "before") stop.abort();
    const opening = f.host.handler(conversationChangedSubscription)({ agentId: "a" }, { ...f.as(READ_ONLY), signal: stop.signal,
      push: () => assert.fail("a closed subscription is told nothing") });
    if (closed !== "before") await asked.reached;
    if (closed === "shutdown") await f.shutdown();
    else stop.abort();
    await opening;
    asked.release();
    await f.clock.to(f.clock.timers.now());
    f.host.settingsChanged();
    await f.clock.to(f.clock.timers.now());
    assert.equal(reads, closed === "before" ? 0 : 1);
    f.logged.assertReports(later === "a fault" ? [{ subject: "conversation a", error: broken }] : []);
  }
});

test("a negative write grant survives a sibling conversation fault", async t => {
  const f = await plugin(t);
  const fault = new Error("conversation failed");
  f.onRead(async () => { throw fault; });
  await assert.rejects(f.host.handler(toggleRpc)({ agentId: "a", enabled: false }, f.as(OWNER, () => READ_ONLY)), refused);
  f.logged.assertReports([{ subject: "conversation a auto-compact.toggle", error: fault }]);
});

test("an account requesting a prefix is refused before the matched conversation is inspected", async (t) => {
  const f = await plugin(t);
  const before = f.serviceReads();
  const current = hostAgent("/work");
  const connection = paseoHost({ agents: { ref: () => ({
    refresh: async () => ({ agent: { ...current.agent, id: "abc" } }),
  }) } });
  await assert.rejects(f.host.handler(sessionRpc)({ agentId: "ab" }, requestOf(connection)), refused);
  assert.equal(f.serviceReads(), before);
  f.logged.assertReports([]);
});

test("a write grant revoked while the conversation is being confirmed cannot authorize a toggle", async t => {
  const f = await plugin(t), slow = gate(cleanupScope(t));
  const before = await f.saved();
  let asks = 0;
  let grant: readonly string[] = OWNER;
  f.onRead(async () => { asks++; await slow.pass(); });
  const answer = f.host.handler(toggleRpc)({ agentId: "a", enabled: false }, f.as(OWNER, () => grant));
  await slow.reached;
  await f.clock.jump(1_001);
  grant = READ_ONLY;
  slow.release();
  await assert.rejects(answer, refused);
  assert.equal(asks, 1, "only the old grant needs another check");
  assert.deepEqual(await f.saved(), before);
  f.logged.assertReports([]);
});

test("access to the conversation expires while its write grant is being checked", async t => {
  const f = await plugin(t), slow = gate(cleanupScope(t));
  const before = await f.saved(), context = f.as(OWNER);
  let grants = 0;
  const access = { status: async () => {
    grants++;
    await slow.pass();
    return { currentAccount: { permissions: OWNER } };
  } };
  const answer = f.host.handler(toggleRpc)({ agentId: "a", enabled: false }, { ...context, paseo: { ...context.paseo, access } });
  await slow.reached;
  await f.clock.jump(1_001);
  f.reach.a = false;
  slow.release();
  await assert.rejects(answer, refused);
  assert.equal(grants, 1, "the current write grant did not need another check");
  assert.deepEqual(await f.saved(), before);
  f.logged.assertReports([]);
});
