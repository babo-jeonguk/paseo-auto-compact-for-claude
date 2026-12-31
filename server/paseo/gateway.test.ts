import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { HostTimeout, INSPECT_TIMEOUT_MS, local, LocalTimeout, mapped, type HostStep, type LocalStep, type Pending, readUntil, WindowEnded, MARKER_SAVE_TIMEOUT_MS, OBSERVATION_MS, SEND_DEADLINE_MS, Stopped, type Timers } from "../runtime/deadline";
import { ObserverFileFault, Refusal, targetOf, type AttemptEvidence, type CompactOutcome, type ExecutionContext, type NativeFacts, type Observation, type OperationEvidence, type State,
  type StoredOperation } from "../state/model";
import { createGateway, HostNotAttached, PluginDenied, SendWindowPassed, TimelineViewFailed } from "./gateway";
import { createObserver } from "../observer/observer";
import { createModFaultIntake } from "../observer/mod-faults";
import { QUERY_RESTARTED_REFUSAL } from "../../shared/observer";
import { createOperationWorker } from "../compaction/operations";
import { accessDenied } from "../../shared/host";
import { AccountDenied } from "../runtime/report";
import { createKeyedQueue, createQueue } from "../../shared/queue";
import { DEFAULT_SETTINGS } from "../../shared/settings";
import { compactRpc, operationRpc, stateChangedSubscription } from "../../shared/rpc";
import { changes } from "../../tests/support/changes";
import { anInstanceOf, assertSame, sameAs } from "../../tests/support/same";
import { present } from "../../tests/support/present";
import { claudeOpenRequest } from "../../tests/support/open-request";
import { fakeTimers } from "../../tests/support/timers";
import { drainer } from "../../tests/support/drained";
import { recorder, testClock, type Call, type TestClock, type Watched } from "../../tests/support/test-clock";
import { diskOf } from "../../tests/support/recorded-files";
import { cleanupScope, type CleanupScope } from "../../tests/support/scope";
import { testReporter } from "../../tests/support/report";
import { executionOf, schedulerWithCaller, type TestExecution } from "../../tests/support/requests";
import { gate, held } from "../../tests/support/gate";
import { observerFiles } from "../../tests/support/observer-files";
import { OWNER, emptyQueue, hostAgent, paseoHome, paseoHost, closedPaseo, pluginHost, startEntry, type TestPage } from "../../tests/support/plugin-host";
import { readState } from "../../tests/support/stored-files";
import { observerFake, preparedRequest, storedOperation } from "../../tests/support/builders";
import type { GatewayAgent, GatewayAgentRefetch, GatewayPaseo, GatewayTimelineEvent, GatewayTimelineOptions, TimelineItem } from "./host";
import { waitAll } from "../runtime/group";
import type { PluginHookEvents } from "@getpaseo/plugin/server";

// A message the host's live timeline sends, as the tests write it: what the
// gateway reads, and fields a real message also carries that it ignores.
type HostMessage = { agentId: string; subscriptionId?: string;
  event: GatewayTimelineEvent["event"] & { provider?: string; epoch?: string; seq?: number; retireFromSeq?: number;
    error?: string } };

// The wall clock's start, which every gateway test's clock (`testClock(START)`) reads from.
const START = 1_000_000;
// A conversation as a turn's end names it.
const ENDED_AGENT = { id: "a", provider: "claude", cwd: "/work", title: null, parentAgentId: null, workspaceId: null,
  background: false, metadata: {} };

// The worker's admission of the dispatch marker, for an attempt whose test does
// not look at it: admitted at once, with no observation deadline.
const admit = async () => Infinity;

// What the gateway observes of a conversation a test made known to it.
async function observation(gateway: { refresh(agentId: string): Pending<Observation | null> }, agentId: string) {
  return present(await gateway.refresh(agentId).result, `conversation ${agentId}'s observation`);
}

const localTimeout = (step: LocalStep) => sameAs(anInstanceOf(LocalTimeout, { step }));
const hostTimeout = (step: HostStep) => sameAs(anInstanceOf(HostTimeout, { step }));

function fixture(
  scope: CleanupScope,
  items: TimelineItem[],
  outcome: unknown = { kind: "completed" },
  changeSession = false,
  liveItems = items,
  // The fixture supplies its clock, its timers and an observer whose receipt
  // says Claude completed the compaction; a test may give its own, and gives
  // its clock when it builds a real observer on that clock's files first. With
  // `service`, its host is the plugin's own connection, and the one a hook or
  // request gave last is closed.
  { clock = testClock(START), service = false, ...options }: Omit<Parameters<typeof createGateway>[0], "answered" | "now" | "timers" | "observer" | "service"> &
    { service?: boolean; clock?: TestClock; now?: () => number; timers?: Timers; observer?: Observer } = {}
) {
  // Every call the gateway makes to the fixture's host, observer and worker
  // fakes, whichever fake a test put in place, as `recorder` keeps them.
  const calls: Call[] = [];
  const recorded = recorder(clock, calls);
  // Host calls that answered, as the gateway reports them.
  let answers = 0;
  // A short live budget and a poll every millisecond unless the test gives its
  // own; a test that passes `undefined` gets the gateway's own default.
  let sends = 0;
  let native = "native-a";
  const agent: GatewayAgent = {
    id: "a",
    provider: "claude",
    cwd: "/work",
    title: null,
    labels: {},
    status: "idle",
    activeTurn: null,
    pendingPermissions: [],
    lastUserMessageAt: new Date(1000).toISOString(),
    lastUsage: { contextWindowUsedTokens: 210_000 },
  };
  const hookAgent = {
    id: "a",
    provider: "claude",
    cwd: "/work",
    title: null,
    parentAgentId: null,
    workspaceId: null,
    background: false,
    metadata: {},
  };
  let liveListener: ((message: HostMessage) => void) | undefined;
  const ref = {
    queue: { list: async () => ({ items: [] as { held: boolean; state: string }[] }) },
    timeline: {
      refetch: async (_options?: GatewayTimelineOptions): Promise<TestPage> => ({ entries: [] }),
      subscribe: (listener: (message: GatewayTimelineEvent) => void) => {
        liveListener = listener;
        return Object.assign(() => {}, {
          ready: Promise.resolve(),
          release: async () => {},
        });
      },
    },
    // The host's answer: the conversation, or null once it is gone.
    refresh: async (): Promise<GatewayAgentRefetch | null> => ({
      agent: { ...agent, persistence: { sessionId: native } },
    }),
    send: async (_text: string, options: { messageId: string }) => {
      sends++;
      liveListener?.({ agentId: "a", event: { type: "timeline", turnId: "compact-1",
        item: { type: "user_message", clientMessageId: options.messageId } } });
      if (changeSession) native = "native-b";
      for (const item of liveItems)
        liveListener?.({
          agentId: "a",
          event: {
            type: "timeline",
            provider: "claude",
            turnId: "compact-1",
            item,
          },
        });
      host.ended({
        agent: hookAgent,
        turnId: "compact-1",
        outcome,
        timeline: items,
      } as PluginHookEvents["agent.turn.after"]);
    },
  };
  // What the gateway calls: the current fakes on `ref`, recorded.
  const recordedRef = {
    queue: { list: recorded("queue", () => ref.queue.list()) },
    timeline: {
      refetch: recorded("refetch", (options?: GatewayTimelineOptions) => ref.timeline.refetch(options)),
      // Subscribing answers at once; its readiness is waited on from then.
      subscribe: (listener: (message: GatewayTimelineEvent) => void) => {
        const at = clock.timers.now();
        calls.push({ name: "subscribe", startedAt: at, endedAt: at });
        clock.changed();
        const subscription = ref.timeline.subscribe(listener);
        return { ready: subscription.ready, release: recorded("release", async () => subscription.release()) };
      },
    },
    refresh: recorded("refresh", () => ref.refresh()),
    send: recorded("send", (text: string, options: { messageId: string }) => ref.send(text, options)),
  };
  const paseo = paseoHost({
    config: { get: async () => ({ config: { providers: {} } }) },
    agents: { ref: () => recordedRef },
  });
  const host = createGateway({ timeoutMs: 40, pollMs: 1, now: clock.now, timers: clock.timers, ...options, ...service ? { service: paseo } : {},
    observer: recordingObserver(options.observer ?? observer({ status: "completed", reason: "completed", detail: "Native PostCompact" }), recorded),
    answered: () => { answers++; } });
  // An attempt a test leaves polling waits on its timer, so the gateway stops
  // when the test ends, before anything it was given is released.
  scope.defer(() => host.stop());
  host.attach(service ? closedPaseo() : paseo);
  return { ...host, ...attempts(host, paseo, clock.now, recorded), ref, clock, sendCount: () => sends, answers: () => answers,
    // When each call named `name` started, in order.
    starts: (name: string) => calls.filter(call => call.name === name).map(call => call.startedAt),
    // When each call named `name` that has ended ended, in the order they started.
    ends: (name: string) => calls.flatMap(call => call.name === name && call.endedAt !== null ? [call.endedAt] : []),
    // When the `nth` call named `name` started, once it has.
    async startOf(name: string, nth = 1) {
      await clock.until(() => calls.filter(call => call.name === name).length >= nth);
      return present(calls.filter(call => call.name === name)[nth - 1], `${name} call ${nth}`).startedAt;
    },
    inspect: (operation: StoredOperation) => host.gateway.inspect(operation, work => work().result),
    setAgent: (patch: Record<string, unknown>) => Object.assign(agent, patch),
    // Sends a message on the live timeline the attempt subscribed to last.
    emit: (message: HostMessage) => present(liveListener, "the attempt's live timeline")(message) };
}

// The worker's part in an attempt a test starts without one: a fresh
// identity, the send deadline the worker gives a new request of that kind, and
// an owner that keeps the faults the attempt hands it (`faults`).
// The marker's admission and each checkpoint the attempt asks of it are
// recorded as `dispatch` and `checkpoint` calls.
function attempts(host: ReturnType<typeof createGateway>, paseo: GatewayPaseo, now: () => number, recorded: ReturnType<typeof recorder>) {
  const faults: unknown[] = [], cleanups: unknown[] = [];
  const fault = (error: unknown) => { faults.push(error); };
  const cleanupFault = (error: unknown) => { cleanups.push(error); };
  const execution = (kind: keyof typeof SEND_DEADLINE_MS): TestExecution => ({
    id: randomUUID(), sendBy: now() + SEND_DEADLINE_MS[kind], dispatch: admit, checkpoint: async () => {}, current: () => true,
    fault, cleanupFault,
  });
  const record = (execution: TestExecution): ExecutionContext => executionOf({ ...execution,
    dispatch: recorded("dispatch", execution.dispatch), checkpoint: recorded("checkpoint", execution.checkpoint) });
  const { automatic } = host.gateway;
  const { compact } = host.caller({ paseo });
  return { faults, fault, cleanups, cleanupFault, gateway: { ...host.gateway,
    compact: (id: string, expected?: Parameters<typeof compact>[1], given?: TestExecution) =>
      compact(id, expected, record(given ?? execution("manual"))),
    automatic: (expected: Parameters<typeof automatic>[0], guard?: Parameters<typeof automatic>[1],
      given?: TestExecution) => automatic(expected, guard, record(given ?? execution("automatic"))),
  } };
}

test("gateway requires the command turn's own completed manual boundary, Claude's completion and the same persistence session", async (t) => {
  const scope = cleanupScope(t);
  for (const [items, expected] of [
    [[], "unknown"],
    [[{ type: "compaction", status: "loading" }], "unknown"],
    [[{ type: "compaction", status: "completed", trigger: "auto" }], "unknown"],
    [
      [{ type: "compaction", status: "completed", trigger: "manual" }],
      "completed",
    ],
  ] as const) {
    const host = fixture(scope, [...items]);
    assert.equal((await host.clock.finish(host.gateway.compact("a"), 40)).status, expected);
    assert.equal(host.clock.timers.pending, 0, "an attempt that ends leaves none of its timers armed");
  }
  const changed = fixture(scope,
    [{ type: "compaction", status: "completed", trigger: "manual" }],
    { kind: "completed" },
    true
  );
  assert.equal((await changed.clock.finish(changed.gateway.compact("a"), 40)).status, "failed");
  const failed = fixture(scope, [], {
    kind: "failed",
    error: { message: "fixture failure" },
  });
  assert.equal((await failed.clock.finish(failed.gateway.compact("a"), 40)).status, "failed");
  const historicalOnly = fixture(scope,
    [{ type: "compaction", status: "completed", trigger: "manual" }],
    { kind: "completed" },
    false,
    []
  );
  assert.equal(
    (await historicalOnly.clock.finish(historicalOnly.gateway.compact("a"), 40)).status,
    "unknown",
    "historical compaction in a full lifecycle snapshot must not count as a new boundary"
  );
});

test("hidden background agents are never compaction targets; absent or false background is unchanged", async (t) => {
  const scope = cleanupScope(t);
  const host = fixture(scope, [{ type: "compaction", status: "completed", trigger: "manual" }]);
  for (const background of [undefined, false]) {
    host.setAgent({ background });
    assert.equal((await host.gateway.refresh("a").result)?.eligible, true);
    assert.equal((await host.gateway.compact("a")).status, "completed");
    assert.equal(host.sendCount(), background === false ? 2 : 1);
  }
  host.setAgent({ background: true });
  const hidden = (await observation(host.gateway, "a"));
  assert.equal(hidden.eligible, false);
  await assert.rejects(host.gateway.compact("a", hidden), Refusal);
  assert.equal(host.sendCount(), 2, "a hidden background agent must not receive /compact");
  host.stop();
});

test("a reservation whose agent later becomes hidden background is skipped instead of dispatched", async (t) => {
  const scope = cleanupScope(t);
  const host = fixture(scope, []);
  let time = 1_000_000;
  let state: import("../state/model").State = { version: 1, disabled: [], jobs: [], operations: [] };
  const scheduler = schedulerWithCaller({
    store: { read: async () => structuredClone(state), write: async next => { state = structuredClone(next); } },
    gateway: host.gateway,
    settings: async () => ({ ...DEFAULT_SETTINGS }),
    now: () => time,
    // Nothing here waits on time, so its timers never move.
    timers: fakeTimers(),
    reporter: testReporter(scope),
  });
  scope.defer(() => scheduler.stop());
  await scheduler.ready;
  await scheduler.observedTurn((await observation(host.gateway, "a")));
  assert.equal(state.jobs[0].status, "scheduled");
  host.setAgent({ background: true });
  time += 55 * 60_000;
  await scheduler.tick();
  assert.equal(host.sendCount(), 0);
  assert.equal(state.jobs[0].status, "skipped");
  assert.equal(state.jobs[0].skipCause, "changed");
});

test("Compact now refuses a conversation with a message waiting in Paseo's queue, records no operation and sends nothing", async (t) => {
  const scope = cleanupScope(t);
  const host = fixture(scope, []);
  let state: import("../state/model").State = { version: 1, disabled: [], jobs: [], operations: [] };
  const scheduler = schedulerWithCaller({
    store: { read: async () => structuredClone(state), write: async next => { state = structuredClone(next); } },
    gateway: host.gateway,
    settings: async () => ({ ...DEFAULT_SETTINGS }),
    now: () => START,
    // Nothing here waits on time, so its timers never move.
    timers: fakeTimers(),
    reporter: testReporter(scope),
  });
  scope.defer(() => scheduler.stop());
  await scheduler.ready;
  const seen = await observation(host.gateway, "a");
  assert.equal(seen.idle, true, "idle while the queue is empty");
  host.ref.queue.list = async () => ({ items: [{ held: false, state: "queued" }] });
  const refused = await scheduler.compactNow("a", present(seen.revision, "a's revision"), "queued-behind", targetOf(seen));
  assert.equal(refused.code, "blocked");
  assert.equal(refused.reason, "conversation_busy");
  assert.equal(await scheduler.operation("queued-behind"), null);
  assert.equal(host.sendCount(), 0);
});

test("with a connection of its own the plugin sends automatic work there, whatever became of the last request's", async (t) => {
  const host = fixture(cleanupScope(t), [BOUNDARY_ITEM], undefined, false, [BOUNDARY_ITEM], { service: true });
  const expected = await observation(host.gateway, "a");
  assert.equal((await host.clock.finish(host.gateway.automatic(expected), 40)).status, "completed");
  assert.equal(host.sendCount(), 1);
});

test("Paseo refusing the plugin's own connection is a fault of the attempt, not a refusal of the caller", async (t) => {
  const host = fixture(cleanupScope(t), [], undefined, false, [], { service: true });
  const refusal = Object.assign(new Error("denied"), { requestId: "request", userMessage: "denied", code: "access_denied" });
  const { subscribe } = host.ref.timeline;
  host.ref.timeline.subscribe = listener => Object.assign(subscribe(listener), { ready: Promise.reject(refusal) });
  await assert.rejects(host.clock.finish(host.gateway.compact("a"), 40), error => {
    assertSame(error, anInstanceOf(PluginDenied, { cause: refusal }));
    assert.equal(accessDenied(error), false);
    return true;
  });
  assert.equal(host.sendCount(), 0);
});

test("a refusal met after an attempt's read ended says whose connection Paseo refused", async (t) => {
  const refusal = Object.assign(new Error("denied"), { requestId: "request", userMessage: "denied", code: "access_denied" });
  // The read before preparing, and the one before sending.
  for (const [at, service] of [[1, true], [2, true], [1, false]] as const) {
    const scope = cleanupScope(t), host = fixture(scope, [], undefined, false, [], { service }), held = gate(scope), faults: unknown[] = [];
    const { refresh } = host.ref;
    let reads = 0;
    host.ref.refresh = async () => {
      if (++reads !== at) return refresh();
      await held.pass();
      throw refusal;
    };
    const attempt = host.clock.watch(host.gateway.compact("a", undefined, { id: "refused-late", sendBy: host.clock.now() + 30_000,
      dispatch: admit, checkpoint: async () => {}, current: () => true, fault: error => { faults.push(error); }, cleanupFault: host.cleanupFault }));
    await held.reached;
    await assert.rejects(host.clock.endsAt(attempt, host.clock.timers.now() + 5_000, "the attempt"), HostTimeout);
    held.release();
    await host.clock.drained();
    assertSame(faults, [anInstanceOf(service ? AccountDenied : PluginDenied, { cause: refusal })], `read ${at}`);
    assert.equal(host.sendCount(), 0);
  }
});

test("a caller whose time ends while the dispatch marker is saved gets nothing sent", async (t) => {
  const host = fixture(cleanupScope(t), []);
  let left = 5_000;
  const outcome = await host.gateway.compact("a", undefined, { id: "left", sendBy: START + 10_000, current: () => true,
    sendUntil: () => left, dispatch: () => Promise.resolve().then(() => { left = 0; return Infinity; }), checkpoint: async () => {},
    fault: host.fault, cleanupFault: host.cleanupFault });
  assert.equal(outcome.status, "unknown", "its marker may stand for a send");
  assert.equal(host.sendCount(), 0);
});

test("completed command ownership is released", async (t) => {
  const scope = cleanupScope(t);
  const host = fixture(scope, []);
  await host.clock.finish(host.gateway.compact("a"), 40);
  assert.equal(host.ended({ agent: ENDED_AGENT, turnId: "compact-1", outcome: { kind: "completed" } }), false,
    "a later end of the command's turn is no longer the attempt's");
  host.stop();
});

type Receipt = CompactOutcome;
function observer(result: Receipt | null) {
  const operation = preparedRequest({ id: 'operation-1', preparedAt: START, expiresAt: START + 30000 });
  const native = observerFake({
    read: async () => ({ kind: 'live' as const, facts: {
      launch: 'launch', session: 'native-a', working: false, hasInput: false, inputOnlySince: null,
      activityKey: 'launch:generation:1', endedAt: 1000, cache: null,
    } }),
    prepare: (_agent: unknown, _cache: boolean, _expires: number, id = operation.id) =>
      preparation(async () => ({ ...operation, id })),
    readiness: () => null,
    startedHere: (_agentId: string, _launchId: string) => true,
    result: async () => result,
    // A receipt's time is mandatory. Tests for expiry supply their own time.
    receipt: async () => result && { ...result, observedAt: 0 },
    // Nothing an earlier instance left prepared.
    recoverPrepared: async () => {},
    // A finished operation's request: nothing is left to retire here.
    release: async () => {},
  });
  // A preparation as the observer hands one over: its retirement, and the end
  // of its file work, follow the preparation through the same serial queue.
  function preparation(prepare: () => Promise<Prepared>,
    retire: (sent: boolean, prepared: Prepared | undefined) => Promise<void> = async () => {}) {
    let landed: Prepared | undefined;
    const ready = files.run("a", async () => { landed = await prepare(); return landed; });
    return { ready, retire: (sent: boolean) => files.run("a", () => retire(sent, landed)), settled: () => files.idle("a") };
  }
  const files = createKeyedQueue<string>();
  return Object.assign(native, { preparation, operation });
}
type Observer = NonNullable<Parameters<typeof createGateway>[0]>['observer'] & {};
// The observer the gateway reads through, `base` as it is at each call, with
// its ledger, receipt and result reads recorded as `read`, `receipt` and
// `result` calls.
function recordingObserver(base: Observer, recorded: ReturnType<typeof recorder>): Observer {
  return new Proxy(base, {
    get(target, key) {
      const value: unknown = Reflect.get(target, key);
      if (typeof value !== "function") return value;
      const call = (...args: unknown[]): unknown => Reflect.apply(value, target, args);
      return key === "read" || key === "receipt" || key === "result" ? recorded(key, async (...args: unknown[]) => call(...args)) : call;
    },
  });
}
type Prepared = Awaited<ReturnType<Observer['prepare']>['ready']>;

test('automatic public dispatch requires both its own boundary and matching native completion', async (t) => {
  const scope = cleanupScope(t);
  const boundary = [{ type: 'compaction', status: 'completed', trigger: 'manual' }];
  for (const [receipt, expected] of [
    [null, 'unknown'],
    [{ status: 'completed', reason: 'completed', detail: 'Native PostCompact' }, 'completed'],
    [{ status: 'unknown', reason: 'unconfirmed', detail: 'Overlapping input' }, 'unknown'],
  ] as const) {
    const host = fixture(scope, boundary, undefined, false, boundary, { observer: observer(receipt), timeoutMs: 1_000 });
    const agent = (await observation(host.gateway, "a"));
    assert.equal((await host.clock.finish(host.gateway.automatic(agent), 1_000)).status, expected);
    assert.equal(host.sendCount(), 1);
  }
  // Input after the command (a steered message, say) is not evidence either way.
  const foreign = [...boundary, { type: 'user_message', clientMessageId: 'unrelated' }];
  const host = fixture(scope, boundary, undefined, false, foreign, {
    observer: observer({ status: 'completed', reason: 'completed', detail: 'Native PostCompact' }), timeoutMs: 1_000,
  });
  assert.equal((await host.clock.finish(host.gateway.automatic((await observation(host.gateway, "a"))), 1_000)).status, 'completed');
  assert.equal(host.sendCount(), 1);
});

// A refusal says which condition stopped the attempt by its code.
const refusedWith = (code: string) => (error: unknown) => error instanceof Refusal && error.code === code;

test('before preparing, each reason the session cannot take a compaction is its own refusal', async (t) => {
  const scope = cleanupScope(t);
  const cases: [string, Record<string, unknown>][] = [
    ['session_unidentified', { persistence: null }],
    ['session_busy', { status: 'running' }],
    ['session_ineligible', { labels: { 'paseo.parent-agent-id': 'parent' } }],
  ];
  for (const [code, patch] of cases) {
    const host = fixture(scope, []);
    const refresh = host.ref.refresh;
    host.ref.refresh = async () => {
      const answer = await refresh();
      assert.ok(answer, 'the fixture answers with the conversation');
      return { agent: { ...answer.agent, ...patch } };
    };
    await assert.rejects(host.gateway.compact('a'), refusedWith(code), code);
    assert.equal(host.sendCount(), 0);
  }
  const gone = fixture(scope, []);
  gone.ref.refresh = async () => null;
  await assert.rejects(gone.gateway.compact('a'), refusedWith('session_unavailable'), 'a conversation that is gone');
  assert.equal(gone.sendCount(), 0);
  const host = fixture(scope, []);
  const seen = await host.gateway.refresh('a').result;
  assert.ok(seen, 'the conversation is read');
  await assert.rejects(host.gateway.compact('a', { ...seen, revision: 'an earlier turn' }), refusedWith('session_changed'));
  assert.equal(host.sendCount(), 0);
});

