import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { createCachedStore, createStore, StateUnreadable } from "./store";
import type { Observation } from "./model";
import { host, pending } from "../runtime/deadline";
import { HISTORY_RETENTION_MS } from "../compaction/retention";
import { DEFAULT_SETTINGS } from "../../shared/settings";
import { diskOf } from "../../tests/support/recorded-files";
import { testReporter } from "../../tests/support/report";
import { schedulerWithCaller } from "../../tests/support/requests";
import { anInstanceOf, sameAs } from "../../tests/support/same";
import { cleanupScope, type CleanupScope } from "../../tests/support/scope";
import { testClock } from "../../tests/support/test-clock";
import { readState } from "../../tests/support/stored-files";

// A state file, written out by hand, of a release that gives a request's
// operation an ID of its own and keeps the one the request named beside it. One
// conversation per case, each named for what became of its request: "done" and
// "twin" named the same ID, "clash" named the ID that is "direct"'s own.
const FIXTURE = fileURLToPath(new URL("../../tests/fixtures/named-requests-state.json", import.meta.url));
const NOW = 1_800_000_000_000;
const REVISION = "2026-12-29T00:00:00.000Z";
const named = (n: number) => `aaaaaaaa-0000-4000-8000-00000000000${n}`;
const own = (n: number) => `11111111-0000-4000-8000-00000000000${n}`;
const DIRECT = "dddddddd-0000-4000-8000-000000000006";
const FRESH = "bbbbbbbb-0000-4000-8000-000000000001";
const targetOf = (agentId: string) => ({ sessionId: `native-${agentId}`, activityKey: "launch:generation:1" });

async function stateFile(scope: CleanupScope) {
  const path = join(await scope.folder("compact-named-"), "state.json");
  await writeFile(path, await readFile(FIXTURE, "utf8"));
  return path;
}
// The plugin's store and scheduler, started on the file at `path`.
async function started(t: TestContext, path: string, { at = NOW, blocked = "" } = {}) {
  const scope = cleanupScope(t);
  const clock = testClock(at);
  const reporter = testReporter(scope);
  const sent: string[][] = [], inspected: string[] = [], released: string[] = [], removed: string[][] = [];
  const observe = (agentId: string): Observation => ({ agentId, title: null, workspace: "/work", provider: "claude", revision: REVISION,
    tokens: 250_000, eligible: true, idle: true, ...targetOf(agentId) });
  const send = async (agentId: string, execution: Parameters<Parameters<typeof schedulerWithCaller>[0]["gateway"]["compact"]>[2]) => {
    await execution.dispatch({}, new AbortController().signal, Infinity);
    sent.push([agentId, execution.id]);
    execution.submitted();
    return { status: "completed", reason: "completed", detail: "Completed boundary" } as const;
  };
  const failure = new Error("receipt removal failed");
  const scheduler = schedulerWithCaller({
    store: createCachedStore(createStore(path, diskOf(clock.files)), reporter), reporter, now: clock.now, timers: clock.timers,
    settings: async () => ({ ...DEFAULT_SETTINGS }),
    receipts: { remove: async (agentId, id) => {
      removed.push([agentId, id]);
      if (id === blocked) throw failure;
    }, sweep: async () => {} },
    gateway: { list: () => pending(host("list"), Promise.resolve()), refresh: agentId => pending(host("agent"), Promise.resolve(observe(agentId))),
      compact: (agentId, _expected, execution) => send(agentId, execution),
      automatic: ({ agentId }, _guard, execution) => send(agentId, execution),
      inspect: async operation => {
        inspected.push(operation.id);
        return { status: "completed", reason: "completed", detail: "Completed boundary" };
      },
      release: async operation => { released.push(operation.id); } },
  });
  scope.defer(() => scheduler.stop());
  await scheduler.ready;
  return { scheduler, clock, reporter, failure, sent, inspected, released, removed,
    compact: (agentId: string, id: string, revision = REVISION) => scheduler.compactNow(agentId, revision, id, targetOf(agentId)) };
}

test("a conversation shows and finds its operation by the ID the request named, and no other conversation's", async t => {
  const { scheduler } = await started(t, await stateFile(cleanupScope(t)));
  for (const [agentId, id] of [["done", named(1)], ["sent", named(2)], ["unsent", named(4)], ["twin", named(1)], ["direct", DIRECT],
    ["clash", DIRECT]] as const) {
    const row = await scheduler.session(agentId);
    assert.deepEqual([row?.operationId, row?.latestOperation?.id, row?.latestOperation?.agentId], [id, id, agentId]);
    const operation = await scheduler.operation(id, agentId);
    assert.deepEqual([operation?.id, operation?.agentId], [id, agentId]);
  }
  for (const [agentId, id] of [["sent", named(1)], ["done", own(1)], ["done", DIRECT]] as const)
    assert.equal(await scheduler.operation(id, agentId), null, `${agentId} ${id}`);
  // Without the conversation, as earlier clients ask, either ID finds the
  // operation, unless it stands for two.
  for (const [id, agentId] of [[named(2), "sent"], [own(2), "sent"], [own(1), "done"], [own(5), "twin"], [own(7), "clash"]] as const)
    assert.equal((await scheduler.operation(id))?.agentId, agentId, id);
  for (const id of [named(1), DIRECT]) assert.equal(await scheduler.operation(id), null, id);
});