test('just before sending, each reason the attempt must not send is its own refusal', async (t) => {
  const scope = cleanupScope(t);
  const later: [string, (agent: GatewayAgent) => GatewayAgentRefetch | null][] = [
    ['session_unavailable', () => null],
    ['session_busy', agent => ({ agent: { ...agent, status: 'running' } })],
    ['session_changed', agent => ({ agent: { ...agent, persistence: { sessionId: 'native-b' } } })],
  ];
  for (const [code, answerLater] of later) {
    const host = fixture(scope, []);
    const refresh = host.ref.refresh;
    let reads = 0;
    host.ref.refresh = async () => {
      const answer = await refresh();
      assert.ok(answer, 'the fixture answers with the conversation');
      return reads++ === 0 ? answer : answerLater(answer.agent);
    };
    await assert.rejects(host.gateway.compact('a'), refusedWith(code), code);
    assert.equal(reads, 2, `${code}: refused at the check before sending, which reads the conversation again`);
    assert.equal(host.sendCount(), 0);
  }
  // The queue is read again after preparing: its first answer was empty.
  const unread = new Error('queue unavailable');
  for (const [name, answer, failure] of [
    ['input arrives while preparing', async () => ({ items: [{ held: false, state: 'queued' }] }), refusedWith('session_busy')],
    ['the queue cannot be read after preparing', async () => { throw unread; }, (error: unknown) => error === unread],
  ] as const) {
    const host = fixture(scope, []);
    const ready = gate(scope), { subscribe } = host.ref.timeline;
    host.ref.timeline.subscribe = listener => Object.assign(subscribe(listener), { ready: ready.pass() });
    const attempt = host.gateway.compact('a');
    await ready.reached;
    assert.ok(host.ends('queue').length > 0, `${name}: the empty queue was read before preparing`);
    assert.deepEqual(host.starts('dispatch'), [], `${name}: no marker yet`);
    host.ref.queue.list = answer;
    ready.release();
    await assert.rejects(host.clock.finish(attempt, 40), failure, name);
    assert.deepEqual(host.starts('dispatch'), [], `${name}: no marker`);
    assert.equal(host.sendCount(), 0);
  }
  // Neither the observer nor the queue is read for a conversation that became ineligible, and one
  // without an ordinary reply names no activity whose loss would show as a change.
  {
    const native = observer(null), { read } = native;
    native.read = async id => {
      const current = await read(id);
      return current.kind === 'live' ? { ...current, facts: { ...current.facts, activityKey: null } } : current;
    };
    const host = fixture(scope, [], undefined, false, [], { observer: native });
    const ready = gate(scope), { subscribe } = host.ref.timeline;
    host.ref.timeline.subscribe = listener => Object.assign(subscribe(listener), { ready: ready.pass() });
    const attempt = host.gateway.compact('a');
    await ready.reached;
    host.setAgent({ background: true });
    host.ref.queue.list = async () => ({ items: [{ held: false, state: 'queued' }] });
    ready.release();
    await assert.rejects(host.clock.finish(attempt, 40), refusedWith('session_ineligible'));
    assert.deepEqual(host.starts('dispatch'), [], 'ineligible while preparing: no marker');
    assert.equal(host.sendCount(), 0);
  }
  const host = fixture(scope, [], undefined, false, [], { observer: observer(null) });
  const seen = await host.gateway.refresh('a').result;
  assert.ok(seen && host.gateway.automatic, 'an automatic attempt can start');
  await assert.rejects(host.gateway.automatic(seen, { expiresAt: host.clock.now() + 60_000, allowed: async () => false }),
    refusedWith('reservation_cancelled'));
  assert.equal(host.sendCount(), 0);
});

// Another user message seen live after the send, in its own turn or in the
// command's, followed by what Claude and the host report for the command.
interface OverlapOptions { receipt?: Receipt | null; outcome?: unknown; events?: Array<{ turnId: string; item: TimelineItem }>; timeoutMs?: number }
async function overlap(scope: CleanupScope, { receipt = { status: 'completed', reason: 'completed', detail: 'Native PostCompact' },
  outcome = { kind: 'completed' }, events = [], timeoutMs = 1_000 }: OverlapOptions = {}) {
  const host = fixture(scope, [], outcome, false, [], { observer: observer(receipt), timeoutMs });
  const send = host.ref.send;
  host.ref.send = async (text, options) => {
    // Every event, the turn's end included, is seen after the command and the steered input.
    const end = host.ended;
    let ending: Parameters<typeof end>[0] | undefined;
    host.ended = event => {
      ending = event;
      // Held until the steered input is seen; the gateway answers it then.
      return false;
    };
    await send(text, options);
    host.ended = end;
    for (const { turnId, item } of events) host.emit({ agentId: 'a', event: { type: 'timeline', provider: 'claude', turnId, item } });
    if (ending) end(ending);
  };
  const saved: OperationEvidence[] = [];
  const result = await host.clock.finish(host.gateway.automatic((await observation(host.gateway, "a")), undefined, {
    id: 'overlap', sendBy: host.clock.now() + 30_000, dispatch: admit, checkpoint: async evidence => { saved.push(evidence); }, current: () => true, fault: host.fault, cleanupFault: host.cleanupFault,
  }), timeoutMs);
  assert.equal(host.sendCount(), 1, '/compact is never sent twice');
  return { result, evidence: saved.at(-1) };
}
const STEERED = { type: 'user_message', clientMessageId: 'steered' };
const OWN_BOUNDARY = { turnId: 'compact-1', item: { type: 'compaction', status: 'completed', trigger: 'manual' } };

test('input after the command does not decide the outcome: Claude and the command turn do', async (t) => {
  const scope = cleanupScope(t);
  for (const [name, events] of [
    ['steered into the command turn', [{ turnId: 'compact-1', item: STEERED }, OWN_BOUNDARY]],
    ['in its own later turn', [OWN_BOUNDARY, { turnId: 'next-turn', item: STEERED }]],
    ['seen before the boundary', [{ turnId: 'next-turn', item: STEERED }, OWN_BOUNDARY]],
  ] as const) {
    const { result, evidence } = await overlap(scope, { events: [...events] });
    assert.equal(result.status, 'completed', name);
    assert.equal(evidence?.invalidated, false, name);
  }
});

test('with input after the command, a failure Claude or the host reports is still a failure', async (t) => {
  const scope = cleanupScope(t);
  const events = [{ turnId: 'next-turn', item: STEERED }];
  assert.equal((await overlap(scope, { events, receipt: { status: 'failed', reason: 'compaction_failed', detail: 'Cancelled' } })).result.status, 'failed');
  assert.equal((await overlap(scope, { events, outcome: { kind: 'canceled' } })).result.status, 'failed');
});

test('with input after the command and no completion from Claude, the attempt stays open for reconciliation', async (t) => {
  const scope = cleanupScope(t);
  const { result, evidence } = await overlap(scope, { events: [{ turnId: 'next-turn', item: STEERED }, OWN_BOUNDARY],
    receipt: null, timeoutMs: 60 });
  assert.equal(result.status, 'unknown');
  assert.equal(evidence?.invalidated, false, 'the evidence stays valid for reconciliation');
});

test('a boundary in any turn but the command\'s own never completes the attempt', async (t) => {
  const scope = cleanupScope(t);
  const boundary = { type: 'compaction', status: 'completed', trigger: 'manual' };
  const { result } = await overlap(scope, { events: [{ turnId: 'next-turn', item: STEERED }, { turnId: 'next-turn', item: boundary }],
    timeoutMs: 60 });
  assert.equal(result.status, 'unknown');
});

test('last-moment off policy and expired delivery prevent public send', async (t) => {
  const scope = cleanupScope(t);
  for (const guard of [
    { expiresAt: START + 30_000, allowed: async () => false },
    { expiresAt: 0, allowed: async () => true },
  ]) {
    const host = fixture(scope, [], undefined, false, [], { observer: observer(null) });
    // Policy off is a reading; running out of time is not.
    await assert.rejects(host.gateway.automatic((await observation(host.gateway, "a")), guard),
      guard.expiresAt ? Refusal : sameAs(anInstanceOf(SendWindowPassed, { name: "SendWindowPassed" })));
    assert.equal(host.sendCount(), 0);
  }
});

test('before sending, a refusal and any other error are both thrown for the worker to classify', async (t) => {
  const scope = cleanupScope(t);
  for (const error of [new Refusal('Claude is still working', 'claude_working'), new Error('EIO')]) {
    const native = observer(null);
    native.prepare = () => native.preparation(async () => { throw error; });
    const host = fixture(scope, [], undefined, false, [], { observer: native });
    const agent = (await observation(host.gateway, "a"));
    await assert.rejects(host.gateway.compact('a', agent), error);
    assert.equal(host.sendCount(), 0);
  }
});

test('a second call for a conversation already compacting is a refusal', async (t) => {
  const scope = cleanupScope(t);
  const host = fixture(scope, [{ type: "compaction", status: "completed", trigger: "manual" }]);
  const first = host.gateway.compact('a');
  await assert.rejects(host.gateway.compact('a'), refusedWith('compaction_running'));
  assert.equal((await first).status, 'completed');
  assert.equal(host.sendCount(), 1);
});

test('Claude admits the compaction for as long as it can be observed, not only until sending must start', async (t) => {
  const scope = cleanupScope(t);
  const native = observer(null);
  const prepare = native.prepare;
  let admitted = 0;
  native.prepare = (agent, cache, expiresAt, id) => { admitted = expiresAt; return prepare(agent, cache, expiresAt, id); };
  const host = fixture(scope, [], undefined, false, [], { observer: native });
  const sendBy = host.clock.now() + 1_000;
  await host.clock.finish(host.gateway.automatic((await observation(host.gateway, "a")), { expiresAt: host.clock.now() + 500, allowed: async () => true },
    { id: 'late-admission', sendBy, dispatch: admit, checkpoint: async () => {}, current: () => true, fault: host.fault, cleanupFault: host.cleanupFault }), 40);
  // The agreed observation window: 180 seconds from the send deadline.
  assert.equal(admitted, sendBy + 180_000);
  assert.equal(host.sendCount(), 1);
});

test("by default, completion evidence is checked every 50 ms after sending", async (t) => {
  const scope = cleanupScope(t);
  // The gateway's own evidence pause; Claude's receipt but no boundary, so the
  // attempt keeps polling.
  const host = fixture(scope, [], undefined, false, [], { pollMs: undefined, timeoutMs: 1_000 });
  const attempt = host.gateway.compact("a");
  // The first check reads Claude's receipt as the send ends; each pause is
  // measured between the attempt's own receipt reads.
  const first = await host.startOf("receipt");
  await host.clock.to(first + 49);
  assert.deepEqual(host.starts("receipt"), [first], "no second check before 50 ms");
  await host.clock.to(first + 50);
  assert.deepEqual(host.starts("receipt"), [first, first + 50], "the next check 50 ms after the first");
  await host.clock.to(first + 149);
  assert.deepEqual(host.starts("receipt"), [first, first + 50, first + 100], "and every 50 ms after that");
  host.stop();
  assert.equal((await attempt).status, "unknown");
});

test("the send gate hands the time it checked the send window with to the worker's check", async (t) => {
  const scope = cleanupScope(t);
  const sendBy = START + 40;
  // From the conversation read just before sending, the clock reads the last
  // moment of the send window once, then the window's end.
  let late = false, gateRead = false;
  const now = () => {
    if (!late) return START;
    if (!gateRead) { gateRead = true; return sendBy - 1; }
    return sendBy;
  };
  const host = fixture(scope, [{ type: "compaction", status: "completed", trigger: "manual" }],
    undefined, false, undefined, { timeoutMs: 1_000, now });
  const refresh = host.ref.refresh;
  let refreshes = 0;
  host.ref.refresh = async () => { const answer = await refresh(); if (++refreshes === 2) late = true; return answer; };
  let marked = false;
  const result = await host.gateway.compact("a", undefined, {
    id: "one-gate-time", sendBy, fault: host.fault, cleanupFault: host.cleanupFault,
    dispatch: async () => { marked = true; return Infinity; }, checkpoint: async () => {},
    // The worker's own rule: before the marker, current until the send deadline.
    current: at => marked || at < sendBy,
  });
  assert.equal(result.status, "completed", "the worker's check saw the time the window was checked with");
  assert.equal(host.sendCount(), 1);
});

test("live observation lasts its budget in elapsed time from the send, whatever the wall clock does", async (t) => {
  const scope = cleanupScope(t);
  for (const step of [60 * 60_000, -60 * 60_000]) {
    let skew = 0, wall = () => START;
    // Claude's receipt but no boundary: only the live budget ends the attempt.
    const host = fixture(scope, [], undefined, false, [], { timeoutMs: 1_000, now: () => wall() + skew });
    wall = host.clock.now;
    // The wall clock steps as the send is delivered.
    const send = host.ref.send;
    host.ref.send = async (text, options) => { skew += step; return send(text, options); };
    const attempt = host.clock.watch(host.gateway.compact("a", undefined, {
      id: `live-${step}`, sendBy: host.clock.now() + 30_000, dispatch: admit, checkpoint: async () => {}, current: () => true,
      fault: host.fault, cleanupFault: host.cleanupFault,
    }));
    // The budget runs from the send's start, after the marker, and the attempt
    // polls every millisecond up to it.
    const sentAt = await host.startOf("send");
    assert.equal((await host.clock.endsAt(attempt, sentAt + 1_000, `${step}`)).status, "unknown",
      `${step}: ended by the elapsed budget`);
  }
});

test("by default, live observation lasts 120 seconds from the send", async (t) => {
  const scope = cleanupScope(t);
  // The gateway's own budget and evidence pause; Claude's receipt but no boundary.
  const host = fixture(scope, [], undefined, false, [], { timeoutMs: undefined, pollMs: undefined });
  const attempt = host.clock.watch(host.gateway.compact("a"));
  const sentAt = await host.startOf("send");
  assert.equal((await host.clock.endsAt(attempt, sentAt + 120_000, "the default budget")).status, "unknown");
});

test("unchanged evidence is saved again only once its interval has passed in elapsed time, whatever the wall clock does", async (t) => {
  const scope = cleanupScope(t);
  for (const step of [60 * 60_000, -60 * 60_000]) {
    let skew = 0, wall = () => START;
    // The attempt polls every millisecond, each poll a chance to save, well
    // before the unchanged evidence's checkpoint interval is due.
    const host = fixture(scope, [], undefined, false, [], { timeoutMs: 120_000, now: () => wall() + skew });
    wall = host.clock.now;
    let last: AttemptEvidence | null = null;
    const attempt = host.gateway.compact("a", undefined, {
      id: "checkpoint-interval", sendBy: host.clock.now() + 30_000, current: () => true,
      fault: host.fault, cleanupFault: host.cleanupFault,
      dispatch: admit, checkpoint: async evidence => { last = evidence; },
    });
    // The preparation's save, then the first poll's: the send made the
    // command's turn known, so it is saved at once.
    const sentAt = await host.startOf("send");
    const savedAt = await host.startOf("checkpoint", 2);
    assert.equal(savedAt, sentAt, `${step}: changed evidence is saved at the first poll after the send`);
    skew += step;
    await host.clock.to(savedAt + 4_999);
    assert.equal(host.starts("checkpoint").length, 2, `${step}: a wall clock step saves no sooner`);
    await host.clock.to(savedAt + 5_000);
    assert.deepEqual(host.starts("checkpoint").slice(2), [savedAt + 5_000], `${step}: saved again once the interval has passed`);
    // The live view is lost while the attempt waits for its next poll: the
    // command's turn is no longer proven, so the evidence changes without
    // ending the attempt, and that poll saves it however recent the last save.
    host.emit({ agentId: "a", event: { type: "subscription_restored" } });
    await host.clock.to(savedAt + 5_001);
    assert.deepEqual(host.starts("checkpoint").slice(2), [savedAt + 5_000, savedAt + 5_001],
      `${step}: changed evidence is saved at the next poll`);
    assert.deepEqual(last, { native: { id: "checkpoint-interval", launchId: "launch", generation: "generation",
      sessionId: "native-a", revision: 1, preparation: "preparation" }, boundary: false, invalidated: false },
    `${step}: the save carries the changed evidence: the prepared request, no turn proven`);
    host.stop();
    assert.equal((await attempt).status, "unknown");
  }
});

test('a send that starts before its deadline and ends after it is still observed to completion', async (t) => {
  const scope = cleanupScope(t);
  // A live budget longer than the send deadline, as in production (120 s vs. what is left).
  let time = 1_000_000;
  const host = fixture(scope, [{ type: "compaction", status: "completed", trigger: "manual" }],
    undefined, false, undefined, { timeoutMs: 1_000, now: () => time });
  const send = host.ref.send;
  // The send takes past its deadline, so the boundary arrives after it.
  host.ref.send = async (text, options) => { time += 80; return send(text, options); };
  const result = await host.gateway.compact("a", undefined, {
    id: "late-request", sendBy: time + 40, dispatch: admit, checkpoint: async () => {}, current: () => true, fault: host.fault, cleanupFault: host.cleanupFault,
  });
  assert.equal(result.status, "completed");
  assert.equal(host.sendCount(), 1);
});

test('an observer read that fails travels on the observation with its error, and is that same fault before sending', async (t) => {
  const scope = cleanupScope(t);
  const native = observer(null);
  const fault = new Error('Claude observer file could not be read', { cause: Object.assign(new Error('EACCES'), { code: 'EACCES' }) });
  native.read = async () => { throw fault; };
  const host = fixture(scope, [], undefined, false, [], { observer: native });
  const agent = await host.gateway.refresh('a').result;
  assertSame(agent?.observer, { kind: 'fault', error: fault }, 'the observation keeps the error, cause and all');
  await assert.rejects(host.gateway.compact('a', agent ?? undefined), error => error === fault,
    'the dispatch guard rethrows the fault itself, so the worker\'s cause keeps the underlying error');
  assert.equal(host.sendCount(), 0);
  assert.deepEqual(host.starts('queue'), [], 'a queue failure cannot hide the fault');
});

test('an observer read caught mid-write is a fault to retry before sending, and one that could not be set up is a refusal', async (t) => {
  const scope = cleanupScope(t);
  for (const [kind, expected] of [['torn', 'fault'], ['setup', 'refusal']] as const) {
    const native = observer(null);
    native.read = async () => (kind === 'torn' ? { kind, directory: '/unused' } : { kind });
    const host = fixture(scope, [], undefined, false, [], { observer: native });
    const agent = await host.gateway.refresh('a').result;
    assert.equal(agent?.observer?.kind, kind);
    assertSame(await host.gateway.compact('a', agent ?? undefined).then(() => null, (error: unknown) => error),
      expected === 'refusal'
        ? anInstanceOf(Refusal, { code: 'observer_not_set_up' })
        : anInstanceOf(ObserverFileFault, { path: join('/unused', 'ledger.json'), code: 'mid_write' }),
      `${kind}: a ${expected}`);
    assert.equal(host.sendCount(), 0);
    assert.deepEqual(host.starts('queue'), [], `${kind}: a queue failure cannot hide it`);
  }
});

test('a session whose observer this plugin instance did not start never receives a send until it resumes', async (t) => {
  const scope = cleanupScope(t);
  const native = observer(null);
  native.startedHere = () => false;
  const host = fixture(scope, [], undefined, false, [], { observer: native });
  assert.equal((await host.gateway.refresh("a").result)?.resumeRequired, true);
  await assert.rejects(host.gateway.compact('a', (await observation(host.gateway, "a"))),
    refusedWith('resume_required'));
  assert.equal(host.sendCount(), 0);
  await assert.rejects(host.gateway.automatic((await observation(host.gateway, "a"))),
    refusedWith('resume_required'));
  assert.equal(host.sendCount(), 0);
});

test('observer ownership is rechecked at the dispatch boundary, in memory, and ends the attempt at once', async (t) => {
  const scope = cleanupScope(t);
  const native = observer(null);
  let ownershipChecks = 0;
  let markerPersisted = false;
  native.startedHere = () => { ownershipChecks++; return !markerPersisted; };
  const host = fixture(scope, [], undefined, false, [], { observer: native });
  const saved: OperationEvidence[] = [];
  const result = await host.gateway.compact('a', (await observation(host.gateway, "a")), {
    id: 'ownership-race', sendBy: host.clock.now() + 30_000,
    dispatch: async evidence => { saved.push(evidence); markerPersisted = true; return Infinity; },
    checkpoint: async evidence => { saved.push(evidence); },
    current: () => true, fault: host.fault, cleanupFault: host.cleanupFault,
  });
  assert.equal(result.status, 'unknown');
  assert.equal(result.reason, 'observer_changed');
  // Two observations before the marker, then the boundary check.
  assert.equal(ownershipChecks, 4);
  assert.equal(saved.at(-1)?.invalidated, true, 'invalidated, so the worker does not wait out the observation');
  assert.equal(host.sendCount(), 0);
});

test('an absent or unreadable observer is not misreported as a session awaiting reload, and reading it never throws', async (t) => {
  const scope = cleanupScope(t);
  const unreadable = new Error('Claude observer could not be read');
  // An absent observer reaches its preparation, which refuses it; an
  // unreadable one is refused with its own fault before preparation.
  for (const [read, refused] of [
    [async () => ({ kind: 'none' as const }), sameAs(anInstanceOf(Refusal, { code: 'observer_unavailable' }))],
    [async () => { throw unreadable; }, (error: unknown) => error === unreadable],
  ] as const) {
    const native = observer(null);
    native.read = read;
    native.startedHere = () => false;
    native.prepare = () => native.preparation(async () => { throw new Refusal('Claude observer unavailable', 'observer_unavailable'); });
    const host = fixture(scope, [], undefined, false, [], { observer: native });
      const agent = (await observation(host.gateway, "a"));
    assert.equal(agent.resumeRequired, undefined);
    await assert.rejects(host.gateway.compact('a', agent), refused);
    assert.equal(host.sendCount(), 0);
  }
});

test('idle pending input is distinguished from an active reply without allowing dispatch', async (t) => {
  const scope = cleanupScope(t);
  const native = observer(null);
  const read = native.read;
  let activity: Partial<NativeFacts> = { working: true, hasInput: true, inputOnlySince: 1000 };
  native.read = async (id) => {
    const current = await read(id);
    return current.kind === 'live' ? { ...current, facts: { ...current.facts, ...activity } } : current;
  };
  const host = fixture(scope, [], undefined, false, [], { observer: native });
  const stuck = (await observation(host.gateway, "a"));
  assert.equal(stuck.idle, false);
  assert.equal(stuck.busyReason, 'input');
  assert.equal(stuck.inputIdleSince, 1000);
  await assert.rejects(host.gateway.automatic(stuck), Refusal);
  assert.equal(host.sendCount(), 0);
  // The host's own turn or permission request means the input is not all that is left.
  host.setAgent({ status: 'running' });
  assert.equal((await host.gateway.refresh("a").result)?.inputIdleSince, null);
  host.setAgent({ status: 'idle', attentionReason: 'permission' });
  const asking = (await observation(host.gateway, "a"));
  assert.equal(asking.inputIdleSince, null);
  assert.equal(asking.busyReason, 'permission', 'a permission request is named before waiting input');
  host.setAgent({ attentionReason: null });
  activity = { working: true, hasInput: true, inputOnlySince: null };
  assert.equal((await host.gateway.refresh("a").result)?.inputIdleSince, null);
  activity = {};
  assert.equal((await host.gateway.refresh("a").result)?.idle, true);
  assert.equal((await host.gateway.refresh("a").result)?.inputIdleSince, null);
  host.stop();
});


test("a message waiting in Paseo's queue makes the conversation busy with input, and a held one does not", async (t) => {
  const scope = cleanupScope(t);
  const host = fixture(scope, []);
  const queued = { held: false, state: 'queued' }, dispatching = { held: false, state: 'dispatching' }, held = { held: true, state: 'queued' };
  for (const [items, expected] of [
    [[], [true, 'reply', null]],
    [[held], [true, 'reply', null]],
    [[queued], [false, 'input', null]],
    [[held, dispatching], [false, 'input', null]],
  ] as const) {
    host.ref.queue.list = async () => ({ items: [...items] });
    const { idle, busyReason, inputIdleSince } = await observation(host.gateway, "a");
    assert.deepEqual([idle, busyReason, inputIdleSince], expected, JSON.stringify(items));
  }
  // One already known not to take a compaction is not asked about.
  const asked = host.starts('queue').length;
  for (const patch of [{ status: 'running' }, { status: 'idle', background: true }]) {
    host.setAgent(patch);
    await observation(host.gateway, "a");
  }
  assert.equal(host.starts('queue').length, asked);
});

// COMPAT(agentQueue): added in Paseo v0.19.0; remove once the minimum is 0.19.0 or later.
test("a conversation of a host without message queues is idle as before", async (t) => {
  const scope = cleanupScope(t);
  const host = createGateway({ observer: observer(null), now: () => START, timers: fakeTimers(), answered: () => {} });
  scope.defer(() => host.stop());
  const paseo = paseoHost({ config: { get: async () => ({ config: { providers: {} } }) },
    agents: { ref: () => ({ refresh: async () => hostAgent("/work") }) } });
  host.attach({ ...paseo, agents: { ...paseo.agents, ref: id => {
    const { refresh, send, timeline } = paseo.agents.ref(id);
    return { refresh, send, timeline };
  } } });
  assert.equal((await observation(host.gateway, "a")).idle, true);
});

test("completion verification does not read the queue after the send", async (t) => {
  const scope = cleanupScope(t);
  const host = fixture(scope, COMPLETED);
  const { send } = host.ref;
  let askedBefore = 0;
  host.ref.send = async (...args) => {
    askedBefore = host.starts("queue").length;
    await send(...args);
  };
  assert.equal((await host.clock.finish(host.gateway.compact("a"), 40)).status, "completed");
  assert.equal(host.sendCount(), 1);
  assert.equal(host.starts("queue").length, askedBefore);
});

test("every external gateway wait is bounded, including send and release", async (t) => {
  const scope = cleanupScope(t);
  for (const stalled of ["send", "subscribe", "refresh", "release"] as const) {
    const host = fixture(scope, [{ type: "compaction", status: "completed", trigger: "manual" }],
      undefined, false, undefined, { timeoutMs: 50, dispatchTimeoutMs: 5, cleanupTimeoutMs: 5 });
    const never = () => new Promise<never>(() => {});
    if (stalled === "send") host.ref.send = never;
    if (stalled === "refresh") host.ref.refresh = never;
    if (stalled === "subscribe" || stalled === "release") {
      const subscribe = host.ref.timeline.subscribe;
      host.ref.timeline.subscribe = listener => {
        const result = subscribe(listener);
        if (stalled === "subscribe") result.ready = never();
        else result.release = never;
        return result;
      };
    }
    // A wait that expires before sending is a fault for the worker to retry.
    // Its bound is what is left of the send deadline, 50 ms, from the start of
    // the stalled call.
    if (stalled === "subscribe" || stalled === "refresh") {
      const attempt = host.clock.watch(host.gateway.compact("a", undefined, { id: "stalled", sendBy: host.clock.now() + 50,
        dispatch: admit, checkpoint: async () => {}, current: () => true, fault: host.fault, cleanupFault: host.cleanupFault }));
      const startedAt = await host.startOf(stalled);
      await assert.rejects(host.clock.endsAt(attempt, startedAt + 50, stalled), WindowEnded, stalled);
      assert.equal(host.sendCount(), 0, stalled);
      assert.equal(host.clock.timers.pending, 0, `${stalled}: nothing is left armed once the attempt ended`);
      continue;
    }
    const attempt = host.clock.watch(host.gateway.compact("a"));
    if (stalled === "send") {
      // The send is waited on for its own 5 ms, then observation polls until
      // the live budget ends.
      const sentAt = await host.startOf("send");
      await host.clock.to(sentAt + 4);
      assert.deepEqual(host.starts("receipt"), [], "send: still waiting on the send");
      await host.clock.to(sentAt + 5);
      assert.deepEqual(host.starts("receipt"), [sentAt + 5], "send: observed once the send's wait ends");
      assert.equal((await host.clock.endsAt(attempt, sentAt + 50, stalled)).status, "unknown", stalled);
    } else {
      // The release is waited on for the cleanup's own 5 ms.
      const releasedAt = await host.startOf("release");
      assert.equal((await host.clock.endsAt(attempt, releasedAt + 5, stalled)).status, "completed", stalled);
    }
    assert.equal(host.ended({ agent: ENDED_AGENT, turnId: "compact-1", outcome: { kind: "completed" } }), false, stalled);
    assert.equal(host.clock.timers.pending, 0, `${stalled}: nothing is left armed once the attempt ended`);
    host.stop();
  }
});

test("by default, an attempt's cleanup is waited on for one second", async (t) => {
  const scope = cleanupScope(t);
  const host = fixture(scope, [{ type: "compaction", status: "completed", trigger: "manual" }],
    undefined, false, undefined, { cleanupTimeoutMs: undefined });
  const subscribe = host.ref.timeline.subscribe;
  host.ref.timeline.subscribe = listener => {
    const result = subscribe(listener);
    result.release = () => new Promise<never>(() => {});
    return result;
  };
  const attempt = host.clock.watch(host.gateway.compact("a"));
  const releasedAt = await host.startOf("release");
  assert.equal((await host.clock.endsAt(attempt, releasedAt + 1_000, "the default cleanup bound")).status, "completed");
});

test("stopping the gateway ends a waiting attempt at once and leaves none of its timers armed", async (t) => {
  const scope = cleanupScope(t);
  // Before sending, a read that never ends is abandoned and the attempt fails
  // for the worker to classify.
  const before = fixture(scope, [], undefined, false, [], { observer: observer(null) });
  // The reads the test stalls, as they start.
  const seen = changes();
  let reading = false, refetching = false;
  const agent = (await observation(before.gateway, "a"));
  before.ref.refresh = () => { reading = true; seen.changed(); return new Promise<never>(() => {}); };
  const unsent = before.gateway.automatic(agent);
  await seen.until(() => reading);
  before.stop();
  await assert.rejects(unsent, Stopped);
  assert.equal(before.sendCount(), 0);
  assert.equal(before.clock.timers.pending, 0, "the read's deadline is cleared");
  // After sending, a history read that never ends is abandoned and the outcome
  // stays unknown for reconciliation.
  const after = fixture(scope, [], undefined, false, [], { observer: observer({ status: "completed", reason: "completed", detail: "Native PostCompact" }),
    timeoutMs: 120_000 });
  const send = after.ref.send;
  after.ref.send = async (text, options) => {
    await send(text, options);
    after.emit({ agentId: "a", event: { type: "subscription_restored" }, subscriptionId: "s" });
  };
  after.ref.timeline.refetch = () => { refetching = true; seen.changed(); return new Promise<never>(() => {}); };
  const observing = after.gateway.automatic((await observation(after.gateway, "a")));
  await seen.until(() => refetching);
  after.stop();
  const result = await observing;
  assert.equal(result.status, "unknown");
  assert.equal(after.sendCount(), 1);
  assert.equal(after.clock.timers.pending, 0, "the history read's deadline is cleared");
});

test("an attempt that gave up on its preparation still has it retired, as unsent, once it lands", async (t) => {
  const scope = cleanupScope(t);
  for (const ending of ["deadline", "stop"] as const) {
    const native = observer(null);
    // The preparation, held until the test lets it land; what its retirement retired, once it has.
    const landing = gate(scope), seen = changes();
    let retired: string | null = null;
    native.prepare = (_agent, _cache, _expires, id = native.operation.id) => native.preparation(
      async () => { await landing.pass(); return { ...native.operation, id }; },
      async (sent, prepared) => { retired = `${prepared?.id}:${sent}`; seen.changed(); });
    const host = fixture(scope, [], undefined, false, [], { observer: native });
    const attempt = host.clock.watch(host.gateway.automatic((await observation(host.gateway, "a")), undefined, {
      id: `late-${ending}`, sendBy: host.clock.now() + 30_000, dispatch: admit, checkpoint: async () => {}, current: () => true, fault: host.fault, cleanupFault: host.cleanupFault,
    }));
    await landing.reached;
    const preparingAt = host.clock.timers.now();
    // The read gives up 5 s after the preparation started, then the cleanup's
    // wait on its retirement, which queues behind it, one second later.
    const ended = ending === "stop" ? (host.stop(), attempt.outcome)
      : host.clock.endsAt(attempt, preparingAt + 6_000, "the preparation's read, then its cleanup");
    await assert.rejects(ended, ending === "stop" ? Stopped : localTimeout("preparation"), `${ending}: the attempt fails`);
    // The preparation lands only after the attempt has ended.
    landing.release();
    await seen.until(() => retired !== null);
    assert.equal(retired, `late-${ending}:false`, `${ending}: the request it left is retired, as unsent`);
    assert.equal(host.sendCount(), 0, ending);
    assert.equal(host.clock.timers.pending, 0, `${ending}: nothing is left armed`);
  }
});

// An observer whose first preparation of a request lands only when the test
// lets it, recording each write to the request as it happens.
function stalledPreparation(scope: CleanupScope) {
  const native = observer(null);
  const writes: string[] = [];
  let preparations = 0;
  const landing = gate(scope);
  native.prepare = (_agent, _cache, _expires, id = native.operation.id) => {
    const preparation = ++preparations;
    return native.preparation(async () => {
      if (preparation === 1) await landing.pass();
      writes.push(`prepare ${preparation}`);
      return { ...native.operation, id };
    }, async () => { writes.push(`retire ${preparation}`); });
  };
  native.release = async () => { writes.push("release"); };
  return { native, writes, reached: landing.reached, land: landing.release };
}

// An attempt that gives up on its stalled preparation at the read deadline,
// and then on its cleanup.
async function abandonedPreparation(host: ReturnType<typeof fixture>, reached: Promise<void>, id: string) {
  const attempt = host.clock.watch(host.gateway.automatic((await observation(host.gateway, "a")), undefined, {
    id, sendBy: host.clock.now() + 30_000, dispatch: admit, checkpoint: async () => {}, current: () => true, fault: host.fault, cleanupFault: host.cleanupFault,
  }));
  await reached;
  // Five seconds of its read, then one of its cleanup's wait.
  await assert.rejects(host.clock.endsAt(attempt, host.clock.timers.now() + 6_000, "the abandoned preparation"),
    localTimeout("preparation"), "the attempt gives up on its preparation");
}

test("a retry prepares a conversation's native request only after an earlier attempt's late writes to it end", async (t) => {
  const scope = cleanupScope(t);
  const { native, writes, reached, land } = stalledPreparation(scope);
  const host = fixture(scope, [], undefined, false, [], { observer: native });
  await abandonedPreparation(host, reached, "retried");
  const agent = (await observation(host.gateway, "a"));
  const execution = () => ({ id: "retried", sendBy: host.clock.now() + 30_000, dispatch: admit, checkpoint: async () => {}, current: () => true, fault: host.fault, cleanupFault: host.cleanupFault });
  // While that preparation is still being written, a retry waits for it as a
  // read before sending, and gives up at the read deadline.
  // Its wait for the conversation's turn starts with the call itself.
  const calledAt = host.clock.timers.now();
  const waiting = host.clock.watch(host.gateway.automatic(agent, undefined, execution()));
  await assert.rejects(host.clock.endsAt(waiting, calledAt + 5_000, "the retry's wait for the earlier attempt's writes"),
    localTimeout("turn"), "the retry fails before sending, for the worker to retry");
  assert.deepEqual(writes, [], "nothing is written while the earlier preparation is held, the retry's included");
  // The next retry prepares once the earlier preparation has landed and been retired.
  const next = host.gateway.automatic(agent, undefined, execution());
  land();
  assert.equal((await host.clock.finish(next, 40)).status, "unknown");
  assert.deepEqual(writes, ["prepare 1", "retire 1", "prepare 2", "retire 2"]);
  assert.equal(host.sendCount(), 1);
});

test("releasing a finished operation's native request waits for an attempt's late writes to it", async (t) => {
  const scope = cleanupScope(t);
  const { native, writes, reached, land } = stalledPreparation(scope);
  const host = fixture(scope, [], undefined, false, [], { observer: native });
  await abandonedPreparation(host, reached, "finished");
  const finished = storedOperation({ id: "finished", agentId: "a", evidence: {
    native: { id: "finished", launchId: "launch", generation: "generation", sessionId: "native-a", revision: 1 } } });
  const released = host.gateway.release(finished);
  land();
  await released;
  assert.deepEqual(writes, ["prepare 1", "retire 1", "release"]);
});

test("a preparation that fails after the attempt stopped waiting on it reaches the attempt's owner", async (t) => {
  const scope = cleanupScope(t);
  const native = observer(null);
  // The preparation, as it starts, and its file work, which the test fails late.
  const seen = changes(), failing = held<never>(scope);
  let preparing = false;
  native.prepare = () => native.preparation(() => {
    preparing = true;
    seen.changed();
    return failing.promise;
  });
  native.release = async () => {};
  const host = fixture(scope, [], undefined, false, [], { observer: native });
  await abandonedPreparation(host, seen.until(() => preparing), "late-failure");
  assert.deepEqual(host.faults, [], "nothing has failed yet");
  // A permission error on the request file, after the attempt gave up on it.
  const failure = new Error("EACCES: request.json");
  failing.reject(failure);
  // A finished operation's release takes the conversation's turn only once
  // that preparation's file work has ended.
  await host.gateway.release(storedOperation({ id: "late-failure", agentId: "a", evidence: { native: {
    id: "late-failure", launchId: "launch", generation: "generation", sessionId: "native-a", revision: 1 } } }));
  assert.deepEqual(host.faults, [failure], "the failure reaches the run that started the attempt");
});

test("a failed retirement or subscription release goes to the attempt's owner and leaves its outcome alone", async (t) => {
  const scope = cleanupScope(t);
  const boundary = [{ type: "compaction", status: "completed", trigger: "manual" }];
  const native = observer({ status: "completed", reason: "completed", detail: "Native PostCompact" });
  const retirement = new Error("EIO: retiring the request"), release = new Error("EIO: releasing the subscription");
  native.prepare = (_agent, _cache, _expires, id = native.operation.id) =>
    native.preparation(async () => ({ ...native.operation, id }), async () => { throw retirement; });
  const host = fixture(scope, boundary, undefined, false, boundary, { observer: native, timeoutMs: 1_000 });
  const subscribe = host.ref.timeline.subscribe;
  host.ref.timeline.subscribe = listener => {
    const result = subscribe(listener);
    result.release = async () => { throw release; };
    return result;
  };
  const outcome = await host.gateway.automatic((await observation(host.gateway, "a")));
  assert.equal(outcome.status, "completed", "the attempt's own outcome is kept");
  assert.equal(host.cleanups.length, 2, "each cleanup failure reaches its owner once");
  assert.deepEqual(new Set(host.cleanups), new Set([retirement, release]), "each cleanup failure reaches its owner");
  assert.deepEqual(host.faults, [], "a cleanup failure never explains the attempt");
});

test("readiness a subscription loses because the attempt's cleanup released it is no fault", async (t) => {
  const scope = cleanupScope(t);
  const host = fixture(scope, [{ type: "compaction", status: "completed", trigger: "manual" }],
    undefined, false, undefined, { timeoutMs: 50, cleanupTimeoutMs: 5 });
  const subscribe = host.ref.timeline.subscribe;
  host.ref.timeline.subscribe = listener => {
    const result = subscribe(listener);
    // As the Paseo client does: a release before the first snapshot rejects
    // the readiness it never reached.
    const readiness = held<void>(scope);
    result.ready = readiness.promise;
    const release = result.release;
    result.release = async () => { readiness.reject(new Error("Subscription released")); return release(); };
    return result;
  };
  const attempt = host.clock.watch(host.gateway.compact("a", undefined, { id: "released", sendBy: host.clock.now() + 50,
    dispatch: admit, checkpoint: async () => {}, current: () => true, fault: host.fault, cleanupFault: host.cleanupFault }));
  // Readiness is waited on for what is left of the send deadline from the subscription.
  const subscribedAt = await host.startOf("subscribe");
  await assert.rejects(host.clock.endsAt(attempt, subscribedAt + 50, "readiness"), WindowEnded);
  // The cleanup's release rejected the readiness the gateway still held.
  assert.deepEqual(host.ends("release"), [subscribedAt + 50], "the release delivered the readiness's rejection");
  assert.deepEqual(host.faults, [], "the deadline that ended the wait is the attempt's fault");
});

test("a retirement or subscription release that fails after the cleanup wait still reaches the attempt's owner", async (t) => {
  const scope = cleanupScope(t);
  const drained = drainer();
  const boundary = [{ type: "compaction", status: "completed", trigger: "manual" }];
  const native = observer({ status: "completed", reason: "completed", detail: "Native PostCompact" });
  // Both cleanup steps, which the test fails once the cleanup wait has ended.
  const retiring = held<never>(scope), releasing = held<never>(scope);
  let retirementAsked = false, releaseAsked = false;
  native.prepare = (_agent, _cache, _expires, id = native.operation.id) =>
    native.preparation(async () => ({ ...native.operation, id }),
      () => { retirementAsked = true; return retiring.promise; });
  const host = fixture(scope, boundary, undefined, false, boundary, { observer: native, timeoutMs: 1_000, cleanupTimeoutMs: 5 });
  const subscribe = host.ref.timeline.subscribe;
  host.ref.timeline.subscribe = listener => {
    const result = subscribe(listener);
    result.release = () => { releaseAsked = true; return releasing.promise; };
    return result;
  };
  const attempt = host.clock.watch(host.gateway.automatic((await observation(host.gateway, "a"))));
  // Both cleanup steps start together, and are waited on for the cleanup's 5 ms.
  const releasedAt = await host.startOf("release");
  assert.ok(retirementAsked && releaseAsked, "both cleanup steps were asked for");
  assert.equal((await host.clock.endsAt(attempt, releasedAt + 5, "the cleanup wait")).status, "completed",
    "the cleanup wait ended; the attempt's outcome is kept");
  assert.deepEqual(host.cleanups, [], "nothing has failed yet");
  const retirement = new Error("EIO: retiring the request"), release = new Error("EIO: releasing the subscription");
  retiring.reject(retirement);
  releasing.reject(release);
  await drained();
  assert.equal(host.cleanups.length, 2, "each cleanup failure reaches its owner once");
  assert.deepEqual(new Set(host.cleanups), new Set([retirement, release]));
  assert.deepEqual(host.faults, [], "a cleanup failure never explains the attempt");
});

test("stopping the gateway also ends the wait on an attempt's cleanup", async (t) => {
  const scope = cleanupScope(t);
  for (const at of ["cleanup", "observation"] as const) {
    const items = at === "cleanup" ? [{ type: "compaction", status: "completed", trigger: "manual" }] : [];
    const host = fixture(scope, items, undefined, false, undefined, { timeoutMs: 120_000 });
    // Releasing the subscription never ends.
    const subscribe = host.ref.timeline.subscribe;
    host.ref.timeline.subscribe = listener => {
      const result = subscribe(listener);
      result.release = () => new Promise<never>(() => {});
      return result;
    };
    const attempt = host.clock.watch(host.gateway.compact("a"));
    // Stopped once the release is asked for, or once the attempt has read
    // Claude's receipt and waits for its next poll, before cleanup starts.
    if (at === "cleanup") await host.startOf("release");
    else {
      await host.startOf("receipt");
      await host.clock.drained();
      assert.deepEqual(host.starts("release"), [], "observation: cleanup has not started");
    }
    host.stop();
    // With no time moved: the stop itself ends the wait.
    await host.clock.drained();
    assert.equal(attempt.settled, true, `${at}: the stop ended the attempt`);
    assert.equal((await attempt.outcome).status, at === "cleanup" ? "completed" : "unknown", at);
    assert.equal(host.starts("release").length, 1, `${at}: the release is still asked for`);
    assert.equal(host.clock.timers.pending, 0, `${at}: nothing is left armed`);
  }
});

test("stable identity and durable send marker precede provider dispatch", async (t) => {
  const scope = cleanupScope(t);
  const host = fixture(scope, [{ type: "compaction", status: "completed", trigger: "manual" }]);
  const checkpoints: OperationEvidence[] = [];
  let marked = false;
  const send = host.ref.send;
  host.ref.send = async (text, options) => {
    assert.equal(options.messageId, "caller-request");
    assert.ok(marked, "the marker was admitted before the send");
    return send(text, options);
  };
  const result = await host.gateway.compact("a", undefined, {
    id: "caller-request", sendBy: host.clock.now() + 1000,
    dispatch: async evidence => { checkpoints.push(evidence); marked = true; return Infinity; },
    checkpoint: async evidence => { checkpoints.push(evidence); }, current: () => true, fault: host.fault, cleanupFault: host.cleanupFault,
  });
  assert.equal(result.status, "completed");
  assert.equal(checkpoints.at(-1)?.boundary, true);
  assert.equal(checkpoints.at(-1)?.turnId, "compact-1");
  assert.ok(checkpoints.every(evidence => !("dispatchStartedAt" in evidence)),
    "the marker's time is the worker's to write, never part of the evidence the gateway saves");
});

test("a marker save that outlasts the send deadline but not its own bound is still followed by the send", async (t) => {
  const scope = cleanupScope(t);
  const host = fixture(scope, [{ type: "compaction", status: "completed", trigger: "manual" }], undefined, false, undefined,
    { timeoutMs: 1_000 });
  const sendBy = host.clock.now() + 1_000, saving = gate(scope);
  let admittedAt: number | null = null;
  const attempt = host.gateway.compact("a", undefined, {
    id: "slow-marker", sendBy, fault: host.fault, cleanupFault: host.cleanupFault,
    dispatch: async () => { const at = host.clock.now(); await saving.pass(); admittedAt = at; return at + OBSERVATION_MS; },
    checkpoint: async () => {},
    // The worker's own rule: until the send deadline, then for the observation after the marker.
    current: at => at < (admittedAt === null ? sendBy : admittedAt + OBSERVATION_MS),
  });
  // The save lands in the last millisecond of its 30-second bound, long after the send deadline.
  const askedAt = await host.startOf("dispatch");
  await host.clock.to(askedAt + 29_999);
  saving.release();
  assert.equal((await host.clock.finish(attempt, 1_000)).status, "completed", "an admitted marker is followed by the send");
  assert.equal(host.sendCount(), 1);
});

// The real worker behind the gateway, with its marker admission given up on:
// while it waits in the state queue, or once its save is applied and held.
for (const phase of ["queued", "applied"] as const) {
  test(`a marker admission given up on while ${phase === "queued" ? "it waits in the queue is refused, and the request is retried" : "its publication is held still lands, and the request is observed, never resent"}`, async (t) => {
    const scope = cleanupScope(t);
    const host = fixture(scope, [{ type: "compaction", status: "completed", trigger: "manual" }]);
    const time = host.clock.now();
    const agent = await host.gateway.refresh("a").result;
    assert.ok(agent);
    // Its send window outlasts the wait, as an automatic reservation's can, so
    // only the wait's end decides what happens.
    let state: State = { version: 1, disabled: [], jobs: [], operations: [{
      id: "given-up", agentId: "a", revision: agent.revision ?? "", target: targetOf(agent), kind: "manual", state: "requested",
      createdAt: time, updatedAt: time, result: null, inputFingerprint: "given-up", sendBy: time + MARKER_SAVE_TIMEOUT_MS * 2, attempt: 0 }] };
    const queue = createQueue(), held = gate(scope);
    // Queued: a transaction ahead of the admission holds the queue from the
    // read just before sending. Applied: the admission's transaction has
    // written the marker, and its publication is held.
    // Set when the attempt asks the worker to admit its marker, so the next
    // transaction is the admission, not the save of the prepared request; then
    // when that admission is asked for, and when the worker asks for its
    // classification of the attempt's end.
    let admitting = false, admissionAsked = false, classificationAsked = false;
    const seen = changes();
    // The transaction holding the queue, once it is queued.
    let ahead: Promise<void> = Promise.resolve();
    if (phase === "queued") {
      const subscribe = host.ref.timeline.subscribe;
      host.ref.timeline.subscribe = listener => { ahead = queue.run(() => held.pass()); return subscribe(listener); };
    }
    const update = <T>(change: (state: State) => T) => {
      if (admissionAsked) classificationAsked = true;
      else if (phase === "queued" && admitting) { admissionAsked = true; seen.changed(); }
      return queue.run(async () => {
        const next = structuredClone(state);
        const value = change(next);
        const marked = next.operations[0].evidence?.dispatchStartedAt !== undefined &&
          state.operations[0].evidence?.dispatchStartedAt === undefined;
        // Applied: the marker is written, and its publication held until the
        // gateway has given up on it.
        if (phase === "applied" && marked) { admissionAsked = true; seen.changed(); await held.pass(); }
        state = next;
        return value;
      });
    };
    const reporter = testReporter(scope);
    const worker = createOperationWorker({
      store: { read: async () => structuredClone(state), write: async next => { state = structuredClone(next); } },
      update, settings: async () => ({ ...DEFAULT_SETTINGS }), now: host.clock.now,
      gateway: host.gateway, timers: host.clock.timers, reporter,
    });
    scope.defer(() => worker.stop());
    worker.admit(state.operations[0].id, { ...host.gateway, compact: (id, expected, execution) => host.gateway.compact(id, expected,
      { ...execution, dispatch: (evidence, signal, end) => { admitting = true; return execution.dispatch(evidence, signal, end); } }) }, Infinity);
    const run = worker.reconcile();
    // The gateway's wait on the admission is armed once it has asked for it.
    await seen.until(() => admissionAsked);
    // The wait's whole bound, and everything its end starts: the worker has
    // asked to classify the attempt by then. When the bound ends is the marker
    // bound's own test; a later end fails here at once.
    await host.clock.tick(MARKER_SAVE_TIMEOUT_MS);
    await host.clock.drained();
    assert.equal(classificationAsked, true, "the gateway gave up on the admission within its bound");
    // Released only once the worker has asked to classify the attempt, so its
    // classification decides on the marker its own transaction finds.
    held.release();
    await host.clock.finish(run, 0);
    await ahead;
    assert.equal(host.sendCount(), 0, "nothing is sent once the gateway gave up on the admission");
    const operation = state.operations[0];
    const gaveUp = anInstanceOf(LocalTimeout, { step: "marker" });
    if (phase === "queued") {
      assert.equal(operation.evidence?.dispatchStartedAt, undefined, "the abandoned admission was refused");
      assert.equal(operation.state, "requested", "an attempt that sent nothing is retried");
      reporter.assertReports([{ subject: "operation given-up", error: gaveUp }], "the save that did not end is reported as the wait on it ends");
      worker.stop();
      reporter.assertReports([{ subject: "operation given-up", error: gaveUp }], "and not again");
    } else {
      assert.equal(operation.state, "observing", "the marker landed, so the request may have been sent");
      assert.ok(operation.evidence?.dispatchStartedAt !== undefined);
      reporter.assertReports([{ subject: "operation given-up", error: gaveUp }],
        "the save that did not end is reported once");
      await host.clock.tick(OBSERVATION_MS);
      await host.clock.finish(worker.reconcile(), 0);
      assert.equal(state.operations[0].state, "unknown", "observed until its deadline, never resent");
      assert.equal(host.sendCount(), 0);
    }
  });
}

test("a marker save that outlasts its bound is abandoned, and the attempt ends at that deadline with nothing sent", async (t) => {
  const scope = cleanupScope(t);
  const host = fixture(scope, [{ type: "compaction", status: "completed", trigger: "manual" }]);
  // The signal the gateway hands the admission it waits on, once it has asked.
  const admission: { signal?: AbortSignal } = {}, asked = gate(scope);
  // The agreed bound on the marker's save: 30 seconds of elapsed time.
  const EXPECTED_MARKER_SAVE_TIMEOUT_MS = 30_000;
  const attempt = host.clock.watch(host.gateway.compact("a", undefined, {
    id: "stuck-marker", sendBy: host.clock.now() + EXPECTED_MARKER_SAVE_TIMEOUT_MS * 2,
    fault: host.fault, cleanupFault: host.cleanupFault, checkpoint: async () => {}, current: () => true,
    dispatch: async (_evidence, signal) => { admission.signal = signal; await asked.pass(); return Infinity; },
  }));
  // The save is waited on from when the attempt asks for it.
  const askedAt = await host.startOf("dispatch");
  await asked.reached;
  await assert.rejects(host.clock.endsAt(attempt, askedAt + EXPECTED_MARKER_SAVE_TIMEOUT_MS, "the marker save's bound",
    () => assert.equal(admission.signal?.aborted, false, "waited on until its bound")),
  localTimeout("marker"), "the attempt ends with the marker save's deadline");
  assert.equal(admission.signal?.aborted, true, "the admission is abandoned, so a queued one is refused");
  assert.equal(host.sendCount(), 0);
});