test("a request made again under either ID of its operation is answered with it, and nothing is sent twice", async t => {
  const f = await started(t, await stateFile(cleanupScope(t)));
  for (const [agentId, id, internal] of [["done", named(1), own(1)], ["sent", named(2), own(2)], ["unsent", named(4), own(4)],
    ["twin", named(1), own(5)], ["clash", DIRECT, own(7)]] as const) {
    for (const key of [id, internal]) {
      const reply = await f.compact(agentId, key);
      assert.deepEqual([reply.code, reply.operationId, reply.operation?.agentId], ["existing", id, agentId], `${agentId} ${key}`);
      assert.equal((await f.compact(agentId, key, "changed")).code, "idempotency_conflict", `${agentId} ${key}`);
    }
  }
  // Another conversation's own ID stands for something else here.
  assert.equal((await f.compact("done", own(2))).code, "idempotency_conflict");
  // A new request repeats only what was never sent.
  for (const agentId of ["done", "sent", "twin"]) assert.equal((await f.compact(agentId, FRESH)).code, "existing", agentId);
  assert.deepEqual(f.sent, []);
  assert.equal((await f.compact("unsent", FRESH)).code, "accepted");
  assert.deepEqual(f.sent, [["unsent", FRESH]]);
});

test("starting again recovers the operations under their own ID and keeps the one each request named until it is retired", async t => {
  const path = await stateFile(cleanupScope(t));
  const first = await started(t, path);
  await first.scheduler.reconcile(true);
  await first.scheduler.idle();
  // Its request ended with the instance that took it, so it is never sent.
  assert.equal((await first.scheduler.operation(named(3), "waiting"))?.result?.code, "expired_before_dispatch");
  assert.equal((await first.scheduler.operation(named(2), "sent"))?.state, "succeeded");
  assert.deepEqual([first.sent, first.inspected, first.released], [[], [own(2)], [own(2)]]);
  first.scheduler.stop();
  const kept = await readState(path);
  assert.deepEqual(kept.operations.map(({ id, requestId }) => [id, requestId]), [[own(1), named(1)], [own(2), named(2)],
    [own(3), named(3)], [own(4), named(4)], [own(5), named(1)], [DIRECT, undefined], [own(7), DIRECT]]);

  const later = await started(t, path, { at: NOW + HISTORY_RETENTION_MS, blocked: own(5) });
  await later.scheduler.idle();
  // In whatever order: each conversation's history is retired on its own.
  assert.deepEqual(later.removed.toSorted(), [["clash", own(7)], ["direct", DIRECT], ["done", own(1)], ["sent", own(2)],
    ["twin", own(5)], ["unsent", own(4)], ["waiting", own(3)]]);
  assert.equal(await later.scheduler.operation(named(1), "done"), null);
  assert.equal((await later.scheduler.operation(named(1), "twin"))?.agentId, "twin", "its receipt could not be removed");
  later.reporter.assertReports([{ subject: "cleanup", error: later.failure }]);
  // Retired history still guards the activity it was sent for.
  assert.deepEqual([(await later.compact("done", named(1))).code, later.sent], ["existing", []]);
});

test("a file whose IDs do not tell a conversation's operations apart is unreadable, and stays as it is", async t => {
  const scope = cleanupScope(t);
  const path = await stateFile(scope);
  const { operations: [done, sent], ...rest } = await readState(path);
  for (const [name, operations] of [
    ["one name twice", [done, { ...sent, agentId: "done", requestId: named(1) }]],
    ["one name and an own ID", [done, { ...sent, agentId: "done", id: named(1), requestId: undefined }]],
    ["a name nobody gave", [{ ...done, kind: "automatic" }]],
    ["no request ID", [{ ...done, requestId: "done" }]],
  ] as const) {
    const text = JSON.stringify({ ...rest, operations });
    await writeFile(path, text);
    await assert.rejects(createStore(path, diskOf(testClock(NOW).files)).read(), sameAs(anInstanceOf(StateUnreadable, { path })), name);
    assert.equal(await readFile(path, "utf8"), text, name);
  }
});