test("failed marker persistence never sends and late send rejection is consumed", async (t) => {
  const scope = cleanupScope(t);
  const host = fixture(scope, []);
  const drained = drainer();
  // A fault before sending, or a marker the worker refused, is the worker's to
  // classify, so it is thrown, not an outcome.
  const diskFull = new Error("disk full");
  await assert.rejects(host.gateway.compact("a", undefined, {
    id: "caller-request", sendBy: host.clock.now() + 1000,
    dispatch: async () => { throw diskFull; }, checkpoint: async () => {}, current: () => true, fault: host.fault,
    cleanupFault: host.cleanupFault,
  }), error => error === diskFull);
  assert.equal(host.sendCount(), 0);
  const sending = held<never>(scope);
  host.ref.send = async () => sending.promise;
  const attempt = host.clock.watch(host.gateway.compact("a"));
  // The send's wait ends with the live budget, and the attempt with it.
  const sentAt = await host.startOf("send");
  assert.equal((await host.clock.endsAt(attempt, sentAt + 40, "the live budget")).status, "unknown");
  sending.reject(new Error("late rejection"));
  // An unhandled rejection would be reported while the test still runs.
  await drained();
});

test("recovery requires both the native receipt and the exact message's command boundary", async (t) => {
  const scope = cleanupScope(t);
  const native = observer({ status: "completed", reason: "completed", detail: "receipt" });
  const host = fixture(scope, [], undefined, false, [], { observer: native });
  const evidence: NonNullable<StoredOperation["evidence"]> = { dispatchStartedAt: 1, native: { id: "caller-request",
    launchId: "launch", generation: "gen", sessionId: "native-a", revision: 1 } };
  const operation: StoredOperation = {
    id: "caller-request", agentId: "a", revision: "rev", target: { sessionId: "native-a", activityKey: null },
    kind: "manual", state: "observing", createdAt: 1, updatedAt: 1, result: null, inputFingerprint: null, evidence,
  };
  assert.equal(await host.inspect(operation), null, "native completion alone is insufficient");
  host.ref.timeline.refetch = async () => ({ entries: [
    { turnId: "our-turn", item: { type: "user_message", clientMessageId: operation.id } },
    { turnId: "foreign-turn", item: { type: "compaction", status: "completed", trigger: "manual" } },
  ] });
  assert.equal(await host.inspect(operation), null);
  host.ref.timeline.refetch = async () => ({ entries: [
    { turnId: "our-turn", item: { type: "user_message", clientMessageId: operation.id } },
    { turnId: "our-turn", item: { type: "compaction", status: "completed", trigger: "manual" } },
  ] });
  assert.equal((await host.inspect(operation))?.status, "completed");
  host.ref.timeline.refetch = async () => ({ entries: [
    { turnId: "our-turn", item: { type: "user_message", clientMessageId: operation.id } },
    { turnId: "next-turn", item: { type: "user_message", clientMessageId: "steered" } },
    { turnId: "our-turn", item: { type: "compaction", status: "completed", trigger: "manual" } },
  ] });
  assert.equal((await host.inspect(operation))?.status, "completed", "later input is not evidence");
  // A record stored as invalidated by an earlier release keeps its answer.
  evidence.invalidated = true;
  assert.equal((await host.inspect(operation))?.status, "unknown");
  evidence.invalidated = false;
  // Observation runs three minutes from the marker: a receipt Claude
  // observed at that deadline still counts, one observed after it never does.
  native.receipt = async () => ({ status: "completed", reason: "completed", detail: "receipt at the deadline", observedAt: 1 + 180_000 });
  assert.equal((await host.inspect(operation))?.status, "completed", "a receipt at the observation deadline counts");
  native.receipt = async () => ({ status: "completed", reason: "completed", detail: "late receipt", observedAt: 1 + 180_000 + 1 });
  assert.equal(await host.inspect(operation), null, "late completion cannot extend the observation deadline");
});

test('facts of another Claude session say nothing of this conversation but that its launch is stale', async (t) => {
  const scope = cleanupScope(t);
  const native = observer(null);
  const read = native.read;
  const cache = { ttlMinutes: 60, source: 'default' as const, deadline: START + 300_000 };
  let session: string | null = 'native-a';
  native.read = async (id) => {
    const current = await read(id);
    return current.kind === 'live' ? { ...current, facts: { ...current.facts, session, working: true, hasInput: true, cache } } : current;
  };
  const asked: string[] = [];
  native.startedHere = (_id, launch) => { asked.push(launch); return false; };
  const host = fixture(scope, [], undefined, false, [], { observer: native });
  const own = (await observation(host.gateway, "a"));
  assert.deepEqual([own.idle, own.busyReason, own.activityKey, own.observedEndedAt, own.cache, own.resumeRequired],
    [false, 'input', 'launch:generation:1', 1000, cache, true]);
  for (session of ['another-session', null]) {
    const other = (await observation(host.gateway, "a"));
    assert.deepEqual([other.idle, other.busyReason, other.activityKey, other.observedEndedAt, other.cache, other.resumeRequired],
      [true, 'reply', null, null, null, true], String(session));
    assert.equal(other.sessionId, 'native-a', 'the session is the one the host names');
  }
  // A conversation the host names no session for matches no reading, not even
  // one of an observer that has seen no session either.
  const named = host.ref.refresh;
  host.ref.refresh = async () => {
    const current = await named();
    return current && { agent: { ...current.agent, persistence: null } };
  };
  for (session of ['native-a', null]) {
    const unnamed = (await observation(host.gateway, "a"));
    assert.deepEqual([unnamed.idle, unnamed.busyReason, unnamed.activityKey, unnamed.observedEndedAt, unnamed.cache,
      unnamed.resumeRequired, unnamed.sessionId], [true, 'reply', null, null, null, true, null], `no host session, ${session}`);
  }
  assert.deepEqual(asked, Array(5).fill('launch'), 'the launch asked about is the one running');
  host.stop();
});

// A host directory of many agents, paged like Paseo's agent list, with an
// observer that records which agents' native ledgers were read. A `slow`
// agent's ledger read waits until the test calls `releaseSlow()`; reading a
// `broken` agent's observer throws.
// `holdRead` and `holdPage` may delay or fail one ledger read or listing page.
function directory(scope: CleanupScope, pageSize = 2, { slow = [] as string[], broken = [] as string[],
  holdRead = (_id: string): Promise<void> | void => {},
  holdPage = (_start: number): Promise<void> | void => {} } = {}) {
  const base: Omit<GatewayAgent, "id"> = {
    provider: "claude", cwd: "/work", title: null, labels: {}, status: "idle",
    activeTurn: null, pendingPermissions: [], lastUserMessageAt: new Date(1000).toISOString(),
    lastUsage: { contextWindowUsedTokens: 210_000 },
  };
  const listed: GatewayAgent[] = [
    { ...base, id: "a" },
    { ...base, id: "b" },
    { ...base, id: "c" },
    { ...base, id: "archived", archivedAt: new Date(2000).toISOString() },
    { ...base, id: "internal", internal: true },
    { ...base, id: "child", labels: { "paseo.parent-agent-id": "a" } },
    { ...base, id: "unavailable", providerUnavailable: true },
    { ...base, id: "closed", status: "closed" },
    { ...base, id: "codex", provider: "codex" },
  ];
  const agents = listed.map(agent => ({ ...agent, persistence: { sessionId: `native-${agent.id}` } }));
  const reads: string[] = [];
  // Held only when the test makes a read slow.
  const slowReads = slow.length > 0 ? held<void>(scope) : undefined;
  // Host conversation reads (`host <id>`) and the listed observations a
  // scheduler was given (`observed <id>`, see directoryScheduler), in order.
  const calls: string[] = [];
  // The conversations whose message queue was read.
  const queues: string[] = [];
  let listCalls = 0;
  const native = observer(null);
  const read = native.read;
  // A defect, not an unreadable file: the observation itself fails. One error
  // object per broken agent's observer, so a test can compare it by identity.
  const brokenFailures = new Map(broken.map((id): [string, Error] => [id, new Error(`observer failed for ${id}`)]));
  native.startedHere = (id: string) => {
    const failure = brokenFailures.get(id);
    if (failure) throw failure;
    return true;
  };
  native.read = async (id: string) => {
    reads.push(id);
    if (slowReads && slow.includes(id)) await slowReads.promise;
    await holdRead(id);
    const current = await read(id);
    return current.kind === 'live' ? { ...current, facts: { ...current.facts, session: `native-${id}` } } : current;
  };
  // It lists and reads conversations only, so its clock and timers never
  // need to move.
  const host = createGateway({ observer: native, now: () => START, timers: fakeTimers(), answered: () => {} });
  scope.defer(() => host.stop());
  host.attach(paseoHost({
    config: { get: async () => ({ config: { providers: {} } }) },
    agents: {
      list: async (options: { page?: { limit?: number; cursor?: string } }) => {
        listCalls++;
        const start = Number(options.page?.cursor ?? 0);
        await holdPage(start);
        const end = start + Math.min(pageSize, options.page?.limit ?? pageSize);
        return {
          entries: agents.slice(start, end).map(agent => ({ agent })),
          pageInfo: { hasMore: end < agents.length, nextCursor: end < agents.length ? String(end) : null },
        };
      },
      ref: (id: string) => {
        calls.push(`host ${id}`);
        return { refresh: async () => {
          const agent = agents.find(entry => entry.id === id);
          return agent ? { agent } : null;
        }, queue: { list: async () => { queues.push(id); return { items: [] }; } } };
      },
    },
  }));
  return { host, reads, calls, queues, get listCalls() { return listCalls; }, releaseSlow: () => present(slowReads, "a slow read").resolve(),
    brokenFailure(id: string): Error {
      const failure = brokenFailures.get(id);
      assert.ok(failure, `no observer failure for ${id}`);
      return failure;
    } };
}
const INELIGIBLE = ["archived", "internal", "child", "unavailable", "closed", "codex"];

test("the full list still observes every agent, but reads native ledgers only for eligible Claude agents", async (t) => {
  const scope = cleanupScope(t);
  const { host, reads, queues } = directory(scope);
  // Each observation is handled from the moment it is handed over, as the
  // gateway's contract asks of its caller.
  const listed: Promise<{ agent: Observation } | { error: unknown }>[] = [];
  await host.gateway.list((_agentId, observation) => {
    listed.push(observation().result.then(agent => ({ agent }), (error: unknown) => ({ error })));
  }).result;
  const outcomes = await waitAll(listed);
  assert.deepEqual(outcomes.flatMap(outcome => "error" in outcome ? [outcome.error] : []), [], "no observation fails");
  const observations = outcomes.flatMap(outcome => "agent" in outcome ? [outcome.agent] : []);
  assert.deepEqual(observations.map(agent => agent.agentId),
    ["a", "b", "c", ...INELIGIBLE], "every listed agent is still reported");
  assert.deepEqual(observations.filter(agent => agent.eligible).map(agent => agent.agentId), ["a", "b", "c"]);
  for (const agent of observations.filter(agent => agent.eligible)) {
    assert.ok(agent.activityKey, `${agent.agentId} keeps its native activity identity`);
    assert.equal(agent.observedEndedAt, 1000);
    assert.equal(agent.idle, true);
  }
  assert.deepEqual([...reads].sort(), ["a", "b", "c"]);
  assert.deepEqual(queues, [], "no conversation is asked for its queue");
  for (const agent of observations.filter(agent => !agent.eligible)) {
    assert.equal(agent.activityKey ?? null, null, `${agent.agentId} has no native activity to schedule`);
    assert.equal(agent.observedEndedAt ?? null, null);
  }
  host.stop();
});

test("each listed agent's observation settles on its own, so a slow or failing one hides no other", async (t) => {
  const scope = cleanupScope(t);
  const dir = directory(scope, 2, { slow: ["b"], broken: ["c"] }), { host } = dir;
  // Each outcome is captured as its observation is handed over, so c's
  // failure, which can arrive while later pages are listed, is never unhandled.
  const listed: Promise<{ agent: string } | { error: [string, unknown] }>[] = [];
  await host.gateway.list((agentId, observation) => {
    listed.push(observation().result.then(agent => ({ agent: agent.agentId }),
      (error: unknown): { error: [string, unknown] } => ({ error: [agentId, error] })));
  }).result;
  assert.equal(dir.listCalls, Math.ceil((3 + INELIGIBLE.length) / 2), "every page is listed without waiting for b");
  assert.equal(listed.length, 3 + INELIGIBLE.length, "b is still listed");
  // Everything but b settles while b's read is still held.
  const results = await waitAll(listed.filter((_, index) => index !== 1));
  assert.deepEqual(results.flatMap(result => "agent" in result ? [result.agent] : []), ["a", ...INELIGIBLE],
    "every other observation is returned");
  assert.deepEqual(results.flatMap(result => "error" in result ? [result.error] : []),
    [["c", dir.brokenFailure("c")]], "c's failure is returned with them, handed over under c");
  // b's own observation still settles once its read ends.
  dir.releaseSlow();
  assert.deepEqual(await listed[1], { agent: "b" });
  host.stop();
});

// A scheduler over the real gateway, with state kept in memory. `listing()` is
// the scheduler's latest agent listing, so a test can wait for paging to end.
// Its timers run only when a test moves them on.
// Each listed observation is recorded in `dir.calls` as it is fulfilled, before the scheduler sees it.
// `drained()` resolves once nothing is left to run but what the test holds.
function directoryScheduler(scope: CleanupScope, dir: ReturnType<typeof directory>) {
  const { host } = dir;
  const drained = drainer();
  let state: import("../state/model").State = { version: 1, disabled: [], jobs: [], operations: [] };
  let listing: Promise<void> | undefined;
  const timers = fakeTimers();
  const reporter = testReporter(scope);
  const scheduler = schedulerWithCaller({
    store: { read: async () => structuredClone(state), write: async next => { state = structuredClone(next); } },
    // The scheduler handles each observation as it is handed over; recording a
    // fulfilled one is a step of that same chain.
    gateway: { ...host.gateway, compact: () => assert.fail("listing compacts nothing"), list: observe => {
      const work = host.gateway.list((agentId, observation) => {
        observe(agentId, () => mapped(observation(), agent => { dir.calls.push(`observed ${agent.agentId}`); return agent; }));
      });
      listing = work.result;
      return work;
    } },
    settings: async () => ({ ...DEFAULT_SETTINGS }),
    now: () => 1_000_000,
    timers,
    reporter,
  });
  scope.defer(() => scheduler.stop());
  return { scheduler, timers, drained, reporter, listing: () => listing,
    reserved: () => state.jobs.filter(job => job.status === "scheduled").map(job => job.agentId).sort() };
}

test("a scan whose later listing page fails stays single-flight until reads started on earlier pages end", async (t) => {
  const scope = cleanupScope(t);
  const pageFailure = new Error("page failed");
  const readA = held<void>(scope);
  let pageFailed = false;
  const dir = directory(scope, 1, {
    holdRead: id => id === "a" ? readA.promise : undefined,
    holdPage: start => { if (start === 1) { pageFailed = true; throw pageFailure; } },
  });
  const { scheduler, drained, reporter } = directoryScheduler(scope, dir);
  await scheduler.ready;
  // The failed scan still waits for a's read, started on the first page.
  const scan = scheduler.observe({ kind: "full" });
  await drained();
  // The race this test decides: the page has already failed while a's read,
  // started on the first page, is still held.
  assert.equal(pageFailed, true, "the second listing page failed while a's read is held");
  const from = dir.calls.length;
  const next = scheduler.observe({ kind: "agent", agentId: "b" });
  await drained();
  assert.deepEqual(dir.calls.slice(from), [], "b is not read while a's read from the failed scan still runs");
  readA.resolve();
  await scan;
  reporter.assertReports([{ subject: "observation", error: pageFailure }], "the scan reports its listing page's failure");
  await next;
  // The gateway asks the host for b as the scheduler starts b's read, so a
  // start in the moment after the release is recorded before a's observation.
  const order = ["observed a", "host b"];
  assert.deepEqual(dir.calls.filter((call, index, all) => order.includes(call) && all.indexOf(call) === index), order);
  assert.deepEqual(dir.reads, ["a", "b"]);
});

test("a listed conversation's read is bounded from when it starts, not from when paging ends", async (t) => {
  const scope = cleanupScope(t);
  // The second listing page, held until paging has taken four seconds; a's
  // read, which never ends, and a signal for when it starts.
  const page = held<void>(scope), seen = changes();
  let readingA = false;
  const dir = directory(scope, 1, {
    holdRead: id => { if (id === "a") { readingA = true; seen.changed(); return new Promise<never>(() => {}); } },
    holdPage: start => start === 1 ? page.promise : undefined,
  });
  const { scheduler, timers, listing, reserved, drained, reporter } = directoryScheduler(scope, dir);
  await scheduler.ready;
  // How the scan ended and when, on the timers' own clock.
  let settled: { error: unknown } | "resolved" | "pending" = "pending", settledAt: number | null = null;
  // Read through a call: an assertion must not narrow it for later checks.
  const outcome = () => settled;
  const scan = scheduler.observe({ kind: "full" });
  const ended = scan.then(() => { settled = "resolved"; }, (error: unknown) => { settled = { error }; })
    .then(() => { settledAt = timers.now(); });
  await seen.until(() => readingA);
  const readAt = timers.now();
  assert.deepEqual(dir.reads, ["a"], "a's read starts with the first page");
  // Paging takes four of the five seconds; a's read never ends.
  await timers.tick(4_000);
  page.resolve();
  await listing();
  // The scan's wait on the listing ends with the callbacks the listing queued.
  await drained();
  // Each side of the read's five seconds is its own step.
  await timers.tick(999);
  await drained();
  assert.equal(outcome(), "pending", "a's read has not timed out a millisecond before five seconds from its start");
  await timers.tick(1);
  await drained();
  assert.equal(outcome(), "resolved");
  reporter.assertReports([{ subject: "conversation a", error: anInstanceOf(LocalTimeout, { step: "observer" }) }],
    "a's read timed out five seconds after it started, and the scan with it");
  await ended;
  assert.equal(settledAt, readAt + 5_000, "the scan saw the read time out five seconds after it started");
  assert.deepEqual(reserved(), ["b", "c"], "every other listed reply is still reserved");
});

test("a page that answers after the scan stopped waiting, or after a stop, is read no further", async (t) => {
  for (const ends of ["time", "stop"]) {
    const scope = cleanupScope(t), page = held<void>(scope);
    const dir = directory(scope, 1, { holdPage: start => start === 1 ? page.promise : undefined });
    const { scheduler, timers, drained, reporter } = directoryScheduler(scope, dir);
    await scheduler.ready;
    const scan = scheduler.observe({ kind: "full" }).then(() => null, (error: unknown) => error);
    await drained();
    assert.deepEqual([dir.reads, dir.listCalls], [["a"], 2], "the second page is held");
    if (ends === "time") await timers.tick(5_000);
    else scheduler.stop();
    page.resolve();
    await drained();
    await scan;
    assert.deepEqual([dir.reads, dir.listCalls], [["a"], 2], ends);
    reporter.assertReports(ends === "time" ? [{ subject: "observation", error: anInstanceOf(HostTimeout, { step: "list" }) }] : []);
  }
});

test("refreshing an ineligible agent does not read its ledger; an eligible one still does", async (t) => {
  const scope = cleanupScope(t);
  const { host, reads } = directory(scope);
  for (const id of INELIGIBLE) {
    const agent = await host.gateway.refresh(id).result;
    assert.equal(agent?.eligible, false, id);
  }
  assert.equal(reads.length, 0);
  assert.ok((await host.gateway.refresh("a").result)?.activityKey);
  assert.deepEqual(reads, ["a"]);
  host.stop();
});

// A /compact whose live timeline view is lost right after the send: the host
// emits `lost`, then `live` items. `history` is what a timeline refetch returns,
// the command's own entry first unless the test says otherwise; `lose` emits
// another lost view while that read is in flight. `reads` counts the refetches.
test("recovery completes from stored boundary evidence when history no longer pins the command", async (t) => {
  const scope = cleanupScope(t);
  const host = fixture(scope, [], undefined, false, [], { observer: observer({ status: "completed", reason: "completed", detail: "receipt" }) });
  const operation: StoredOperation = {
    id: "stored", agentId: "a", revision: "rev", target: { sessionId: "native-a", activityKey: null },
    kind: "manual", state: "observing", createdAt: 1, updatedAt: 1, result: null, inputFingerprint: null,
    evidence: { dispatchStartedAt: 1, turnId: "our-turn", boundary: true, native: { id: "stored", launchId: "launch",
      generation: "gen", sessionId: "native-a", revision: 1 } },
  };
  // After a daemon restart the restored rows carry neither message nor turn IDs.
  host.ref.timeline.refetch = async () => ({ entries: [
    { turnId: null, item: { type: "user_message", text: "/compact" } },
    { turnId: null, item: { type: "user_message", clientMessageId: "steered" } },
  ] });
  assert.equal((await host.inspect(operation))?.status, "completed");
});

test("a live view lost while completion is verified is proved again from history", async (t) => {
  const scope = cleanupScope(t);
  const host = fixture(scope, [], undefined, false, [BOUNDARY_ITEM], { observer: observer({ status: "completed", reason: "completed", detail: "Native PostCompact" }) });
  const send = host.ref.send;
  let sent = false, lost = false;
  host.ref.send = async (text, options) => { await send(text, options); sent = true; };
  const refresh = host.ref.refresh;
  // The view is lost once, during the first session check after the send.
  host.ref.refresh = async () => {
    const current = await refresh();
    if (sent && !lost) { lost = true; host.emit({ agentId: "a", event: { type: "replacement", epoch: "epoch-2" } }); }
    return current;
  };
  let reads = 0;
  host.ref.timeline.refetch = async () => { reads++; return { entries: [command("verify"), { turnId: "compact-1", item: BOUNDARY_ITEM }] }; };
  const result = await host.clock.finish(host.gateway.automatic((await refresh().then(() => observation(host.gateway, "a"))), undefined, {
    id: "verify", sendBy: host.clock.now() + 30_000, dispatch: admit, checkpoint: async () => {}, current: () => true, fault: host.fault, cleanupFault: host.cleanupFault,
  }), 40);
  assert.equal(result.status, "completed");
  assert.ok(reads > 0, "the proof seen before the loss was not trusted on its own");
  assert.equal(host.sendCount(), 1);
});

const BOUNDARY_ITEM = { type: "compaction", status: "completed", trigger: "manual" };
const LOST_VIEW = ["subscription_restored", "replacement", "rewind", "error"] as const;
// The host's message for a lost live view of kind `lost`.
const lostEvent = (lost: typeof LOST_VIEW[number]) => ({ agentId: "a", subscriptionId: "s",
  event: lost === "replacement" ? { type: lost, epoch: "epoch-2" }
    : lost === "rewind" ? { type: lost, epoch: "epoch-1", seq: 4, retireFromSeq: 2 }
    : lost === "error" ? { type: lost, error: "transport closed" } : { type: lost } });
type HistoryEntry = { turnId: string | null; item: TimelineItem };
const BOUNDARY = { type: "compaction", status: "completed", trigger: "manual" };
interface LostViewOptions {
  live?: readonly TimelineItem[]; before?: readonly TimelineItem[];
  history?: (id: string, lose: () => void) => HistoryEntry[];
  receipt?: CompactOutcome & { status: "completed" | "unknown" } | null;
  timeoutMs?: number;
}
async function lostView(scope: CleanupScope, lost: typeof LOST_VIEW[number], { live = [], before = [],
  history = (id: string) => [command(id), { turnId: "compact-1", item: BOUNDARY }],
  receipt = { status: "completed", reason: "completed", detail: "Native PostCompact" },
  timeoutMs = 1_000 }: LostViewOptions = {}) {
  const host = fixture(scope, [], undefined, false, [...before], { observer: observer(receipt), timeoutMs });
  const send = host.ref.send;
  const lose = () => host.emit(lostEvent(lost));
  // The faults handed to the run as the first loss after the send arrived,
  // before any history read.
  let faultsAtLoss: unknown[] = [];
  host.ref.send = async (text, options) => {
    await send(text, options);
    lose();
    faultsAtLoss = [...host.faults];
    for (const item of live) host.emit({ agentId: "a", event: { type: "timeline", provider: "claude", turnId: "compact-1", item } });
  };
  let reads = 0;
  host.ref.timeline.refetch = async () => { reads++; return { entries: history(id, lose) }; };
  const id = `lost-${lost}`;
  const saved: OperationEvidence[] = [];
  // Its outcome, within the live budget.
  const result = await host.clock.finish(host.gateway.automatic((await observation(host.gateway, "a")), undefined, {
    id, sendBy: host.clock.now() + 30_000, dispatch: admit, checkpoint: async evidence => { saved.push(evidence); }, current: () => true, fault: host.fault, cleanupFault: host.cleanupFault,
  }), timeoutMs);
  assert.equal(host.sendCount(), 1, "/compact is never sent twice");
  return { result, evidence: saved.at(-1), reads, refetches: host.starts("refetch"), faults: host.faults, faultsAtLoss };
}
const command = (id: string) => ({ turnId: "compact-1", item: { type: "user_message", clientMessageId: id } });

test("a lost live view is not a conversation change: completion is read from the receipt and pinned history", async (t) => {
  const scope = cleanupScope(t);
  for (const lost of LOST_VIEW) {
    const { result, evidence } = await lostView(scope, lost, { live: [BOUNDARY] });
    assert.equal(result.status, "completed", lost);
    assert.equal(evidence?.invalidated, false, lost);
  }
});

test("after a lost live view, a boundary only history shows is enough", async (t) => {
  const scope = cleanupScope(t);
  for (const lost of LOST_VIEW) {
    const { result, evidence } = await lostView(scope, lost);
    assert.equal(result.status, "completed", lost);
    assert.equal(evidence?.invalidated, false, lost);
    assert.equal(evidence?.turnId, "compact-1", lost);
  }
});

test("after a lost live view, another user message after the command in history is not evidence", async (t) => {
  const scope = cleanupScope(t);
  const other = { turnId: "next-turn", item: { type: "user_message", clientMessageId: "someone-else" } };
  const boundary = { turnId: "compact-1", item: BOUNDARY };
  for (const lost of LOST_VIEW) {
    for (const history of [(id: string) => [command(id), other, boundary], (id: string) => [command(id), boundary, other]]) {
      const { result, evidence } = await lostView(scope, lost, { live: [BOUNDARY], history });
      assert.equal(result.status, "completed", lost);
      assert.equal(evidence?.invalidated, false, lost);
    }
  }
});

test("after a lost live view, completion still needs the native receipt and the command's own boundary in history", async (t) => {
  const scope = cleanupScope(t);
  const foreign = (id: string) => [command(id), { turnId: "other-turn", item: BOUNDARY }];
  // A page without the command is not proof that it was never delivered.
  const missing = () => [{ turnId: "compact-1", item: BOUNDARY }];
  for (const lost of LOST_VIEW) {
    for (const [name, options] of [
      ["no native completion", { receipt: null }],
      ["boundary in another turn", { history: foreign }],
      ["command missing from the page", { history: missing }],
    ] as const) {
      const { result, evidence, reads } = await lostView(scope, lost, { live: [BOUNDARY], timeoutMs: 60, ...options });
      assert.equal(result.status, "unknown", `${lost}: ${name}`);
      assert.equal(reads, 1, `${lost}: ${name} reads history within the one-second interval`);
      assert.equal(evidence?.invalidated, false, `${lost}: ${name} leaves the evidence for reconciliation`);
      assert.equal(evidence?.boundary, "receipt" in options, `${lost}: ${name} records only its own boundary`);
    }
  }
});

test("a history page read across another lost live view proves nothing, not even a change", async (t) => {
  const scope = cleanupScope(t);
  const other = { turnId: "next-turn", item: { type: "user_message", clientMessageId: "someone-else" } };
  const boundary = { turnId: "compact-1", item: BOUNDARY };
  for (const lost of LOST_VIEW) {
    // The first page is read while the view is lost again, so it may belong to
    // the replaced epoch; the page read a second later shows the real history.
    let first = true;
    const history = (id: string, lose: () => void) => {
      if (!first) return [command(id), boundary];
      first = false;
      lose();
      return [command(id), other, boundary];
    };
    const { result, evidence, refetches } = await lostView(scope, lost, { history, timeoutMs: 5_000 });
    assert.equal(refetches.length, 2, lost);
    assert.equal(refetches[1] - refetches[0], 1_000, `${lost}: the next page is read once a second has passed`);
    assert.equal(result.status, "completed", lost);
    assert.equal(evidence?.invalidated, false, lost);
  }
});

test("a failed live view reaches the run with Paseo's message, and completion is still read from history", async (t) => {
  const scope = cleanupScope(t);
  const { result, faults, faultsAtLoss } = await lostView(scope, "error");
  assert.equal(result.status, "completed");
  const viewFailed = anInstanceOf(TimelineViewFailed, { agentId: "a", operationId: "lost-error", hostMessage: "transport closed" });
  assertSame(faultsAtLoss, [viewFailed], "handed over as the failure arrives, before history is read");
  assertSame(faults, [viewFailed]);
});

// Where an attempt waits between its ready live view and the send.
const BEFORE_SEND = ["the last conversation read", "the policy check", "the marker's save"] as const;

test("a live view lost between its readiness and the send is not forgotten: completion is read from history", async (t) => {
  const scope = cleanupScope(t);
  for (const lost of LOST_VIEW) {
    for (const where of BEFORE_SEND) {
      const what = `${lost} during ${where}`, id = `early-${lost}`;
      const host = fixture(scope, [], undefined, false, [], { timeoutMs: 1_000 });
      const lose = (at: typeof BEFORE_SEND[number]) => { if (at === where) host.emit(lostEvent(lost)); };
      const expected = await observation(host.gateway, "a");
      const refresh = host.ref.refresh;
      let refreshes = 0;
      host.ref.refresh = async () => {
        // The attempt reads the conversation before it prepares, then again before it sends.
        if (++refreshes === 2) lose("the last conversation read");
        return refresh();
      };
      // The lost view delivers nothing of the send.
      host.ref.send = async () => {};
      host.ref.timeline.refetch = async () => ({ entries: [command(id), { turnId: "compact-1", item: BOUNDARY }] });
      const result = await host.clock.finish(host.gateway.automatic(expected,
        { expiresAt: Infinity, allowed: async () => { lose("the policy check"); return true; } }, {
          id, sendBy: host.clock.now() + 30_000, dispatch: async () => { lose("the marker's save"); return Infinity; },
          checkpoint: async () => {}, current: () => true, fault: host.fault, cleanupFault: host.cleanupFault,
        }), 1_000);
      assert.equal(result.status, "completed", what);
      assert.equal(host.starts("send").length, 1, `${what}: sent once`);
      assertSame(host.faults, lost === "error"
        ? [anInstanceOf(TimelineViewFailed, { agentId: "a", operationId: id, hostMessage: "transport closed" })] : [], what);
    }
  }
});

test("a live view that fails before it is ready is one failure: its readiness carries it, or the attempt goes on from history", async (t) => {
  const scope = cleanupScope(t);
  const refused = new Error("transport closed");
  for (const becomesReady of [false, true]) {
    const host = fixture(scope, [], undefined, false, [], { timeoutMs: 1_000 });
    const subscribe = host.ref.timeline.subscribe, ready = held<void>(scope);
    host.ref.timeline.subscribe = listener => Object.assign(() => {}, { ready: ready.promise, release: subscribe(listener).release });
    host.ref.send = async () => {};
    host.ref.timeline.refetch = async () => ({ entries: [command("unready"), { turnId: "compact-1", item: BOUNDARY }] });
    const attempt = host.gateway.compact("a", undefined, {
      id: "unready", sendBy: host.clock.now() + 30_000, dispatch: admit, checkpoint: async () => {}, current: () => true,
      fault: host.fault, cleanupFault: host.cleanupFault,
    });
    await host.startOf("subscribe");
    // Paseo's client settles the readiness and tells the failure in one step.
    if (becomesReady) ready.resolve();
    else ready.reject(refused);
    host.emit(lostEvent("error"));
    if (becomesReady) {
      assert.equal((await host.clock.finish(attempt, 1_000)).status, "completed");
      assertSame(host.faults, [anInstanceOf(TimelineViewFailed, { operationId: "unready", hostMessage: "transport closed" })]);
    } else {
      await assert.rejects(attempt, sameAs(refused));
      assertSame(host.faults, [], "the rejection is the worker's to classify, and is not reported a second time");
    }
    assert.equal(host.starts("send").length, becomesReady ? 1 : 0);
  }
});

test("a command and boundary the live view shows before the send are not this attempt's evidence", async (t) => {
  const scope = cleanupScope(t);
  const host = fixture(scope, [], undefined, false, [], { timeoutMs: 40 });
  host.ref.send = async () => {};
  const result = await host.clock.finish(host.gateway.compact("a", undefined, {
    id: "early-items", sendBy: host.clock.now() + 30_000,
    dispatch: async () => {
      for (const { turnId, item } of [command("early-items"), { turnId: "compact-1", item: BOUNDARY }])
        host.emit({ agentId: "a", event: { type: "timeline", provider: "claude", turnId, item } });
      return Infinity;
    },
    checkpoint: async () => {}, current: () => true, fault: host.fault, cleanupFault: host.cleanupFault,
  }), 40);
  assert.equal(result.status, "unknown");
  assert.equal(host.starts("send").length, 1);
});

test("live observation takes a native record, completed or failed, only when it was recorded by the observation deadline", async (t) => {
  const scope = cleanupScope(t);
  const completed: CompactOutcome = { status: "completed", reason: "completed", detail: "Native PostCompact" };
  const failed: CompactOutcome = { status: "failed", reason: "compaction_failed", detail: "Native failure" };
  for (const outcome of [completed, failed]) {
    for (const source of ["receipt", "ledger"] as const) {
      for (const [when, late] of [["at the deadline", 0], ["a millisecond after it", 1]] as const) {
        const clock = testClock(START), native = observer(outcome);
        const deadline = clock.now() + OBSERVATION_MS;
        native.receipt = async () => null;
        // A receipt carries its own time, here while the wall clock still reads
        // before the deadline, and the ledger holds the same outcome. A ledger
        // result alone carries none: it is dated by when its read returns.
        const ledgerRead = gate(scope);
        if (source === "receipt") native.receipt = async () => ({ ...outcome, observedAt: deadline + late });
        else native.result = async () => { await ledgerRead.pass(); return outcome; };
        const host = fixture(scope, [], undefined, false, [BOUNDARY_ITEM], { clock, observer: native });
        const attempt = host.gateway.compact("a", undefined, {
          id: "dated", sendBy: clock.now() + 30_000, dispatch: async () => deadline, checkpoint: async () => {},
          current: () => true, fault: host.fault, cleanupFault: host.cleanupFault,
        });
        if (source === "ledger") {
          // The read starts in time, and the clock moves on while it runs.
          await ledgerRead.reached;
          clock.stepWall(deadline + late - clock.now());
          ledgerRead.release();
        }
        const result = await clock.finish(attempt, 40);
        assert.equal(result.status, late ? "unknown" : outcome.status, `${outcome.status} ${source} recorded ${when}`);
        assertSame(host.faults, []);
      }
    }
  }
});

test("recovery completes only in the prepared Claude session, read from the conversation when the history page names none", async (t) => {
  const scope = cleanupScope(t);
  const operation: StoredOperation = storedOperation({ id: "sessionless", state: "observing",
    evidence: { dispatchStartedAt: START, native: { id: "sessionless", launchId: "launch", generation: "generation", sessionId: "native-a", revision: 1 } } });
  for (const [session, expected] of [["native-a", "completed"], ["native-b", "failed"], [null, undefined], ["gone", undefined]] as const) {
    const host = fixture(scope, [], undefined, false, [], { observer: observer({ status: "completed", reason: "completed", detail: "receipt" }) });
    const refresh = host.ref.refresh;
    host.ref.refresh = async () => {
      const current = await refresh();
      return session === "gone" || !current ? null
        : { agent: { ...current.agent, persistence: session === null ? null : { sessionId: session } } };
    };
    // Without the command's boundary there is nothing a session could complete.
    host.ref.timeline.refetch = async () => ({ entries: [command("sessionless")] });
    assert.equal(await host.inspect(operation), null);
    assert.equal(host.starts("refresh").length, 0, "the conversation is not read for an attempt that cannot complete");
    host.ref.timeline.refetch = async () => ({ entries: [command("sessionless"), { turnId: "compact-1", item: BOUNDARY }] });
    const result = await host.inspect(operation);
    assert.equal(result?.status, expected, String(session));
    if (expected === "failed") assert.equal(result?.reason, "session_changed");
  }
});

// The evidence a sent /compact leaves, for both paths that settle it: the live
// attempt that sent it, and a plugin that restarted after sending it. Times are
// milliseconds from the operation's observation deadline.
interface SentEvidence {
  receipt?: { outcome: CompactOutcome; at: number };
  ledger?: CompactOutcome;
  // The compaction boundary beside the command, live and in history.
  boundary?: { turnId: string; item: TimelineItem };
  // History as a host that lost its IDs in a restart answers it.
  withoutIds?: boolean;
  // The conversation's session once the command was sent, and whether history names it.
  session?: string | null; pageSession?: boolean;
  // When the wall clock passes the deadline in the live attempt: as it sends,
  // so that its last inspection reads the evidence, or while it reads or
  // verifies the evidence itself. A restarted plugin then starts after the
  // deadline; without it, both start before.
  crossing?: "send" | "receipt" | "verification";
}
type Settled = { code: string | undefined; reason: string | undefined };
const NATIVE_COMPLETED: CompactOutcome = { status: "completed", reason: "completed", detail: "Native PostCompact" };
const NATIVE_RESTARTED: CompactOutcome = { status: "failed", reason: "query_restarted", detail: "Claude query restarted" };
const UNSETTLED: CompactOutcome = { status: "unknown", reason: "unconfirmed", detail: "Native completion unknown" };
const COMMAND_BOUNDARY = { turnId: "compact-1", item: BOUNDARY };
const SETTLED_COMPLETED: Settled = { code: "completed", reason: "completed" };
const SETTLED_UNKNOWN: Settled = { code: "unknown", reason: "unconfirmed" };
const SETTLED_RESTARTED: Settled = { code: "failed_after_dispatch", reason: "query_restarted" };
const SETTLED_CHANGED: Settled = { code: "failed_after_dispatch", reason: "session_changed" };
const inTime = { outcome: NATIVE_COMPLETED, at: -1 };

async function settle(scope: CleanupScope, path: "live" | "restart", evidence: SentEvidence) {
  const { receipt, ledger = null, boundary = COMMAND_BOUNDARY, withoutIds = false, session = "native-a", pageSession = true, crossing } = evidence;
  const clock = testClock(START), native = observer(null), id = "settled";
  const deadline = START + OBSERVATION_MS;
  const pass = (at: typeof crossing) => { if (at === crossing && clock.now() <= deadline) clock.stepWall(deadline + 1 - clock.now()); };
  native.receipt = async () => { pass("receipt"); return receipt ? { ...receipt.outcome, observedAt: deadline + receipt.at } : null; };
  native.result = async () => ledger;
  const host = fixture(scope, [], undefined, false, [], { clock, observer: native, timeoutMs: 1_000, pollMs: 100 });
  const entries = [command(id), boundary];
  const { refresh } = host.ref;
  let sent = path === "restart";
  const before = await observation(host.gateway, "a");
  host.ref.refresh = async () => {
    const current = await refresh();
    if (!sent || !current) return current;
    pass("verification");
    return session === null ? null : { agent: { ...current.agent, persistence: { sessionId: session } } };
  };
  host.ref.send = async () => {
    sent = true;
    for (const { turnId, item } of entries) host.emit({ agentId: "a", event: { type: "timeline", provider: "claude", turnId, item } });
    pass("send");
  };
  host.ref.timeline.refetch = async () => ({
    entries: withoutIds ? [{ turnId: null, item: { type: "user_message", text: "/compact" } }] : entries,
    ...(pageSession && session !== null ? { agent: { persistence: { sessionId: session } } } : {}),
  });
  const request = { id, revision: present(before.revision, "a's revision"), target: targetOf(before), inputFingerprint: id,
    createdAt: START, updatedAt: START, sendBy: START + 10_000 };
  let state: State = { version: 1, disabled: [], jobs: [], operations: [storedOperation(path === "live"
    ? { ...request, state: "requested" }
    : { ...request, state: "observing", evidence: { dispatchStartedAt: START,
      native: { id, launchId: "launch", generation: "generation", sessionId: "native-a", revision: 1, preparation: "preparation" },
      ...(boundary === COMMAND_BOUNDARY ? { turnId: "compact-1", boundary: true } : { boundary: false }) } })] };
  const queue = createQueue(), reporter = testReporter(scope);
  const worker = createOperationWorker({
    store: { read: async () => structuredClone(state), write: async next => { state = structuredClone(next); } },
    update: change => queue.run(async () => { const next = structuredClone(state); const value = change(next); state = next; return value; }),
    gateway: host.gateway, settings: async () => ({ ...DEFAULT_SETTINGS }), now: clock.now, timers: clock.timers, reporter,
  });
  scope.defer(() => worker.stop());
  worker.admit(state.operations[0].id, host.gateway, Infinity);
  if (path === "restart" && crossing) clock.stepWall(OBSERVATION_MS + 1);
  await clock.finish(worker.reconcile(), 1_000);
  // Past the deadline one pass settles it; before it, the next pass after the deadline does.
  if (crossing) assert.notEqual(state.operations[0].state, "observing", `${path}: settled in the pass that met the deadline`);
  else if (state.operations[0].state === "observing") {
    await clock.to(clock.elapsedAt(deadline));
    await clock.finish(worker.reconcile(), 0);
    assert.equal(state.operations[0].result?.code, "unknown", `${path}: evidence that settles it does so when it is read, before the deadline`);
  }
  assert.equal(host.starts("send").length, path === "live" ? 1 : 0, `${path}: sent once, never again`);
  reporter.assertReports([]);
  const { result } = state.operations[0];
  return { code: result?.code, reason: result?.reason };
}

test("the same evidence settles a sent /compact the same way live and after a restart", async (t) => {
  const scope = cleanupScope(t);
  const table: [string, SentEvidence, Settled, Settled?][] = [
    ["a completion recorded in time and read after the deadline", { receipt: inTime, crossing: "send" }, SETTLED_COMPLETED],
    ["a completion recorded at the deadline and read after it", { receipt: { outcome: NATIVE_COMPLETED, at: 0 }, crossing: "send" }, SETTLED_COMPLETED],
    ["a completion verified after the deadline", { receipt: inTime, crossing: "verification" }, SETTLED_COMPLETED],
    ["a completion recorded after the deadline, with the ledger still showing it", { receipt: { outcome: NATIVE_COMPLETED, at: 1 }, ledger: NATIVE_COMPLETED }, SETTLED_UNKNOWN],
    ["a completion without the command's boundary", { receipt: inTime, boundary: { turnId: "compact-1", item: { type: "assistant_message" } }, crossing: "send" }, SETTLED_UNKNOWN],
    ["a boundary in another turn", { receipt: inTime, boundary: { turnId: "other-turn", item: BOUNDARY }, crossing: "send" }, SETTLED_UNKNOWN],
    ["an automatic compaction's boundary", { receipt: inTime, boundary: { turnId: "compact-1", item: { ...BOUNDARY, trigger: "auto" } }, crossing: "send" }, SETTLED_UNKNOWN],
    ["a changed session", { receipt: inTime, session: "native-b" }, SETTLED_CHANGED],
    ["a changed session without a native record", { session: "native-b", crossing: "send" }, SETTLED_CHANGED],
    ["history that names no session, in the same conversation session", { receipt: inTime, pageSession: false, crossing: "send" }, SETTLED_COMPLETED],
    ["a conversation that is gone", { receipt: inTime, session: null, crossing: "send" }, SETTLED_UNKNOWN],
    ["a refusal recorded at the deadline and read after it", { receipt: { outcome: NATIVE_RESTARTED, at: 0 }, crossing: "send" }, SETTLED_RESTARTED],
    ["a refusal read in time, in a session that changed too", { receipt: { outcome: NATIVE_RESTARTED, at: -1 }, session: "native-b" }, SETTLED_RESTARTED],
    ["a refusal read after the deadline, in a session that changed too", { receipt: { outcome: NATIVE_RESTARTED, at: -1 }, session: "native-b", crossing: "send" }, SETTLED_RESTARTED],
    ["a receipt that settles nothing, with a completion in the ledger", { receipt: { outcome: UNSETTLED, at: -1 }, ledger: NATIVE_COMPLETED }, SETTLED_UNKNOWN],
    ["a refusal recorded after the deadline", { receipt: { outcome: NATIVE_RESTARTED, at: 1 } }, SETTLED_UNKNOWN],
    ["history without IDs, after the boundary was saved", { receipt: inTime, withoutIds: true, crossing: "receipt" }, SETTLED_COMPLETED],
    ["no evidence", { boundary: { turnId: "compact-1", item: { type: "assistant_message" } }, crossing: "send" }, SETTLED_UNKNOWN],
    // Only the attempt that read the ledger in time can date what it showed.
    ["a completion only the ledger shows", { ledger: NATIVE_COMPLETED }, SETTLED_COMPLETED, SETTLED_UNKNOWN],
    ["a completion only the ledger shows, verified after the deadline", { ledger: NATIVE_COMPLETED, crossing: "verification" }, SETTLED_COMPLETED, SETTLED_UNKNOWN],
  ];
  for (const [name, evidence, live, restart = live] of table) {
    assert.deepEqual(await settle(scope, "live", evidence), live, `live: ${name}`);
    assert.deepEqual(await settle(scope, "restart", evidence), restart, `restart: ${name}`);
  }
});

test("a boundary withdrawn after a lost view never completes the request, whatever became of the save that withdraws it", async (t) => {
  const scope = cleanupScope(t);
  for (const withdrawal of ["saved", "queued", "failed"] as const) {
    for (const crossing of [true, false]) {
      const what = `${withdrawal}, ${crossing ? "at" : "before"} the deadline`;
      const clock = testClock(START), native = observer(null), id = "withdrawn";
      const host = fixture(scope, [], undefined, false, [BOUNDARY_ITEM], { clock, observer: native, timeoutMs: 1_000, pollMs: 100 });
      // A host that names no IDs after a reconnect, so only a stored boundary could stand for its history.
      host.ref.timeline.refetch = async () => ({ entries: [{ turnId: null, item: { type: "user_message", text: "/compact" } }],
        agent: { persistence: { sessionId: "native-a" } } });
      let lost = false;
      native.receipt = async () => {
        if (!lost) {
          lost = true;
          assert.equal(state.operations[0].evidence?.boundary, true, `${what}: the boundary was saved before the view was lost`);
          host.emit(lostEvent("subscription_restored"));
          if (crossing) clock.stepWall(OBSERVATION_MS);
        }
        return { ...NATIVE_COMPLETED, observedAt: START + 1 };
      };
      const before = await observation(host.gateway, "a");
      let state: State = { version: 1, disabled: [], jobs: [], operations: [storedOperation({ id, state: "requested", inputFingerprint: id,
        revision: present(before.revision, "a's revision"), target: targetOf(before), createdAt: START, updatedAt: START, sendBy: START + 10_000 })] };
      const queue = createQueue(), reporter = testReporter(scope), saving = gate(scope);
      // Each failed save has its own error, so one told twice or not at all shows.
      const failures: Error[] = [];
      const update = <T>(change: (next: State) => T): Promise<T> => queue.run(async () => {
        const next = structuredClone(state);
        const value = change(next);
        if (state.operations[0].evidence?.boundary && !next.operations[0].evidence?.boundary) {
          if (withdrawal === "queued") await saving.pass();
          if (withdrawal === "failed") {
            const failure = new Error(`Could not save withdrawal ${failures.length + 1}`);
            failures.push(failure);
            throw failure;
          }
        }
        state = next;
        return value;
      });
      const worker = createOperationWorker({
        store: { read: async () => structuredClone(state), write: async next => { state = structuredClone(next); } },
        update, gateway: host.gateway, settings: async () => ({ ...DEFAULT_SETTINGS }), now: clock.now, timers: clock.timers, reporter,
      });
      scope.defer(() => worker.stop());
      worker.admit(state.operations[0].id, host.gateway, Infinity);
      const run = clock.watch(worker.reconcile());
      // Past the live budget and the cleanup's wait, so what follows the
      // attempt reads the state while a queued withdrawal still waits.
      await clock.jump(3_000);
      await clock.drained();
      saving.release();
      await clock.finish(run.outcome, 0);
      if (!crossing) {
        assert.equal(state.operations[0].state, "observing", what);
        await clock.finish(worker.reconcile(), 0);
        assert.equal(state.operations[0].state, "observing", `${what}: nor in a later pass`);
        await clock.to(clock.elapsedAt(START + OBSERVATION_MS));
        await clock.finish(worker.reconcile(), 0);
      }
      assert.equal(state.operations[0].result?.code, "unknown", what);
      assert.equal(host.sendCount(), 1, what);
      assert.equal(failures.length > 0, withdrawal === "failed", what);
      // The cleanup's failed save is told at once, the attempt's own when the request ends.
      reporter.assertReports(failures.toReversed().map(error => ({ subject: `operation ${id}`, error })), what);
    }
  }
});

test("a failed history read after a failed live view joins its fault and does not replace it", async (t) => {
  const scope = cleanupScope(t);
  const unread = new Error("history unavailable");
  const { result, faults, faultsAtLoss } = await lostView(scope, "error", { timeoutMs: 60, history: () => { throw unread; } });
  assert.equal(result.status, "unknown");
  // The view's failure is handed over as it happens, before the attempt ends
  // and hands over the last read fault it kept.
  const viewFailed = anInstanceOf(TimelineViewFailed, { operationId: "lost-error", hostMessage: "transport closed" });
  assertSame(faultsAtLoss, [viewFailed], "handed over as the failure arrives, before history is read");
  assertSame(faults, [viewFailed, unread]);
});

test("a reconnected, replaced or rewound live view is not a fault", async (t) => {
  const scope = cleanupScope(t);
  for (const lost of LOST_VIEW.filter(kind => kind !== "error")) {
    const { result, faults } = await lostView(scope, lost);
    assert.equal(result.status, "completed", lost);
    assertSame(faults, [], lost);
  }
});

test("a refetched session snapshot superseded by another lost view cannot fail the attempt", async (t) => {
  const scope = cleanupScope(t);
  const host = fixture(scope, [], undefined, false, [], { timeoutMs: 2_000 });
  const operationId = "stale-session";
  const lose = () => host.emit({ agentId: "a", event: { type: "replacement", epoch: "next" } });
  const send = host.ref.send;
  host.ref.send = async (text, options) => { await send(text, options); lose(); };
  let reads = 0;
  host.ref.timeline.refetch = async () => {
    const first = ++reads === 1;
    if (first) lose();
    return { entries: first ? [] : [command(operationId), { turnId: "compact-1", item: BOUNDARY }],
      agent: { persistence: { sessionId: first ? "superseded" : "native-a" } } };
  };
  const result = await host.clock.finish(host.gateway.compact("a", undefined, {
    id: operationId, sendBy: host.clock.now() + 30_000, dispatch: admit, checkpoint: async () => {},
    current: () => true, fault: host.fault, cleanupFault: host.cleanupFault,
  }), 2_000);
  assert.equal(result.status, "completed");
  assert.equal(reads, 2);
  assert.equal(host.sendCount(), 1);
});

test("after a lost live view, history is read at most once a second of elapsed time, whatever the wall clock does", async (t) => {
  const scope = cleanupScope(t);
  for (const lost of LOST_VIEW) {
    // The wall clock is the test clock's, stepped by `skew`; the timers keep elapsed time.
    let skew = 0, wall = () => START;
    const host = fixture(scope, [], undefined, false, [], { timeoutMs: 120_000, now: () => wall() + skew });
    wall = host.clock.now;
    const send = host.ref.send;
    host.ref.send = async (text, options) => { await send(text, options); host.emit(lostEvent(lost)); };
    // The page never shows the boundary, so the attempt keeps polling every millisecond.
    host.ref.timeline.refetch = async () => ({ entries: [command("interval")] });
    const attempt = host.gateway.automatic((await observation(host.gateway, "a")), undefined, {
      id: "interval", sendBy: host.clock.now() + 30_000, dispatch: admit, checkpoint: async () => {}, current: () => true, fault: host.fault, cleanupFault: host.cleanupFault,
    });
    // The first poll after the loss reads history.
    const sentAt = await host.startOf("send");
    const firstAt = await host.startOf("refetch");
    assert.equal(firstAt, sentAt, `${lost}: history is read at the first poll after the loss`);
    skew -= 60 * 60_000;
    await host.clock.to(firstAt + 999);
    assert.deepEqual(host.starts("refetch"), [firstAt], `${lost}: no second read before a second has passed`);
    await host.clock.to(firstAt + 1_000);
    assert.deepEqual(host.starts("refetch"), [firstAt, firstAt + 1_000],
      `${lost}: one more read once a second has passed, though the wall clock stepped back an hour`);
    skew += 2 * 60 * 60_000;
    await host.clock.to(firstAt + 1_999);
    assert.equal(host.starts("refetch").length, 2, `${lost}: a wall clock stepping forward reads no sooner`);
    await host.clock.to(firstAt + 2_000);
    assert.deepEqual(host.starts("refetch").slice(2), [firstAt + 2_000], `${lost}: and once a second after that`);
    host.stop();
    assert.equal((await attempt).status, "unknown", lost);
    assert.equal(host.sendCount(), 1, lost);
  }
});

test("no further evidence is read once an attempt's observation is over", async (t) => {
  const scope = cleanupScope(t), receipt = gate(scope), native = observer(null), { result } = native;
  let results = 0;
  native.receipt = async () => { await receipt.pass(); return null; };
  native.result = async (...asked) => { results++; return result(...asked); };
  const host = fixture(scope, [], undefined, false, [], { observer: native, timeoutMs: 100 });
  const send = host.ref.send;
  host.ref.send = async (text, options) => { await send(text, options); host.emit(lostEvent("error")); };
  const attempt = host.clock.watch(host.gateway.automatic(await observation(host.gateway, "a")));
  const sentAt = await host.startOf("send");
  await receipt.reached;
  assert.equal((await host.clock.endsAt(attempt, sentAt + 100, "the attempt, at the end of its live observation")).status, "unknown");
  await host.clock.drained();
  assert.deepEqual([results, host.starts("refetch")], [0, []]);
});

test("history that comes once an attempt's observation is over decides nothing, though its timer has yet to run", async (t) => {
  const scope = cleanupScope(t);
  const host = fixture(scope, [], undefined, false, [], { timeoutMs: 100 });
  const send = host.ref.send;
  host.ref.send = async (text, options) => { await send(text, options); host.emit(lostEvent("error")); };
  // The page would show that the conversation is in another Claude session.
  const page = gate(scope);
  host.ref.timeline.refetch = async () => {
    await page.pass();
    return { entries: [], agent: { persistence: { sessionId: "native-b" } } };
  };
  const attempt = host.gateway.automatic(await observation(host.gateway, "a"));
  await page.reached;
  const moved = host.clock.tick(100);
  page.release();
  await moved;
  assert.equal((await host.clock.finish(attempt, 1)).status, "unknown");
  assert.equal(host.starts("refetch").length, 1);
});

test("a page of history that comes after the attempt stopped waiting for it is the last one asked for", async (t) => {
  const scope = cleanupScope(t), page = gate(scope);
  const host = fixture(scope, [], undefined, false, [], { timeoutMs: 100 });
  const send = host.ref.send;
  host.ref.send = async (text, options) => { await send(text, options); host.emit(lostEvent("error")); };
  host.ref.timeline.refetch = async () => {
    await page.pass();
    return { entries: [command("someone-else")], window: { maxSeq: 9 }, hasOlder: true, startCursor: { epoch: "epoch", seq: 9 } };
  };
  const attempt = host.clock.watch(host.gateway.automatic((await observation(host.gateway, "a")), undefined, {
    id: "short", sendBy: host.clock.now() + 30_000, dispatch: admit, checkpoint: async () => {}, current: () => true, fault: host.fault, cleanupFault: host.cleanupFault,
  }));
  const sentAt = await host.startOf("send");
  await page.reached;
  assert.equal((await host.clock.endsAt(attempt, sentAt + 100, "the attempt, at the end of its live observation")).status, "unknown");
  await host.clock.to(sentAt + 200);
  page.release();
  await host.clock.drained();
  assert.deepEqual(host.starts("refetch"), [sentAt]);
  assert.equal(host.sendCount(), 1);
});

test("another user message seen live, before or after a lost live view, does not end the attempt", async (t) => {
  const scope = cleanupScope(t);
  const message = { type: "user_message", clientMessageId: "someone-else" };
  for (const lost of LOST_VIEW) {
    for (const [name, options] of [["before", { before: [message] }], ["after", { live: [message] }]] as const) {
      const { result, evidence } = await lostView(scope, lost, { ...options });
      assert.equal(result.status, "completed", `${lost}: ${name}`);
      assert.equal(evidence?.invalidated, false, `${lost}: ${name}`);
    }
  }
});

test("an attempt that ends unknown after a lost live view stays open for reconciliation", async (t) => {
  const scope = cleanupScope(t);
  const host = fixture(scope, [], undefined, false, [], { observer: observer(null), timeoutMs: 40 });
  const send = host.ref.send;
  host.ref.send = async (text, options) => {
    await send(text, options);
    host.emit({ agentId: "a", event: { type: "replacement", epoch: "epoch-2" } });
  };
  const agent = (await observation(host.gateway, "a"));
  const time = host.clock.now();
  let state: import("../state/model").State = { version: 1, disabled: [], jobs: [], operations: [{
    id: "lost-view", agentId: "a", revision: present(agent.revision, "a's revision"), target: { sessionId: agent.sessionId, activityKey: agent.activityKey ?? null },
    kind: "manual", state: "requested", createdAt: time, updatedAt: time, result: null, inputFingerprint: "lost-view",
    sendBy: time + 10_000, attempt: 0 }] };
  const queue = createQueue();
  const reporter = testReporter(scope);
  const worker = createOperationWorker({
    store: { read: async () => structuredClone(state), write: async next => { state = structuredClone(next); } },
    update: change => queue.run(async () => { const next = structuredClone(state); const value = change(next); state = next; return value; }),
    gateway: host.gateway, settings: async () => ({ ...DEFAULT_SETTINGS }), now: host.clock.now, timers: host.clock.timers, reporter,
  });
  worker.admit(state.operations[0].id, host.gateway, Infinity);
  await host.clock.finish(worker.reconcile(), 40);
  worker.stop();
  host.stop();
  reporter.assertReports([]);
  assert.equal(host.sendCount(), 1);
  assert.equal(state.operations[0].state, "observing", "left for reconciliation, not finished");
  assert.equal(state.operations[0].result, null);
  assert.equal(state.operations[0].evidence?.invalidated, false);
});

test("live rewind retiring the command in the same session prevents completion without resending", async (t) => {
  const scope = cleanupScope(t);
  // The rewind arrives as the send is delivered, or with the first
  // conversation read after it.
  for (const when of ["during-send", "during-refresh"] as const) {
    // A live budget long enough for the rewind's history to be read again.
    const host = fixture(scope, [], undefined, false, [BOUNDARY_ITEM], {
      observer: observer({ status: "completed", reason: "completed", detail: "Native PostCompact" }),
      timeoutMs: 1_500,
    });
    const send = host.ref.send;
    let sent = false, rewound = false;
    const emitRewind = () => {
      rewound = true;
      host.emit({ agentId: "a", event: { type: "rewind", epoch: "epoch-1", seq: 4, retireFromSeq: 2 }, subscriptionId: "s" });
    };
    host.ref.send = async (text, options) => {
      await send(text, options);
      sent = true;
      if (when === "during-send") emitRewind();
    };
    const refresh = host.ref.refresh;
    host.ref.refresh = async () => {
      const current = await refresh();
      if (when === "during-refresh" && sent && !rewound) emitRewind();
      return current;
    };
    host.ref.timeline.refetch = async () =>
      ({ entries: [], retirements: [{ seq: 4, retireFromSeq: 2 }] });
    const result = await host.clock.finish(host.gateway.automatic(await observation(host.gateway, "a"), undefined, {
      id: `rewind-${when}`, sendBy: host.clock.now() + 30_000, dispatch: admit, checkpoint: async () => {},
      current: () => true, fault: host.fault, cleanupFault: host.cleanupFault,
    }), 1_500);
    assert.equal(result.status, "unknown", when);
    // Retired history is read at the first poll after the rewind, and again
    // once a second has passed, as after any lost view.
    const [first] = host.starts("refetch");
    assert.deepEqual(host.starts("refetch"), [first, first + 1_000], `${when}: refetched retired history once a second`);
    assert.equal(host.sendCount(), 1, `${when}: /compact is never sent twice`);
  }
});

test("established failures take precedence over a rewind: forked session and failed turn ending", async (t) => {
  const scope = cleanupScope(t);
  // Forked session on rewind: refresh sees the new session ID, and the attempt fails.
  {
    const host = fixture(scope, [], undefined, true, [BOUNDARY_ITEM], {
      observer: observer({ status: "completed", reason: "completed", detail: "Native PostCompact" }),
      timeoutMs: 80,
    });
    const refresh = host.ref.refresh;
    let sent = false, rewound = false;
    const send = host.ref.send;
    host.ref.send = async (text, options) => { await send(text, options); sent = true; };
    host.ref.refresh = async () => {
      const current = await refresh();
      if (sent && !rewound) {
        rewound = true;
        host.emit({ agentId: "a", event: { type: "rewind", epoch: "epoch-1", seq: 4, retireFromSeq: 2 }, subscriptionId: "s" });
      }
      return current;
    };
    const result = await host.clock.finish(host.gateway.automatic(await observation(host.gateway, "a"), undefined, {
      id: "rewind-forked", sendBy: host.clock.now() + 30_000, dispatch: admit, checkpoint: async () => {},
      current: () => true, fault: host.fault, cleanupFault: host.cleanupFault,
    }), 80);
    assert.equal(result.status, "failed");
    assert.equal(host.sendCount(), 1);
  }
  // A turn failure and then a rewind, both as the send is delivered: clearing proof().turnId cannot hide it.
  {
    const host = fixture(scope, [], { kind: "canceled" }, false, [], { observer: observer(null), timeoutMs: 80 });
    const send = host.ref.send;
    host.ref.send = async (text, options) => {
      await send(text, options);
      host.emit({ agentId: "a", event: { type: "rewind", epoch: "epoch-1", seq: 4, retireFromSeq: 2 }, subscriptionId: "s" });
    };
    const result = await host.clock.finish(host.gateway.automatic(await observation(host.gateway, "a"), undefined, {
      id: "rewind-after-cancel", sendBy: host.clock.now() + 30_000, dispatch: admit, checkpoint: async () => {},
      current: () => true, fault: host.fault, cleanupFault: host.cleanupFault,
    }), 80);
    assert.equal(result.status, "failed");
    assert.equal(host.sendCount(), 1);
  }
  // A turn failure as the send is delivered, then a rewind while a checkpoint is held past the live
  // deadline, still fails.
  {
    const host = fixture(scope, [], { kind: "canceled" }, false, [], { observer: observer(null), timeoutMs: 40 });
    const hold = gate(scope);
    let sent = false;
    const send = host.ref.send;
    host.ref.send = async (text, options) => { await send(text, options); sent = true; };
    const attempt = host.gateway.automatic(await observation(host.gateway, "a"), undefined, {
      id: "rewind-held-checkpoint-cancel", sendBy: host.clock.now() + 30_000, dispatch: admit,
      checkpoint: async () => { if (sent) await hold.pass(); },
      current: () => true, fault: host.fault, cleanupFault: host.cleanupFault,
    });
    await hold.reached;
    host.emit({ agentId: "a", event: { type: "rewind", epoch: "epoch-1", seq: 4, retireFromSeq: 2 }, subscriptionId: "s" });
    await host.clock.tick(100);
    hold.release();
    const result = await host.clock.finish(attempt, 0);
    assert.equal(result.status, "failed");
    assert.equal(host.sendCount(), 1);
  }
});

test("a failed history-pinned turn survives a second timeline loss", async (t) => {
  const scope = cleanupScope(t);
  const host = fixture(scope, []);
  const operationId = "rewind-after-history";
  const rewind = { agentId: "a", event: { type: "rewind", epoch: "epoch-1", seq: 4, retireFromSeq: 2 }, subscriptionId: "s" };
  let sent = false;
  host.ref.send = async () => { sent = true; host.emit(rewind); };
  host.ref.timeline.refetch = async () => ({ entries: [
    { turnId: "history-turn", item: { type: "user_message", clientMessageId: operationId } },
    { turnId: "history-turn", item: BOUNDARY_ITEM },
  ] });
  const refresh = host.ref.refresh;
  const verifying = gate(scope);
  host.ref.refresh = async () => {
    if (sent) await verifying.pass();
    return refresh();
  };
  const attempt = host.gateway.compact("a", undefined, {
    id: operationId, sendBy: host.clock.now() + 30_000, dispatch: admit, checkpoint: async () => {},
    current: () => true, fault: host.fault, cleanupFault: host.cleanupFault,
  });
  await verifying.reached;
  const agent = { id: "a", provider: "claude", cwd: "/work", title: null,
    parentAgentId: null, workspaceId: null, background: false, metadata: {} };
  const owned = host.ended({ agent, turnId: "history-turn", outcome: { kind: "canceled", reason: "Canceled by host" } });
  host.emit(rewind);
  verifying.release();
  assert.equal((await host.clock.finish(attempt, 40)).status, "failed");
  assert.equal(owned, true, "the gateway recognizes an ending for the refetched turn");
});

test("a refetched changed session establishes failure even without a command boundary", async (t) => {
  const scope = cleanupScope(t);
  for (const status of [null, "unknown", "completed"] as const) {
    const host = fixture(scope, [], undefined, false, [], { observer: observer(status ? { status, reason: status === "completed" ? "completed" : "unconfirmed", detail: "receipt" } : null) });
    const send = host.ref.send;
    host.ref.send = async (text, options) => {
      await send(text, options);
      host.emit({ agentId: "a", event: { type: "rewind", epoch: "epoch-1", seq: 4, retireFromSeq: 2 }, subscriptionId: "s" });
    };
    host.ref.timeline.refetch = async () => ({ entries: [], retirements: [],
      agent: { persistence: { sessionId: "native-b" } } });
    assert.equal((await host.clock.finish(host.gateway.compact("a"), 40)).status, "failed", String(status));
    assert.equal(host.sendCount(), 1);
  }
});

test("a history-only cancellation is attributed even without native completion or a current boundary", async (t) => {
  const scope = cleanupScope(t);
  for (const status of [null, "unknown", "completed"] as const) {
    for (const anotherLoss of [false, true]) {
      const host = fixture(scope, [], undefined, false, [], { observer: observer(status ? { status, reason: status === "completed" ? "completed" : "unconfirmed", detail: "receipt" } : null) });
      const operationId = "history-only";
      const agent = { id: "a", provider: "claude", cwd: "/work", title: null,
        parentAgentId: null, workspaceId: null, background: false, metadata: {} };
      const lose = () => host.emit({ agentId: agent.id, event: { type: "replacement", epoch: "next" } });
      let sends = 0, reads = 0;
      host.ref.send = async () => {
        sends++;
        lose();
        host.ended({ agent, turnId: "compact-1", outcome: { kind: "canceled", reason: "Canceled by host" } });
      };
      host.ref.timeline.refetch = async () => {
        reads++;
        if (anotherLoss) lose();
        return { entries: [command(operationId), { turnId: "compact-1", item: BOUNDARY }] };
      };
      const result = await host.clock.finish(host.gateway.compact(agent.id, undefined, {
        id: operationId, sendBy: host.clock.now() + 30_000, dispatch: admit, checkpoint: async () => {},
        current: () => true, fault: host.fault, cleanupFault: host.cleanupFault,
      }), 40);
      assert.equal(result.status, "failed", `receipt ${status}, another loss ${anotherLoss}`);
      assert.equal(reads, 1);
      assert.equal(sends, 1);
    }
  }
});

test("a missing session in final live verification is unconfirmed", async (t) => {
  const scope = cleanupScope(t);
  const host = fixture(scope, [BOUNDARY_ITEM]);
  const refresh = host.ref.refresh;
  host.ref.refresh = async () => host.sendCount() ? null : refresh();
  assert.equal((await host.clock.finish(host.gateway.compact("a"), 40)).status, "unknown");
  assert.equal(host.sendCount(), 1);
});

test("rewind during a gated checkpoint clears stored boundary proof before reconciliation", async (t) => {
  const scope = cleanupScope(t);
  for (const mode of ["final-checkpoint", "timed-out-first-boundary", "late-revocation", "failed-late-revocation"] as const) {
    const host = fixture(scope, [], undefined, false, [BOUNDARY_ITEM], {
      observer: observer({ status: "completed", reason: "completed", detail: "Native PostCompact" }),
      timeoutMs: 40,
    });
    host.ref.timeline.refetch = async () => ({ entries: [], retirements: [{ seq: 4, retireFromSeq: 2 }] });
    const agent = await observation(host.gateway, "a");
    const time = host.clock.now();
    let state: State = { version: 1, disabled: [], jobs: [], operations: [{
      id: `rewind-ckpt-${mode}`, agentId: "a", revision: present(agent.revision, "a's revision"),
      target: { sessionId: agent.sessionId, activityKey: agent.activityKey ?? null },
      kind: "manual", state: "requested", createdAt: time, updatedAt: time, result: null,
      inputFingerprint: `rewind-ckpt-${mode}`, sendBy: time + 10_000, attempt: 0,
    }] };
    const hold = gate(scope);
    const targetHold = mode === "final-checkpoint" ? 2 : 1;
    const late = mode === "late-revocation" || mode === "failed-late-revocation";
    const failure = new Error("Could not save the revocation");
    let boundaryWrites = 0;
    const queue = createQueue();
    const writesDone = changes();
    let inFlight = 0;
    const update = <T>(change: (next: State) => T): Promise<T> => {
      inFlight++;
      return queue.run(async () => {
        const next = structuredClone(state);
        const value = change(next);
        const writingBoundary = next.operations[0]?.evidence?.boundary === true;
        if (writingBoundary && ++boundaryWrites === targetHold) await hold.pass();
        if (mode === "failed-late-revocation" && state.operations[0].evidence?.boundary && !writingBoundary) throw failure;
        state = next;
        return value;
      }).finally(() => { inFlight--; writesDone.changed(); });
    };
    const reports = changes();
    const reporter = testReporter(scope, reports.changed);
    const worker = createOperationWorker({
      store: { read: async () => structuredClone(state), write: async next => { state = structuredClone(next); } },
      update, gateway: host.gateway, settings: async () => ({ ...DEFAULT_SETTINGS }),
      now: host.clock.now, timers: host.clock.timers, reporter,
    });
    scope.defer(() => worker.stop());
    worker.admit(state.operations[0].id, host.gateway, Infinity);
    const running = worker.reconcile();
    await hold.reached;
    host.emit({ agentId: "a", event: { type: "rewind", epoch: "epoch-1", seq: 4, retireFromSeq: 2 }, subscriptionId: "s" });
    // Advance past the 40 ms live observation budget while keeping the 3-minute observation deadline open.
    await host.clock.tick(60);
    // The run ends within its cleanup's wait on the revocation; when, exactly,
    // is the cleanup bound's own test.
    if (late) {
      await host.clock.finish(running, 1_000);
      assert.equal(inFlight, 2, `${mode}: a revocation remains queued behind the held write`);
    }
    hold.release();
    await host.clock.finish(running, 1_000);
    await writesDone.until(() => inFlight === 0);
    assert.equal(state.operations[0].state, "observing", `${mode}: stays open for reconciliation`);
    if (mode === "failed-late-revocation") {
      assert.equal(state.operations[0].evidence?.boundary, true, "the failed save cannot clear the previous boundary");
      await reports.until(() => reporter.reports.length > 0);
      reporter.assertReports([{ subject: "operation rewind-ckpt-failed-late-revocation", error: failure }]);
      continue;
    }
    assert.equal(state.operations[0].evidence?.boundary, false, `${mode}: stored boundary cleared before reconciliation`);
    assert.equal(state.operations[0].evidence?.turnId, undefined, `${mode}: stored turnId cleared before reconciliation`);
    await host.clock.finish(worker.reconcile(), 0);
    assert.equal(state.operations[0].state, "observing", `${mode}: retired history cannot complete reconciliation`);
    await host.clock.tick(OBSERVATION_MS);
    await host.clock.finish(worker.reconcile(), 0);
    assert.equal(state.operations[0].state, "unknown", `${mode}: ends unknown once the observation deadline has passed`);
    assert.equal(host.sendCount(), 1, `${mode}: /compact is never sent twice`);
    reporter.assertReports([]);
  }
});

test("restart recovery waits for host attach and distinguishes a retired boundary from an established session change", async (t) => {
  const scope = cleanupScope(t);
  for (const mode of ["empty-retirements", "retired", "missing-session", "changed-session",
    "changed-session-no-receipt", "changed-session-unknown-receipt", "unknown-receipt",
    "startup-attaches", "startup-attaches-no-receipt"] as const) {
    const retirements = mode === "empty-retirements" || mode === "startup-attaches" ? [] : [{ seq: 4, retireFromSeq: 2 }];
    const clock = testClock(START);
    const attachesDuringReceipt = mode.startsWith("startup-attaches");
    const changed = mode.startsWith("changed-session") || mode === "startup-attaches-no-receipt";
    const receipt: Receipt | null = mode.endsWith("no-receipt") ? null : {
      ...mode.endsWith("unknown-receipt") ? { status: "unknown", reason: "unconfirmed" } : { status: "completed", reason: "completed" },
      detail: "receipt",
    };
    const native = observer(receipt);
    const receiptRead = gate(scope);
    if (attachesDuringReceipt) {
      const read = native.receipt;
      native.receipt = async (...args) => { await receiptRead.pass(); return read(...args); };
    }
    const gatewayHost = createGateway({
      observer: native, now: clock.now, timers: clock.timers, timeoutMs: 40, answered: () => {},
    });
    scope.defer(() => gatewayHost.stop());
    // The marker's time on the wall clock, and on the timers' own.
    const start = clock.now(), dispatchedAt = clock.timers.now();
    let state: State = { version: 1, disabled: [], jobs: [], operations: [{
      id: `recover-rewind-${mode}`, agentId: "a", revision: "rev",
      target: { sessionId: "native-a", activityKey: null },
      kind: "manual", state: "observing", createdAt: start, updatedAt: start, result: null, inputFingerprint: null,
      evidence: {
        dispatchStartedAt: start, turnId: "compact-1", boundary: true,
        native: { id: `recover-rewind-${mode}`, launchId: "launch", generation: "gen", sessionId: "native-a", revision: 1 },
      },
    }] };
    const queue = createQueue();
    const reporter = testReporter(scope);
    const worker = createOperationWorker({
      store: { read: async () => structuredClone(state), write: async next => { state = structuredClone(next); } },
      update: change => queue.run(async () => { const next = structuredClone(state); const value = change(next); state = next; return value; }),
      gateway: gatewayHost.gateway, settings: async () => ({ ...DEFAULT_SETTINGS }),
      now: clock.now, timers: clock.timers, reporter,
    });
    scope.defer(() => worker.stop());
    // Startup can be reading a receipt when a lifecycle hook attaches the host.
    if (attachesDuringReceipt) await clock.tick(OBSERVATION_MS);
    const startup = worker.reconcile(false);
    if (attachesDuringReceipt) await receiptRead.reached;
    else await startup;
    assert.equal(state.operations[0].state, "observing", "offline startup does not complete from stale boundary");
    // A rewind-capable host advertises the capability even when its retirement list is empty.
    let reads = 0;
    gatewayHost.attach(paseoHost({
      config: { get: async () => ({ config: { providers: {} } }) },
      agents: {
        ref: () => ({
          timeline: {
            refetch: async () => {
              reads++;
              const entries = mode === "startup-attaches" ? [
                { turnId: "compact-1", item: { type: "user_message", clientMessageId: state.operations[0].id } },
                { turnId: "compact-1", item: { type: "compaction", status: "completed", trigger: "manual" } },
              ] : [];
              return { entries, retirements, ...(mode === "missing-session" ? {} : { agent: { persistence: {
                sessionId: changed ? "native-b" : "native-a",
              } } }) };
            },
          },
        }),
      },
    }));
    if (attachesDuringReceipt) {
      receiptRead.release();
      await startup;
      assert.equal(reads, 1, "the in-flight startup inspection uses the newly attached host");
      assert.equal(state.operations[0].result?.code, changed ? "failed_after_dispatch" : "completed");
      reporter.assertReports([]);
      continue;
    }
    await worker.reconcile(true);
    assert.equal(reads, receipt?.status === "completed" ? 2 : 1,
      "attached recovery checks for a session change and verifies an available completion receipt");
    if (changed) {
      assert.equal(state.operations[0].result?.code, "failed_after_dispatch", "refetch established a changed session");
      reporter.assertReports([]);
      continue;
    }
    assert.equal(state.operations[0].state, "observing", `retirements=${JSON.stringify(retirements)}: stale boundary rejected`);
    // The request is observed for three minutes from its marker, and no longer.
    await clock.to(dispatchedAt + 179_999);
    await worker.reconcile(true);
    assert.equal(state.operations[0].state, "observing", `retirements=${JSON.stringify(retirements)}: still observed a millisecond before its deadline`);
    await clock.to(dispatchedAt + 180_000);
    await worker.reconcile(true);
    assert.equal(state.operations[0].state, "unknown", `retirements=${JSON.stringify(retirements)}: ends unknown at its observation deadline`);
    reporter.assertReports([]);
  }
});

test("a host that attaches while recovery reads the receipt is read within the inspection's five seconds, and not at their end", async (t) => {
  const scope = cleanupScope(t);
  for (const side of ["inside", "at the end"] as const) {
    const clock = testClock(START);
    const native = observer({ status: "completed", reason: "completed", detail: "receipt" });
    const receiptRead = gate(scope);
    const receipt = native.receipt;
    native.receipt = async (...args) => { await receiptRead.pass(); return receipt(...args); };
    const gatewayHost = createGateway({ observer: native, now: clock.now, timers: clock.timers, timeoutMs: 40, answered: () => {} });
    scope.defer(() => gatewayHost.stop());
    const start = clock.now(), id = `late-attach-${side === "inside" ? "inside" : "end"}`;
    let state: State = { version: 1, disabled: [], jobs: [], operations: [{
      id, agentId: "a", revision: "rev", target: { sessionId: "native-a", activityKey: null },
      kind: "manual", state: "observing", createdAt: start, updatedAt: start, result: null, inputFingerprint: null,
      evidence: { dispatchStartedAt: start, turnId: "compact-1", boundary: true,
        native: { id, launchId: "launch", generation: "gen", sessionId: "native-a", revision: 1 } },
    }] };
    const queue = createQueue();
    const reporter = testReporter(scope);
    const worker = createOperationWorker({
      store: { read: async () => structuredClone(state), write: async next => { state = structuredClone(next); } },
      update: change => queue.run(async () => { const next = structuredClone(state); const value = change(next); state = next; return value; }),
      gateway: gatewayHost.gateway, settings: async () => ({ ...DEFAULT_SETTINGS }), now: clock.now, timers: clock.timers, reporter,
    });
    scope.defer(() => worker.stop());
    // Past the observation deadline, so a recovery the host cannot prove ends
    // unknown, while one it proves completes.
    await clock.tick(OBSERVATION_MS);
    const startup = clock.watch(worker.reconcile(false));
    await receiptRead.reached;
    const readAt = clock.timers.now();
    let reads = 0;
    gatewayHost.attach(paseoHost({
      config: { get: async () => ({ config: { providers: {} } }) },
      agents: { ref: () => ({ timeline: { refetch: async () => {
        reads++;
        return { entries: [{ turnId: "compact-1", item: { type: "user_message", clientMessageId: id } },
          { turnId: "compact-1", item: BOUNDARY_ITEM }], retirements: [], agent: { persistence: { sessionId: "native-a" } } };
      } } }) },
    }));
    if (side === "inside") {
      // The receipt answers in the window's last millisecond: the attached host
      // is read, and its history proves the command's boundary.
      await clock.to(readAt + 4_999);
      await clock.drained();
      assert.equal(startup.settled, false, "still reading the receipt");
      receiptRead.release();
      await clock.drained();
      assert.equal(startup.settled, true, "recovery ends once the receipt and history are read");
      await startup.outcome;
      assert.equal(reads, 1, "the host that attached in time is read");
      assert.equal(state.operations[0].result?.code, "completed");
    } else {
      // The window ends with the receipt still unread: nothing more is read.
      await clock.endsAt(startup, readAt + 5_000, "the inspection's window");
      assert.equal(reads, 0, "no host read once the window has ended");
      assert.equal(state.operations[0].state, "unknown", "unproven past its deadline");
    }
    reporter.assertReports([]);
  }
});

test("recovery settles established failures independently of evidence read faults", async (t) => {
  for (const mode of ["receipt-fault", "receipt-timeout", "host-timeout", "both-faults"] as const) {
    await t.test(mode, async t => {
      const scope = cleanupScope(t);
      const nativeFailure = { status: "failed", reason: "compaction_failed", detail: "Claude query restarted before compaction ran" } as const;
      const native = observer(mode === "host-timeout" ? nativeFailure : null);
      const host = fixture(scope, [], undefined, false, [], { observer: native });
      const { clock } = host;
      const start = clock.now();
      const id = `recover-${mode}`;
      const receiptFault = new ObserverFileFault("Claude observer file could not be read", "/unused/receipt.json",
        { cause: new Error("EACCES") });
      const hostFault = new Error("timeline refetch failed");
      const stalled = held<never>(scope);
      const stalledRead = changes();
      let reads = 0;
      let waiting = false;
      const waitForFault = () => { waiting = true; stalledRead.changed(); return stalled.promise; };
      if (mode !== "host-timeout") native.receipt = async () => {
        if (mode === "receipt-timeout") return waitForFault();
        throw receiptFault;
      };
      host.ref.timeline.refetch = async () => {
        reads++;
        if (mode === "both-faults") throw hostFault;
        if (mode === "host-timeout") return waitForFault();
        return { entries: [], retirements: [], agent: { persistence: { sessionId: "native-b" } } };
      };
      let state: State = { version: 1, disabled: [], jobs: [], operations: [{
        id, agentId: "a", revision: "rev", target: { sessionId: "native-a", activityKey: null },
        kind: "manual", state: "observing", createdAt: start, updatedAt: start, result: null, inputFingerprint: null,
        evidence: { dispatchStartedAt: start, native: { id, launchId: "launch", generation: "gen",
          sessionId: "native-a", revision: 1 } },
      }] };
      const reports = changes();
      const reporter = testReporter(scope, reports.changed);
      const worker = createOperationWorker({
        store: { read: async () => structuredClone(state), write: async next => { state = structuredClone(next); } },
        update: async change => { const next = structuredClone(state); const value = change(next); state = next; return value; },
        gateway: host.gateway, settings: async () => ({ ...DEFAULT_SETTINGS }), now: clock.now, timers: clock.timers, reporter,
      });
      scope.defer(worker.stop);
      await clock.tick(OBSERVATION_MS);
      const recovery = clock.watch(worker.reconcile());
      if (mode === "receipt-timeout") {
        // The inspection's one window, five seconds from the receipt read,
        // which starts with it, ends the held receipt's read.
        await stalledRead.until(() => waiting);
        const readAt = clock.timers.now();
        assert.equal(reads, 1, "the timeline read starts inside the same window as the held receipt");
        await clock.endsAt(recovery, readAt + 5_000, "the held receipt's read");
      }
      await recovery.outcome;
      assert.equal(host.sendCount(), 0, "reconciliation never sends /compact");
      if (mode === "host-timeout") {
        assert.equal(state.operations[0].result?.reason, "compaction_failed", "native failure needs no host response");
        assert.equal(reads, 1, "the pending host read belongs to the same inspection");
        await clock.tick(INSPECT_TIMEOUT_MS);
        stalled.reject(hostFault);
        await reports.until(() => reporter.errors.includes(hostFault));
        reporter.assertReports([{ subject: `operation ${id}`, error: hostFault }]);
        return;
      }
      if (mode === "receipt-timeout") {
        stalled.reject(receiptFault);
        await reports.until(() => reporter.errors.includes(receiptFault));
        reporter.assertReports([{ subject: `operation ${id}`, error: receiptFault }]);
      } else {
        reporter.assertReports((mode === "both-faults" ? [receiptFault, hostFault] : [receiptFault])
          .map(error => ({ subject: `operation ${id}`, error })));
      }
      assert.equal(reads, 1, "recovery reads the timeline independently of the receipt");
      assert.equal(state.operations[0].result?.code, mode === "both-faults" ? "unknown" : "failed_after_dispatch");
      assert.equal(state.operations[0].result?.reason, mode === "both-faults" ? "unconfirmed" : "session_changed");
    });
  }
});

test("recovery verifies a completed receipt against history fetched after reading that receipt", async (t) => {
  const scope = cleanupScope(t);
  const native = observer(null);
  const host = fixture(scope, [], undefined, false, [], { observer: native });
  const observedAt = host.clock.now();
  const receipt = held<Awaited<ReturnType<Observer["receipt"]>>>(scope);
  native.receipt = () => receipt.promise;
  const operation: StoredOperation = {
    id: "recover-rewound-during-receipt", agentId: "a", revision: "rev",
    target: { sessionId: "native-a", activityKey: null }, kind: "manual", state: "observing",
    createdAt: observedAt, updatedAt: observedAt, result: null, inputFingerprint: null,
    evidence: { dispatchStartedAt: observedAt, native: { id: "recover-rewound-during-receipt",
      launchId: "launch", generation: "gen", sessionId: "native-a", revision: 1 } },
  };
  const changesInHistory = changes();
  const drained = drainer();
  let reads = 0, rewound = false;
  host.ref.timeline.refetch = async () => {
    reads++;
    changesInHistory.changed();
    return rewound ? { agent: { persistence: { sessionId: "native-b" } },
      entries: [], retirements: [{ seq: 4, retireFromSeq: 2 }] } : {
      agent: { persistence: { sessionId: "native-a" } }, retirements: [], entries: [
        { turnId: "command", item: { type: "user_message", clientMessageId: operation.id } },
        { turnId: "command", item: { type: "compaction", status: "completed", trigger: "manual" } },
      ],
    };
  };
  const inspection = host.inspect(operation);
  await changesInHistory.until(() => reads === 1);
  await drained();
  rewound = true;
  receipt.resolve({ status: "completed", reason: "completed", detail: "Native PostCompact", observedAt });
  const outcome = await inspection;
  assert.equal(outcome?.status, "failed", "a boundary retired while waiting for the receipt cannot complete recovery");
  assert.equal(outcome.reason, "session_changed");
  assert.equal(reads, 2);
  assert.equal(host.sendCount(), 0);
});

// A real observer over files in a test folder, reading and writing through the
// clock's recorded files, so each move of that clock waits for its disk work.
async function realObserverFixture(scope: CleanupScope, now: () => number, clock: TestClock) {
  const home = await scope.folder("compact-gateway-restart-");
  const native = createObserver({ home, now, ...diskOf(clock.files), intake: createModFaultIntake({ reporter: testReporter(scope) }) });
  const opened = await native.beginInteractiveOpen(claudeOpenRequest(home)).prepare(true);
  assert.equal(opened.kind, "opened");
  return { native, ...await observerFiles(home, now) };
}

for (const failureOrder of ["before", "after"] as const) {
  test(`the registered turn hook preserves history-pinned cancellation ${failureOrder} a second loss`, async (t) => {
    const scope = cleanupScope(t);
    const home = await paseoHome(scope, "compact-hook-rewind-");
    const plugin = pluginHost(DEFAULT_SETTINGS);
    startEntry(scope, plugin.server, { log: testReporter(scope).log });
    const operationId = randomUUID();
    const agent = {
      id: "a", provider: "claude", cwd: home, title: null, parentAgentId: null, workspaceId: "w",
      background: false, metadata: {}, labels: {}, status: "idle" as const, activeTurn: null, pendingPermissions: [],
      lastUserMessageAt: new Date(START).toISOString(), persistence: { sessionId: "native-a" },
    };
    const rewind: HostMessage = { agentId: "a", event: { type: "rewind" } };
    let emit: (message: HostMessage) => void = () => assert.fail("timeline subscription is missing");
    let pinned = false, verified = false;
    const ended = plugin.hook("agent.turn.after");
    const ref = {
      queue: emptyQueue,
      refresh: async () => {
        // Refetch named the command turn, but the live stream never showed its message.
        if (pinned && !verified) {
          verified = true;
          const failure = { agent, turnId: "history-turn", outcome: { kind: "canceled", reason: "Canceled by host" } } as const;
          if (failureOrder === "after") emit(rewind);
          await ended(failure, context);
          if (failureOrder === "before") emit(rewind);
        }
        return { agent };
      },
      send: async () => {
        const parsed = await observer.readRequest();
        assert.ok(parsed.kind === "prepared", "the request sent is prepared");
        const request = parsed.request;
        await observer.writeReceipt(operationId, {
          ...request, status: "completed", reason: "Native PostCompact", observedAt: request.preparedAt,
        });
        emit(rewind);
      },
      timeline: {
        subscribe: (listener: typeof emit) => {
          emit = listener;
          return { ready: Promise.resolve(), release: async () => {} };
        },
        refetch: async () => {
          pinned = true;
          return { entries: [
            { turnId: "history-turn", item: { type: "user_message", clientMessageId: operationId } },
            { turnId: "history-turn", item: BOUNDARY_ITEM },
          ], agent };
        },
      },
    };
    const context = { paseo: paseoHost({ config: { get: async () => ({ config: { providers: {} } }) },
      agents: { ref: () => ref } }) };
    const open = plugin.hook("agent.open.before");
    await open({ request: claudeOpenRequest(home) }, context);
    const observer = await observerFiles(home);
    const subscribe = plugin.handler(stateChangedSubscription);
    const stop = new AbortController();
    const saved = changes();
    let revision = 0;
    const subscribed = subscribe({}, { ...context, signal: stop.signal,
      push: async () => { revision++; saved.changed(); } });
    scope.defer(async () => { stop.abort(); await subscribed; });
    const request = plugin.handler(compactRpc);
    const lookup = plugin.handler(operationRpc);
    assert.equal((await request({ agentId: "a", revision: agent.lastUserMessageAt, operationId }, context)).code, "accepted");
    let state;
    do {
      const before = revision;
      state = (await lookup({ operationId }, context)).operation?.state;
      if (state === "requested" || state === "dispatching" || state === "observing") {
        await saved.until(() => revision > before);
      } else break;
    } while (state);
    assert.equal(state, "failed");
  });
}

test("a turn that starts while Compact now runs leaves its reservation running, the command's own turn or another", async (t) => {
  const scope = cleanupScope(t);
  const home = await paseoHome(scope, "compact-hook-running-");
  const plugin = pluginHost(DEFAULT_SETTINGS);
  startEntry(scope, plugin.server, { clock: testClock(START), log: testReporter(scope).log });
  const operationId = randomUUID();
  const agent = {
    id: "a", provider: "claude", cwd: home, title: null, parentAgentId: null, workspaceId: "w",
    background: false, metadata: {}, labels: {}, status: "idle" as const, activeTurn: null, pendingPermissions: [],
    lastUserMessageAt: new Date(START).toISOString(), persistence: { sessionId: "native-a" },
  };
  const started = plugin.hook("agent.turn.before");
  const statePath = join(home, "plugin-data", "auto-compact-for-claude", "state.json");
  // The reservation's status and skip cause once the hook's work has run: an
  // operation lookup waits behind every scheduler change queued before it.
  const reservation = async () => {
    await plugin.handler(operationRpc)({ operationId }, context);
    const job = (await readState(statePath)).jobs.find(entry => entry.agentId === "a");
    return [job?.status, job?.skipCause];
  };
  let emit: (message: HostMessage) => void = () => assert.fail("timeline subscription is missing");
  const seen: unknown[][] = [];
  let receiptWritten = false;
  const checked = changes();
  const ref = {
    queue: emptyQueue,
    refresh: async () => ({ agent }),
    send: async () => {
      const parsed = await observer.readRequest();
      assert.ok(parsed.kind === "prepared", "the request sent is prepared");
      // The command's own message opens its turn; then a turn the plugin did not send.
      emit({ agentId: "a", event: { type: "timeline", provider: "claude", turnId: "own-turn",
        item: { type: "user_message", clientMessageId: operationId } } });
      for (const turnId of ["own-turn", "someone-else"]) {
        await started({ agent, turnId }, context);
        seen.push(await reservation());
      }
      await observer.writeReceipt(operationId, {
        ...parsed.request, status: "completed", reason: "Native PostCompact", observedAt: parsed.request.preparedAt,
      });
      receiptWritten = true;
      checked.changed();
    },
    timeline: {
      subscribe: (listener: typeof emit) => {
        emit = listener;
        return { ready: Promise.resolve(), release: async () => {} };
      },
      refetch: async () => ({ entries: [
        { turnId: "own-turn", item: { type: "user_message", clientMessageId: operationId } },
        { turnId: "own-turn", item: BOUNDARY_ITEM },
      ], agent }),
    },
  };
  const context = { paseo: paseoHost({ config: { get: async () => ({ config: { providers: {} } }) },
    agents: { ref: () => ref } }) };
  await plugin.hook("agent.open.before")({ request: claudeOpenRequest(home) }, context);
  const observer = await observerFiles(home);
  assert.equal((await plugin.handler(compactRpc)({ agentId: "a", revision: agent.lastUserMessageAt, operationId }, context)).code,
    "accepted");
  await checked.until(() => receiptWritten);
  assert.deepEqual(seen, [["running", undefined], ["running", undefined]],
    "a reservation whose compaction runs is not cancelled by any turn");
});

// One poll of an attempt that reads a real observer's files on disk, through
// the clock's recorded files. Time moves to `at` at once, as a busy event loop
// finds it, once the disk work in flight has ended (the clock's tick waits for
// it); the step ends once the poll that runs then has read its result, or the
// attempt has ended, and nothing else is left to run.
async function pollAt(host: ReturnType<typeof fixture>, attempt: Watched<unknown>, at: number) {
  const polls = host.ends("result").length;
  if (at > host.clock.timers.now()) await host.clock.tick(at - host.clock.timers.now());
  await host.clock.until(() => host.ends("result").length > polls || attempt.settled);
  await host.clock.drained();
}

test("live observation reports a confirmed query-restart refusal for both Compact now and automatic compaction", async (t) => {
  const scope = cleanupScope(t);
  for (const kind of ["manual", "automatic"] as const) {
    const time = 1_000_000;
    const clock = testClock(START);
    const obs = await realObserverFixture(scope, () => time, clock);
    const host = fixture(scope, [], undefined, false, [], {
      clock, observer: obs.native, now: () => time, timeoutMs: 120_000, pollMs: 1,
    });
    const send = host.ref.send;
    host.ref.send = async (text, options) => {
      await send(text, options);
      // First, the restarted query starts with a new generation before /compact is admitted.
      obs.ledger.generation = "gen-2";
      obs.ledger.revision = 0;
      obs.ledger.compact = null;
      await obs.saveLedger();
    };
    const agent = (await observation(host.gateway, "a"));
    const execution = { id: `op-${kind}`, sendBy: time + 30_000, dispatch: admit, checkpoint: async () => {}, current: () => true, fault: host.fault, cleanupFault: host.cleanupFault };
    const attempt = host.clock.watch(kind === "automatic"
      ? host.gateway.automatic(agent, { expiresAt: time + 30_000, allowed: async () => true }, execution)
      : host.gateway.compact("a", agent, execution));
    // Two polls read the new generation's ledger, the first as the send ends.
    const sentAt = await host.startOf("send");
    await pollAt(host, attempt, sentAt);
    await pollAt(host, attempt, sentAt + 1);
    assert.equal(attempt.settled, false, `${kind}: a generation change alone does not end the attempt`);
    const parsed = await obs.readRequest();
    assert.ok(parsed.kind === "prepared", `${kind}: live observation must not cancel request.json on generation change alone`);
    const req = parsed.request;
    // Then the restarted query refuses the request, while the attempt waits for its next poll.
    const prepared = { launchId: req.launchId, generation: req.generation, sessionId: req.sessionId, revision: req.revision };
    const record = {
      id: req.id, launchId: obs.launchId, generation: "gen-2", sessionId: "native-a", revision: 0,
      status: "failed", reason: "Claude query restarted before compaction ran", observedAt: time + 50,
      refusal: QUERY_RESTARTED_REFUSAL, prepared,
    };
    await obs.writeReceipt(req.id, record);
    obs.ledger.compact = { id: req.id, revision: 0, status: "failed", reason: record.reason,
      refusal: QUERY_RESTARTED_REFUSAL, prepared };
    await obs.saveLedger();
    // The next poll reads the refusal and ends the attempt.
    await pollAt(host, attempt, sentAt + 2);
    assert.equal(attempt.settled, true, `${kind}: the poll that read the refusal ended the attempt`);
    const outcome = await attempt.outcome;
    assert.equal(outcome.status, "failed", kind);
    assert.equal(outcome.reason, "query_restarted", kind);
    assert.equal(host.sendCount(), 1, kind);
    assert.equal((await obs.readRequest()).kind, "settled", `${kind}: consumed refusal is settled on cleanup`);
    host.stop();
  }
});

test("a generation change without a matching refusal leaves the request prepared until the live budget ends", async (t) => {
  const scope = cleanupScope(t);
  // The observer reads the test clock's time, as the gateway does.
  let wall = () => START;
  const clock = testClock(START);
  const obs = await realObserverFixture(scope, () => wall(), clock);
  const host = fixture(scope, [], undefined, false, [], { clock, observer: obs.native, timeoutMs: 120_000, pollMs: 1 });
  wall = host.clock.now;
  const send = host.ref.send;
  host.ref.send = async (text, options) => {
    await send(text, options);
    obs.ledger.generation = "gen-2";
    obs.ledger.revision = 0;
    obs.ledger.compact = null;
    await obs.saveLedger();
  };
  const agent = (await observation(host.gateway, "a"));
  const attempt = host.clock.watch(host.gateway.compact("a", agent, {
    id: "gen-only", sendBy: host.clock.now() + 30_000, dispatch: admit, checkpoint: async () => {}, current: () => true, fault: host.fault, cleanupFault: host.cleanupFault,
  }));
  // A test that stops early, at a failed assertion or at the runner's bound,
  // still ends the attempt by stopping the host, and reports how it ended.
  scope.defer(async () => { host.stop(); await attempt.outcome; });
  const sentAt = await host.startOf("send");
  await pollAt(host, attempt, sentAt);
  await pollAt(host, attempt, sentAt + 1);
  assert.equal(attempt.settled, false, "a bare generation change must not exit live observation early");
  assert.equal((await obs.readRequest()).kind, "prepared");
  // Claude keeps the ledger fresh; the observer reads one older than a minute as stale.
  await pollAt(host, attempt, sentAt + 60_000);
  await obs.saveLedger();
  await pollAt(host, attempt, sentAt + 119_999);
  assert.equal(attempt.settled, false, "still observed a millisecond before the live budget ends");
  assert.equal((await obs.readRequest()).kind, "prepared");
  // The budget's last millisecond is its own step; the request is cancelled as the attempt ends.
  await pollAt(host, attempt, sentAt + 120_000);
  assert.equal(attempt.settled, true, "ended by the live budget");
  assert.equal(attempt.at, sentAt + 120_000, "ended at the live budget");
  assert.equal((await attempt.outcome).status, "unknown");
  assert.equal(host.sendCount(), 1);
  assert.equal((await obs.readRequest()).kind, "cancelled");
});

test("stopping the plugin after dispatch preserves request.json so a query-restart refusal remains recoverable", async (t) => {
  const scope = cleanupScope(t);
  const time = 1_000_000;
  const clock = testClock(START);
  const obs = await realObserverFixture(scope, () => time, clock);
  const host = fixture(scope, [], undefined, false, [], { clock, observer: obs.native, now: () => time, timeoutMs: 120_000, pollMs: 1 });
  // The clock stands still; stopping ends the attempt even if the send is never reached.
  const send = host.ref.send;
  let saved: OperationEvidence | undefined;
  host.ref.send = async (text, options) => {
    await send(text, options);
    host.stop();
  };
  const agent = (await observation(host.gateway, "a"));
  const outcome = await host.gateway.compact("a", agent, {
    id: "stop-after-dispatch", sendBy: time + 30_000,
    // What the worker stores: the marker stamped when it is admitted, and each later checkpoint merged into it.
    dispatch: async evidence => { saved = { ...evidence, dispatchStartedAt: time }; return time + OBSERVATION_MS; },
    checkpoint: async evidence => { saved = { ...saved, ...evidence }; },
    current: () => true, fault: host.fault, cleanupFault: host.cleanupFault,
  });
  assert.equal(outcome.status, "unknown");
  assert.equal(host.sendCount(), 1);
  const parsed = await obs.readRequest();
  assert.ok(parsed.kind === "prepared", "plugin stop after dispatch must not overwrite prepared request with cancelled");
  const req = parsed.request;

  // Restarted query now admits and refuses the prepared request.
  const prepared = { launchId: req.launchId, generation: req.generation, sessionId: req.sessionId, revision: req.revision };
  await obs.writeReceipt(req.id, {
    id: req.id, launchId: obs.launchId, generation: "gen-2", sessionId: "native-a", revision: 0,
    status: "failed", reason: "Claude query restarted before compaction ran", observedAt: time + 500,
    refusal: QUERY_RESTARTED_REFUSAL, prepared,
  });
  const restarted = fixture(scope, [], undefined, false, [], { observer: obs.native, now: () => time });
  const stored: StoredOperation = {
    id: req.id, agentId: "a", revision: present(agent.revision, "a's revision"), target: { sessionId: "native-a", activityKey: agent.activityKey ?? null },
    kind: "manual", state: "observing", createdAt: time, updatedAt: time, result: null, inputFingerprint: null,
    evidence: saved,
  };
  const recovered = await restarted.inspect(stored);
  assert.equal(recovered?.status, "failed");
  assert.equal(recovered.reason, "query_restarted");
  assert.equal(restarted.sendCount(), 0);
  restarted.stop();
});

test("recovery accepts a confirmed query-restart refusal within the deadline and ignores late or ambiguous receipts", async (t) => {
  const scope = cleanupScope(t);
  const clock = testClock(START);
  const obs = await realObserverFixture(scope, () => 1_000_000, clock);
  const host = fixture(scope, [], undefined, false, [], { clock, observer: obs.native, now: () => 1_000_000 });
  const native = { id: "recover-restart", launchId: obs.launchId, generation: "gen-1", sessionId: "native-a", revision: 2 };
  const operation: StoredOperation = {
    id: native.id, agentId: "a", revision: "rev", target: { sessionId: "native-a", activityKey: null },
    kind: "automatic", state: "observing", createdAt: 1_000_000, updatedAt: 1_000_000, result: null, inputFingerprint: null,
    evidence: { dispatchStartedAt: 1_000_000, native },
  };
  const prepared = { launchId: native.launchId, generation: native.generation, sessionId: native.sessionId, revision: native.revision };
  await obs.writeReceipt(native.id, {
    id: native.id, launchId: obs.launchId, generation: "gen-2", sessionId: "native-a", revision: 0,
    // At the observation deadline itself, 180 seconds after the marker.
    status: "failed", reason: "Claude query restarted before compaction ran", observedAt: 1_000_000 + 180_000,
    refusal: QUERY_RESTARTED_REFUSAL, prepared,
  });
  const recovered = await host.inspect(operation);
  assert.equal(recovered?.status, "failed", "a refusal observed at the deadline is accepted");
  assert.equal(recovered.reason, "query_restarted");

  // A receipt a millisecond past the observation deadline is ignored.
  await obs.writeReceipt(native.id, {
    id: native.id, launchId: obs.launchId, generation: "gen-2", sessionId: "native-a", revision: 0,
    status: "failed", reason: "Claude query restarted before compaction ran",
    observedAt: 1_000_000 + 180_000 + 1, refusal: QUERY_RESTARTED_REFUSAL, prepared,
  });
  assert.equal(await host.inspect(operation), null);

  // Foreign-generation completion never completes recovery, even with a matching timeline boundary.
  host.ref.timeline.refetch = async () => ({ entries: [
    { turnId: "our-turn", item: { type: "user_message", clientMessageId: native.id } },
    { turnId: "our-turn", item: { type: "compaction", status: "completed", trigger: "manual" } },
  ] });
  await obs.writeReceipt(native.id, {
    id: native.id, launchId: obs.launchId, generation: "gen-2", sessionId: "native-a", revision: 0,
    status: "completed", reason: null, observedAt: 1_000_500, refusal: QUERY_RESTARTED_REFUSAL, prepared,
  });
  assert.equal(await host.inspect(operation), null);

  // Normal matching completion with matching boundary still succeeds.
  await obs.writeReceipt(native.id, {
    id: native.id, launchId: obs.launchId, generation: "gen-1", sessionId: "native-a", revision: 2,
    status: "completed", reason: null, observedAt: 1_000_500,
  });
  assert.equal((await host.inspect(operation))?.status, "completed");
  host.stop();
});

test("the gateway records which preparation of the native request it sends against", async (t) => {
  const scope = cleanupScope(t);
  const native = observer(null);
  native.prepare = (_agent, _cache, _expires, id = native.operation.id) =>
    native.preparation(async () => ({ ...native.operation, id, preparation: "preparation-1" }));
  const host = fixture(scope, [], undefined, false, [], { observer: native });
  const saved: OperationEvidence[] = [];
  await host.clock.finish(host.gateway.compact("a", (await observation(host.gateway, "a")), {
    id: "operation-1", sendBy: host.clock.now() + 30_000,
    dispatch: admit, checkpoint: async evidence => { saved.push(evidence); }, current: () => true, fault: host.fault, cleanupFault: host.cleanupFault,
  }), 40);
  assert.equal(saved[0]?.native?.preparation, "preparation-1");
  assert(saved.every(evidence => evidence.native?.preparation === "preparation-1"));
});

test("every host call that answers tells the reporter, and one that fails does not", async (t) => {
  const scope = cleanupScope(t);
  const host = fixture(scope, []);
  const before = host.answers();
  await host.gateway.refresh("a").result;
  const answered = host.answers();
  assert.equal(answered, before + 3, "the conversation's read, the config read and the queue read each answered");
  const refresh = host.ref.refresh;
  const closed = new Error("Daemon client closed");
  host.ref.refresh = async () => { throw closed; };
  await assert.rejects(host.gateway.refresh("a").result, error => error === closed);
  assert.equal(host.answers(), answered, "a host call that failed is no answer");
  host.ref.refresh = refresh;
});

// The completed boundary of the attempt's own command turn.
const COMPLETED = [{ type: "compaction", status: "completed", trigger: "manual" }];

test("a send the host rejects is handed to the attempt's owner once, and the outcome stays unconfirmed", async (t) => {
  const scope = cleanupScope(t);
  const host = fixture(scope, []);
  const rejected = new Error("host rejected the send");
  host.ref.send = async () => { throw rejected; };
  assert.equal((await host.clock.finish(host.gateway.compact("a"), 40)).status, "unknown", "a rejection may still mean delivery");
  assertSame(host.faults, [rejected], "the host's rejection is visible, once");
});

test("a send that only outlasts its own wait is no fault of the attempt", async (t) => {
  const scope = cleanupScope(t);
  const host = fixture(scope, [], undefined, false, [], { dispatchTimeoutMs: 10 });
  host.ref.send = () => new Promise<never>(() => {});
  const attempt = host.clock.watch(host.gateway.compact("a"));
  const sentAt = await host.startOf("send");
  // Observation starts once the send's own wait has ended, and polls until the
  // live budget (40 ms from the send) ends, not before it.
  await host.clock.to(sentAt + 9);
  assert.deepEqual(host.starts("receipt"), [], "nothing is observed while the send is still waited on");
  await host.clock.to(sentAt + 10);
  assert.deepEqual(host.starts("receipt"), [sentAt + 10], "observed from the end of the send's wait");
  assert.equal((await host.clock.endsAt(attempt, sentAt + 40, "the live budget")).status, "unknown");
  assert.equal(host.starts("receipt").at(-1), sentAt + 39, "observed up to the end of the live budget");
  assert.deepEqual(host.faults, [], "the send's own deadline is expected");
});

test("by default, a send is waited on for 30 seconds before observation goes on without it", async (t) => {
  const scope = cleanupScope(t);
  // The gateway's own send bound and live budget.
  const host = fixture(scope, [], undefined, false, [], { timeoutMs: undefined, dispatchTimeoutMs: undefined });
  host.ref.send = () => new Promise<never>(() => {});
  const attempt = host.gateway.compact("a");
  const sentAt = await host.startOf("send");
  await host.clock.to(sentAt + 29_999);
  assert.deepEqual(host.starts("receipt"), [], "nothing is observed while the send is still waited on");
  await host.clock.to(sentAt + 30_000);
  assert.deepEqual(host.starts("receipt"), [sentAt + 30_000], "observed from the end of the send's wait");
  host.stop();
  assert.equal((await attempt).status, "unknown");
  assert.deepEqual(host.faults, [], "the send's own deadline is expected");
});

test("an observer result or receipt that cannot be read is kept while observation goes on to its evidence", async (t) => {
  const scope = cleanupScope(t);
  const native = observer({ status: "completed", reason: "completed", detail: "Native PostCompact" });
  const unreadable = new Error("Claude observer file could not be read: receipt");
  native.receipt = async () => { throw unreadable; };
  const host = fixture(scope, COMPLETED, undefined, false, undefined, { observer: native });
  const outcome = await host.gateway.compact("a");
  assert.equal(outcome.status, "completed", "the ledger's answer is still read beside the faulty receipt");
  assertSame(host.faults, [unreadable], "the attempt's last fault is handed over once, not once per poll");
});

test("history reads that fail after a lost live view hand over only their last fault", async (t) => {
  const scope = cleanupScope(t);
  const native = observer({ status: "completed", reason: "completed", detail: "Native PostCompact" });
  const host = fixture(scope, [], undefined, false, [], { observer: native, timeoutMs: 120_000 });
  const send = host.ref.send;
  const listeners: ((message: GatewayTimelineEvent) => void)[] = [];
  const subscribe = host.ref.timeline.subscribe;
  host.ref.timeline.subscribe = listener => { listeners.push(listener); return subscribe(listener); };
  host.ref.send = async (text, options) => {
    await send(text, options);
    const restored: HostMessage = { agentId: "a", event: { type: "subscription_restored" }, subscriptionId: "s" };
    for (const listener of listeners) listener(restored);
  };
  const failures: Error[] = [];
  host.ref.timeline.refetch = async () => {
    const failure = new Error("history read failed");
    failures.push(failure);
    throw failure;
  };
  const attempt = host.gateway.compact("a", undefined, {
    id: "history", sendBy: host.clock.now() + 30_000, dispatch: admit, checkpoint: async () => {}, current: () => true, fault: host.fault, cleanupFault: host.cleanupFault,
  });
  // The first read follows the loss at once, the next a second later.
  const firstAt = await host.startOf("refetch");
  await host.clock.to(firstAt + 999);
  assert.deepEqual(host.starts("refetch"), [firstAt], "no second read before a second has passed");
  await host.clock.to(firstAt + 1_000);
  assert.deepEqual(host.starts("refetch"), [firstAt, firstAt + 1_000], "history is read again once a second has passed");
  assert.equal(failures.length, 2, "history was read twice");
  // The rest of the live budget at once: the poll it runs finds it spent.
  await host.clock.tick(120_000);
  assert.equal((await host.clock.finish(attempt, 0)).status, "unknown");
  assertSame(host.faults, [failures.at(-1)], "one fault for the attempt, and it is the last one");
});

test("after sending, a failed checkpoint ends the attempt unconfirmed and reaches the attempt's owner", async (t) => {
  const scope = cleanupScope(t);
  const native = observer({ status: "completed", reason: "completed", detail: "Native PostCompact" });
  const host = fixture(scope, COMPLETED, undefined, false, undefined, { observer: native });
  const full = new Error("disk full");
  let checkpoints = 0;
  const outcome = await host.gateway.compact("a", undefined, {
    id: "checkpoint", sendBy: host.clock.now() + 10_000, current: () => true, fault: host.fault, cleanupFault: host.cleanupFault,
    // The preparation's and the marker's checkpoints land; the one before completion fails.
    dispatch: admit, checkpoint: async () => { if (++checkpoints > 2) throw full; },
  });
  assert.equal(outcome.status, "unknown", "the marker exists, so the outcome is at least unknown");
  assertSame(host.faults, [full]);
});

test("an observer fault in the refresh that verifies completion reaches the attempt's owner", async (t) => {
  const scope = cleanupScope(t);
  const native = observer({ status: "completed", reason: "completed", detail: "Native PostCompact" });
  const read = native.read;
  const unreadable = new Error("Claude observer file could not be read: ledger");
  let reads = 0;
  // The two reads before sending see the observer; the one after completion cannot.
  native.read = async id => { if (++reads > 2) throw unreadable; return read(id); };
  const host = fixture(scope, COMPLETED, undefined, false, undefined, { observer: native });
  assert.equal((await host.gateway.compact("a")).status, "completed", "the session is still the same one");
  assertSame(host.faults, [unreadable]);
});

// Each condition the gateway throws for has its own type, which its owner
// classifies, and carries what it concerns.
test("a gateway with no host attached yet fails with its own type", async () => {
  const timers = fakeTimers();
  const host = createGateway({ observer: observer(null), now: () => START, timers, answered: () => {} });
  await assert.rejects(host.gateway.refresh("a").result, sameAs(anInstanceOf(HostNotAttached, { name: "HostNotAttached" })));
  host.stop();
});

test("a call after the gateway stopped is the plugin's own stop: nothing is sent and nothing is reported", async (t) => {
  const scope = cleanupScope(t);
  const host = fixture(scope, []);
  host.stop();
  await assert.rejects(host.gateway.compact("a"), sameAs(anInstanceOf(Stopped)));
  assert.equal(host.sendCount(), 0);
  // The worker classifies it as the stop: the request expires unsent and the
  // stop is not its cause.
  const time = host.clock.now();
  const agent = (await observation(host.gateway, "a"));
  let state: import("../state/model").State = { version: 1, disabled: [], jobs: [], operations: [{
    id: "after-stop", agentId: "a", revision: present(agent.revision, "a's revision"), target: { sessionId: agent.sessionId, activityKey: agent.activityKey ?? null },
    kind: "manual", state: "requested", createdAt: time, updatedAt: time, result: null, inputFingerprint: "after-stop",
    sendBy: time + 10_000, attempt: 0 }] };
  const queue = createQueue();
  const reporter = testReporter(scope);
  const worker = () => createOperationWorker({
    store: { read: async () => structuredClone(state), write: async next => { state = structuredClone(next); } },
    update: change => queue.run(async () => { const next = structuredClone(state); const value = change(next); state = next; return value; }),
    gateway: host.gateway, settings: async () => ({ ...DEFAULT_SETTINGS }), now: host.clock.now, timers: host.clock.timers, reporter,
  });
  const first = worker();
  first.admit(state.operations[0].id, host.gateway, Infinity);
  await first.reconcile();
  assert.equal(state.operations[0].state, "requested", "a stop is retried like any bound, not refused");
  // A worker that stops hands on the cause its request carries; a stop is not
  // one to report. The next worker finds the send deadline passed.
  first.stop();
  await host.clock.tick(10_000);
  const next = worker();
  await next.reconcile();
  next.stop();
  assert.equal(state.operations[0].state, "expired");
  assert.equal(host.sendCount(), 0);
  reporter.assertReports([]);
});

test("a send window that passes while the attempt reads fails with its own type, naming the operation", async (t) => {
  const scope = cleanupScope(t);
  const host = fixture(scope, [], undefined, false, [], { observer: observer(null) });
  const agent = (await observation(host.gateway, "a"));
  const refresh = host.ref.refresh;
  let reads = 0;
  // The read just before sending ends after the window the guard allows, and
  // well inside the send deadline, so no wait of the attempt ends it first.
  host.ref.refresh = async () => {
    if (++reads === 2) await host.clock.tick(20);
    return refresh();
  };
  const attempt = host.gateway.automatic(agent, { expiresAt: host.clock.now() + 10, allowed: async () => true }, {
    id: "late", sendBy: host.clock.now() + 30_000, dispatch: admit, checkpoint: async () => {}, current: () => true,
    fault: host.fault, cleanupFault: host.cleanupFault });
  await assert.rejects(attempt, sameAs(anInstanceOf(SendWindowPassed, { name: "SendWindowPassed", operationId: "late" })));
  assert.equal(host.sendCount(), 0);
});

test("a conversation's read names the part it is running: the host's agent, its configuration, the observer's files, then the host's queue", async (t) => {
  const scope = cleanupScope(t);
  const agent = gate(scope), config = gate(scope), ledger = gate(scope), queue = gate(scope);
  const native = observer(null);
  const read = native.read;
  native.read = async id => { await ledger.pass(); return read(id); };
  const host = createGateway({ observer: native, now: () => START, timers: fakeTimers(), answered: () => {} });
  scope.defer(() => host.stop());
  const home = "/work";
  host.attach(paseoHost({
    config: { get: async () => { await config.pass(); return { config: { providers: {} } }; } },
    agents: {
      ref: () => ({ refresh: async () => { await agent.pass(); return hostAgent(home); },
        queue: { list: async () => { await queue.pass(); return { items: [] }; } } }),
      list: async () => ({ entries: [hostAgent(home)], pageInfo: { hasMore: false } }),
    },
  }));
  const refreshed = host.gateway.refresh("a");
  await agent.reached;
  assert.deepEqual(refreshed.step(), { on: "host", step: "agent" });
  agent.release();
  await config.reached;
  assert.deepEqual(refreshed.step(), { on: "host", step: "config" });
  config.release();
  await ledger.reached;
  assert.deepEqual(refreshed.step(), local("observer"));
  // A listing has read the configuration already, so a row starts at its files.
  const rows: Pending<Observation>[] = [];
  await host.gateway.list((_agentId, row) => { rows.push(row()); }).result;
  assert.deepEqual(rows.map(row => row.step()), [local("observer")]);
  ledger.release();
  await rows[0].result;
  await queue.reached;
  assert.deepEqual(refreshed.step(), { on: "host", step: "queue" });
  queue.release();
  await refreshed.result;
});

test("a conversation's read given up while Paseo answers for one part asks for no further part", async (t) => {
  for (const [stuck, timeout, asked] of [["agent", hostTimeout("agent"), ["agent"]], ["config", hostTimeout("config"), ["agent", "config"]],
    ["observer", localTimeout("observer"), ["agent", "config", "observer"]]] as const) {
    const scope = cleanupScope(t), clock = testClock(START), answer = gate(scope), calls: string[] = [];
    const part = async (name: string) => { calls.push(name); if (name === stuck) await answer.pass(); };
    const native = observer(null), { read } = native;
    native.read = async id => { await part("observer"); return read(id); };
    const host = createGateway({ observer: native, now: clock.now, timers: clock.timers, answered: () => {} });
    scope.defer(() => host.stop());
    host.attach(paseoHost({ config: { get: async () => { await part("config"); return { config: { providers: {} } }; } },
      agents: { ref: () => ({ refresh: async () => { await part("agent"); return hostAgent("/work"); },
        queue: { list: async () => { await part("queue"); return { items: [] }; } } }) } }));
    const late: unknown[] = [];
    const waiting = clock.watch(assert.rejects(readUntil(() => host.gateway.refresh("a"), INSPECT_TIMEOUT_MS, clock.timers, error => { late.push(error); }), timeout));
    await clock.endsAt(waiting, INSPECT_TIMEOUT_MS, `the read held at its ${stuck}`);
    answer.release();
    await clock.drained();
    assert.deepEqual([calls, late], [asked, []], stuck);
  }
});

test("a listing whose wait is over asks for no further page and starts no further observation", async (t) => {
  for (const [stuck, ends, asked, read] of [
    ["config", "time", ["config"], []], ["config", "stop", ["config"], []],
    ["page 2", "time", ["config", "page 1", "page 2"], ["a", "b"]], ["page 2", "stop", ["config", "page 1", "page 2"], ["a", "b"]],
  ] as const) {
    const scope = cleanupScope(t), clock = testClock(START), answer = gate(scope), stop = new AbortController();
    const calls: string[] = [], rows: string[] = [];
    const part = async (name: string) => { calls.push(name); if (name === stuck) await answer.pass(); };
    const host = createGateway({ observer: observer(null), now: clock.now, timers: clock.timers, answered: () => {} });
    scope.defer(() => host.stop());
    let page = 0;
    host.attach(paseoHost({ config: { get: async () => { await part("config"); return { config: { providers: {} } }; } }, agents: {
      list: async () => {
        await part(`page ${++page}`);
        return { entries: ["a", "b"].map(id => ({ agent: { ...hostAgent("/work").agent, id: page === 1 ? id : `${id}${page}` } })),
          pageInfo: { hasMore: true, nextCursor: `after ${page}` } };
      } } }));
    const late: unknown[] = [];
    const waiting = clock.watch(assert.rejects(readUntil(() => host.gateway.list(agentId => { rows.push(agentId); }), INSPECT_TIMEOUT_MS, clock.timers,
      error => { late.push(error); }, stop.signal), ends === "time" ? hostTimeout(stuck === "config" ? "config" : "list") : sameAs(anInstanceOf(Stopped))));
    await clock.drained();
    if (ends === "time") await clock.endsAt(waiting, INSPECT_TIMEOUT_MS, `the listing held at its ${stuck}`);
    else stop.abort();
    await waiting.outcome;
    answer.release();
    await clock.drained();
    assert.deepEqual([calls, rows, late], [asked, read, []], `${stuck}, ${ends}`);
  }
});

test("a listing whose time runs out while a page is handed over starts no observation of its next conversation", async () => {
  const timers = fakeTimers(), host = createGateway({ observer: observer(null), now: () => START, timers, answered: () => {} });
  let pages = 0;
  host.attach(paseoHost({ config: { get: async () => ({ config: { providers: {} } }) }, agents: {
    list: async () => { pages++; return { entries: ["a", "b"].map(id => ({ agent: { ...hostAgent("/work").agent, id } })),
      pageInfo: { hasMore: true, nextCursor: "next" } }; } } }));
  const rows: string[] = [];
  await assert.rejects(readUntil(() => host.gateway.list(agentId => { rows.push(agentId); timers.stepClock(INSPECT_TIMEOUT_MS); }),
    INSPECT_TIMEOUT_MS, timers, error => assert.fail(String(error))), hostTimeout("list"));
  assert.deepEqual([rows, pages], [["a"], 1]);
  host.stop();
});

// Each wait before the send, held with a minute to the send deadline.
for (const [held, expected, ms] of [
  ["refresh", hostTimeout("agent"), 5_000],
  ["queue", hostTimeout("queue"), 5_000],
  ["subscribe", hostTimeout("subscription"), 5_000],
  ["checkpoint", sameAs(anInstanceOf(WindowEnded)), 60_000],
] as const) test(`a send whose ${held} never ends fails at the earlier of the operation and dispatch limits`, async (t) => {
  const scope = cleanupScope(t);
  const host = fixture(scope, []);
  const never = () => new Promise<never>(() => {});
  if (held === "refresh") host.ref.refresh = never;
  if (held === "queue") host.ref.queue.list = never;
  if (held === "subscribe") {
    const subscribe = host.ref.timeline.subscribe;
    host.ref.timeline.subscribe = listener => Object.assign(subscribe(listener), { ready: never() });
  }
  const attempt = host.clock.watch(host.gateway.compact("a", undefined, { id: "held", sendBy: host.clock.now() + 60_000, dispatch: admit,
    checkpoint: held === "checkpoint" ? never : async () => {}, current: () => true, fault: host.fault, cleanupFault: host.cleanupFault }));
  const startedAt = await host.startOf(held);
  await assert.rejects(host.clock.endsAt(attempt, startedAt + ms, held), expected);
  assert.equal(host.sendCount(), 0);
  assert.deepEqual(host.faults, [], "the attempt fails with it, so it is not handed over as well");
});

for (const [stuck, proof] of [["receipt", "the ledger in the same check"], ["receipt", "a later receipt"], ["result", "a later receipt"]] as const)
  test(`a ${stuck} that cannot be read in time is handed over at once, and ${proof} still completes the attempt`, async (t) => {
    const scope = cleanupScope(t);
    const native = observer({ status: "completed", reason: "completed", detail: "Native PostCompact" });
    const never = () => new Promise<never>(() => {});
    const { receipt, result } = native;
    const reads = { receipt: 0, result: 0 };
    native.receipt = async (...args) => {
      const first = ++reads.receipt === 1;
      if (first && stuck === "receipt") return await never();
      return first || proof !== "a later receipt" ? null : await receipt(...args);
    };
    native.result = async (...args) => {
      if (++reads.result === 1 && stuck === "result") return await never();
      return proof === "a later receipt" ? null : await result(...args);
    };
    const host = fixture(scope, [{ type: "compaction", status: "completed", trigger: "manual" }], undefined, false, undefined,
      { observer: native, timeoutMs: 60_000 });
    const attempt = host.clock.watch(host.gateway.compact("a"));
    const readAt = await host.startOf(stuck);
    await host.clock.to(readAt + 4_999);
    assertSame(host.faults, []);
    await host.clock.to(readAt + 5_000);
    const timeout = [anInstanceOf(LocalTimeout, { step: stuck })];
    assertSame(host.faults, timeout);
    assert.equal((await host.clock.finish(attempt.outcome, 1_000)).status, "completed");
    assert.deepEqual(reads, { receipt: proof === "a later receipt" ? 2 : 1, result: 1 }, "which read proved it");
    assert.equal(host.sendCount(), 1);
    assertSame(host.faults, timeout, "not again at the end");
  });

test("evidence reads cut short by the end of observation, and a history the host does not answer, stay quiet", async (t) => {
  const scope = cleanupScope(t);
  const native = observer(null);
  native.receipt = () => new Promise<never>(() => {});
  const short = fixture(scope, [], undefined, false, undefined, { observer: native, timeoutMs: 1_000 });
  assert.equal((await short.clock.finish(short.gateway.compact("a"), 3_000)).status, "unknown");
  assertSame(short.faults, []);
  const lost = fixture(scope, [], undefined, false, undefined, { observer: observer(null), timeoutMs: 8_000 });
  lost.ref.timeline.refetch = () => new Promise<never>(() => {});
  const attempt = lost.gateway.compact("a");
  await lost.startOf("send");
  lost.emit({ agentId: "a", event: { type: "replacement" } });
  assert.equal((await lost.clock.finish(attempt, 20_000)).status, "unknown");
  assertSame(lost.faults, []);
});

// The check that the session is still the same reads the host and then the
// observer, for as long as observation lasts.
for (const held of ["host", "observer"])
  test(`a completion whose last check never gets past the ${held} ends unknown when observation ends`, async (t) => {
    const scope = cleanupScope(t);
    const native = observer({ status: "completed", reason: "completed", detail: "Native PostCompact" });
    const never = () => new Promise<never>(() => {});
    const host = fixture(scope, [{ type: "compaction", status: "completed", trigger: "manual" }], undefined, false, undefined,
      { observer: native, timeoutMs: 10_000 });
    const { send } = host.ref;
    host.ref.send = async (...args) => {
      await send(...args);
      // From here on, the only refresh left is that last check.
      if (held === "host") host.ref.refresh = never;
      else native.read = never;
    };
    assert.equal((await host.clock.finish(host.gateway.compact("a"), 11_000)).status, "unknown");
    assertSame(host.faults, []);
  });

test("write confirmation identifies the outstanding account status read after the agent answers", async (t) => {
  const scope = cleanupScope(t), status = gate(scope);
  const f = fixture(scope, [], undefined, false, [], { service: true });
  const paseo = {
    ...paseoHost({ agents: { ref: () => ({ refresh: async () => hostAgent("/work") }) } }),
    access: { status: async () => { await status.pass(); return { currentAccount: { permissions: OWNER } }; } },
  };
  const caller = f.caller({ paseo, account: { permissions: OWNER } });
  const check = waitAll(present(caller.authority, "account").checks("a", "write").map(
    start => readUntil(start, Infinity, f.clock.timers, f.fault)));
  const timedOut = assert.rejects(check, sameAs(anInstanceOf(HostTimeout, { step: "access-status" })));
  await status.reached;
  await f.clock.to(f.clock.timers.now());
  await f.clock.tick(INSPECT_TIMEOUT_MS);
  status.release();
  await timedOut;
});
