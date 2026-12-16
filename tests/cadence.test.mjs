import assert from "node:assert/strict";
import { test } from "node:test";
import { countdownTickDelay, countdownUnitMs, directoryRefreshDelay, listPollDelay, nextRenderAt, operationPollDelay, pollFailures,
  sessionPollDelay, surfaceActive, DIRECTORY_REFRESH_MS, OPERATION_LOOKUP_MS,
  SESSION_BACKOFF_MS, SESSION_POLL_MS, STATUS_FRESH_MS, createSessionSignals } from "../client/cadence.ts";
import { fakeTimers } from "./support/timers.ts";

test("cadences are the agreed values", () => {
  assert.equal(SESSION_POLL_MS, 10_000);
  assert.equal(SESSION_BACKOFF_MS, 30_000);
  assert.equal(OPERATION_LOOKUP_MS, 30_000);
  assert.equal(DIRECTORY_REFRESH_MS, 5 * 60_000);
});

test("a visible conversation polls its status at the safety interval; a hidden one does not poll", () => {
  assert.equal(sessionPollDelay({ active: true, failures: 0 }), 10_000);
  assert.equal(sessionPollDelay({ active: false, failures: 0 }), false);
  assert.equal(sessionPollDelay({ active: false, failures: 5 }), false);
});

test("three consecutive failures back off; a success, focus or reconnect restores the interval", () => {
  let failures = 0;
  for (const expected of [10_000, 10_000, 30_000]) {
    failures = pollFailures(failures, "failure");
    assert.equal(sessionPollDelay({ active: true, failures }), expected);
  }
  assert.equal(sessionPollDelay({ active: true, failures: pollFailures(failures, "failure") }), 30_000);
  for (const event of ["success", "focus", "reconnect"]) {
    assert.equal(pollFailures(failures, event), 0);
    assert.equal(sessionPollDelay({ active: true, failures: pollFailures(failures, event) }), 10_000);
  }
});

test("a pending operation is looked up at the status safety interval until it ends", () => {
  const lookup = changes => operationPollDelay({ active: true, failures: 0, found: true, pending: true, elapsed: 0, ...changes });
  // Changes arrive through the subscription; this only covers a surface without one.
  assert.equal(lookup({}), 10_000);
  // An accepted operation may legitimately take minutes; only a missing record is bounded.
  assert.equal(lookup({ elapsed: 10 * 60_000 }), 10_000);
  assert.equal(lookup({ failures: 3 }), 30_000, "it backs off with the status poll");
  assert.equal(lookup({ pending: false }), false);
  assert.equal(lookup({ active: false }), false);
});

test("an operation that is never found stops being looked up after 30 seconds", () => {
  const lookup = elapsed => operationPollDelay({ active: true, failures: 0, found: false, pending: true, elapsed });
  assert.equal(lookup(0), 10_000);
  assert.equal(lookup(29_999), 10_000);
  assert.equal(lookup(30_000), false);
});

test("the conversation list reads again at the safety interval only while its subscription is not live or its last read failed", () => {
  // A live subscription refreshes the list on every change; without one it has nothing else.
  assert.equal(listPollDelay({ live: true, active: true, failed: false }), false);
  assert.equal(listPollDelay({ live: false, active: true, failed: false }), SESSION_POLL_MS);
  assert.equal(listPollDelay({ live: false, active: false, failed: false }), false);
  // A read that failed after the change that asked for it would otherwise stay failed until the next change.
  assert.equal(listPollDelay({ live: true, active: true, failed: true }), SESSION_POLL_MS);
  assert.equal(listPollDelay({ live: true, active: false, failed: true }), false);
});

test("a countdown above one minute next changes at its minute boundary", () => {
  assert.equal(countdownTickDelay(4 * 60_000 + 30_000), 30_000); // 5m -> 4m
  assert.equal(countdownTickDelay(4 * 60_000), 60_000); // 4m -> 3m
  assert.equal(countdownTickDelay(55 * 60_000), 60_000);
  assert.equal(countdownTickDelay(60_000 + 1_000), 1_000); // 2m -> 60s
  assert.equal(countdownTickDelay(60_000 + 1), 1);
});

test("a countdown at or below one minute next changes at its second boundary", () => {
  assert.equal(countdownTickDelay(60_000), 1_000); // 60s -> 59s
  assert.equal(countdownTickDelay(20_001), 1); // 21s -> 20s
  assert.equal(countdownTickDelay(20_000), 1_000);
  assert.equal(countdownTickDelay(1), 1); // 1s -> due
});

test("no active countdown schedules no tick", () => {
  assert.equal(countdownTickDelay(null), null);
  assert.equal(countdownTickDelay(0), null);
  assert.equal(countdownTickDelay(-5_000), null);
});

test("the next render is the earliest visible change: countdown boundary or a future deadline", () => {
  const now = 1_000_000;
  assert.equal(nextRenderAt({ now, dueAt: now + 4 * 60_000 + 30_000 }), now + 30_000);
  assert.equal(nextRenderAt({ now, dueAt: now + 4 * 60_000, deadlines: [now + 5_000] }), now + 5_000);
  assert.equal(nextRenderAt({ now, dueAt: now + 20_000, deadlines: [now + 5_000] }), now + 1_000);
  // Deadlines already passed, missing ones and a missing countdown add nothing.
  assert.equal(nextRenderAt({ now, dueAt: null, deadlines: [now - 1, now, null, undefined] }), null);
  assert.equal(nextRenderAt({ now, deadlines: [now + 25_000, now + 7_000] }), now + 7_000);
  assert.equal(nextRenderAt({ now }), null);
});

test("status stays fresh across one missed poll, and one failed poll does not reach the grace limit", () => {
  assert.ok(STATUS_FRESH_MS >= 2 * SESSION_POLL_MS, "fresh across one missed poll");
  assert.ok(STATUS_FRESH_MS < SESSION_BACKOFF_MS + SESSION_POLL_MS, "but not hiding a dead host for long");
  assert.ok(STATUS_FRESH_MS > SESSION_POLL_MS, "the poll after a failed one lands inside the grace");
});

test("directory discovery refreshes at once on mount, reconnect and visibility", () => {
  for (const trigger of ["mount", "reconnect", "visible"])
    assert.equal(directoryRefreshDelay({ trigger, active: true }), 0, trigger);
  assert.equal(directoryRefreshDelay({ trigger: "interval", active: true }), 5 * 60_000);
});

test("directory discovery does not run while the app is in the background", () => {
  for (const trigger of ["mount", "reconnect", "visible", "interval"])
    assert.equal(directoryRefreshDelay({ trigger, active: false }), false, trigger);
});

test("only a backgrounded or inactive app counts as hidden", () => {
  assert.equal(surfaceActive("active"), true);
  assert.equal(surfaceActive("background"), false);
  assert.equal(surfaceActive("inactive"), false);
  // Platforms that cannot tell (unknown, absent) keep the conversation live.
  assert.equal(surfaceActive("unknown"), true);
  assert.equal(surfaceActive(null), true);
  assert.equal(surfaceActive(undefined), true);
});

test("every control of one conversation shares its failure count, so backoff is consistent", () => {
  const { sessionFailures } = createSessionSignals(fakeTimers());
  const pill = sessionFailures("host:conversation-a"), popover = sessionFailures("host:conversation-a");
  const other = sessionFailures("host:conversation-b");
  for (let i = 0; i < 3; i++) pill.record("failure");
  assert.equal(popover.count(), 3);
  assert.equal(sessionPollDelay({ active: true, failures: popover.count() }), 30_000);
  assert.equal(other.count(), 0);
  popover.record("success");
  assert.equal(pill.count(), 0);
  pill.record("failure");
  other.record("focus");
  assert.equal(popover.count(), 1);
});

// A status read records its outcome and then resolves, as the conversation's
// status query does.
const statusRead = status => async (event, value = event) => {
  status.record(event);
  return value;
};

test("a status read that recovers after failures says the host is reachable again, once that read has resolved", async () => {
  const timers = fakeTimers();
  const { onSessionRecovered, sessionFailures } = createSessionSignals(timers);
  const recovered = [];
  const stop = onSessionRecovered(() => recovered.push("recovered"));
  const read = statusRead(sessionFailures("host:conversation-recovery"));
  await read("success");
  await timers.tick(0);
  assert.deepEqual(recovered, [], "a read that never failed is not a recovery");
  await read("failure");
  await read("failure");
  const reading = read("success");
  assert.deepEqual(recovered, [], "nothing is told inside the read");
  assert.equal(await reading, "success");
  assert.deepEqual(recovered, [], "nor in the turn the read resolved in");
  await timers.tick(0);
  assert.deepEqual(recovered, ["recovered"], "the first success after failures is a recovery, told on a later task");
  await read("success");
  await timers.tick(0);
  assert.deepEqual(recovered, ["recovered"], "only once per recovery");
  await read("failure");
  await read("focus");
  await read("success");
  await timers.tick(0);
  assert.deepEqual(recovered, ["recovered"], "regaining focus refreshes discovery on its own, so it is not a recovery");
  await read("failure");
  await read("success");
  stop();
  await timers.tick(0);
  assert.deepEqual(recovered, ["recovered"], "a listener that left before the recovery was told is not called");
});

test("a listener added while the signals are told waits for the next one", async () => {
  const timers = fakeTimers();
  const { onHostReconnected, onSessionRecovered, sessionFailures } = createSessionSignals(timers);
  const told = [];
  let added = false;
  onSessionRecovered(() => {
    told.push("recovered");
    if (added) return;
    added = true;
    onSessionRecovered(() => told.push("added on recovery"));
    // A status control mounted by discovery's work waits too, though its group is told after discovery.
    onHostReconnected(() => told.push("status added on recovery"));
  });
  const read = statusRead(sessionFailures("host:conversation-added"));
  await read("failure");
  await read("success");
  await timers.tick(0);
  assert.deepEqual(told, ["recovered"]);
  await read("failure");
  await read("success");
  await timers.tick(0);
  assert.deepEqual(told, ["recovered", "recovered", "added on recovery", "status added on recovery"]);
  const reconnects = createSessionSignals(fakeTimers());
  const heard = [];
  reconnects.onHostReconnected(() => {
    heard.push("reconnected");
    reconnects.onHostReconnected(() => heard.push("added on reconnect"));
  });
  reconnects.hostFailed();
  reconnects.hostReconnected();
  assert.deepEqual(heard, ["reconnected"]);
});

test("a recovery resets every conversation's backoff when it is recorded, so a failure after it keeps its count", async () => {
  const timers = fakeTimers();
  const { sessionFailures } = createSessionSignals(timers);
  const a = statusRead(sessionFailures("host:conversation-a")), b = sessionFailures("host:conversation-b");
  await a("failure");
  for (let i = 0; i < 2; i++) b.record("failure");
  await a("success");
  assert.equal(b.count(), 0, "every conversation starts over from the ten-second poll at once");
  b.record("failure");
  await timers.tick(0);
  assert.equal(b.count(), 1, "the failure after the recovery is not erased when the recovery is told");
});

test("recoveries recorded before the signal is told share one delivery: discovery hears it, then each status control", async () => {
  const timers = fakeTimers();
  const { onHostReconnected, onSessionRecovered, sessionFailures } = createSessionSignals(timers);
  const told = [];
  onSessionRecovered(() => told.push("discovery"));
  onHostReconnected(() => told.push("status"));
  const a = statusRead(sessionFailures("host:conversation-a")), b = statusRead(sessionFailures("host:conversation-b"));
  await a("failure");
  await a("success");
  await b("failure");
  await b("success");
  onHostReconnected(() => told.push("status added before delivery"));
  assert.deepEqual(told, [], "nothing is told inside a read");
  await timers.tick(0);
  await timers.tick(0);
  assert.deepEqual(told, ["discovery", "status", "status added before delivery"],
    "two conversations recovering together restart the reads once");
  await a("failure");
  await a("success");
  await timers.tick(0);
  assert.deepEqual(told.slice(3), ["discovery", "status", "status added before delivery"], "a later recovery is told again");
});

test("a host event after discovery failed tells every status control at once, once per outage", () => {
  const { hostFailed, hostReconnected, onHostReconnected, sessionFailures } = createSessionSignals(fakeTimers());
  const failures = sessionFailures("host:conversation-outage");
  const told = [];
  onHostReconnected(() => told.push(failures.count()));
  hostFailed();
  failures.record("failure");
  hostReconnected();
  assert.deepEqual(told, [0], "told after every backoff was reset");
  hostReconnected();
  assert.deepEqual(told, [0], "upserts during a turn do not tell the controls again");
  hostFailed();
  hostReconnected();
  assert.deepEqual(told, [0, 0], "the next outage is told again");
});

test("a discovery failure after a recovery was recorded is a new outage that the next host event announces", async () => {
  const timers = fakeTimers();
  const { hostFailed, hostReconnected, onHostReconnected, sessionFailures } = createSessionSignals(timers);
  const told = [];
  onHostReconnected(() => told.push("status"));
  const read = statusRead(sessionFailures("host:conversation-newer"));
  await read("failure");
  await read("success");
  hostFailed();
  await timers.tick(0);
  assert.deepEqual(told, ["status"], "the recovery is told");
  hostReconnected();
  assert.deepEqual(told, ["status", "status"], "and the newer outage is announced");
});

test("a host event after a recorded recovery is not announced again", async () => {
  const timers = fakeTimers();
  const { hostFailed, hostReconnected, onHostReconnected, sessionFailures } = createSessionSignals(timers);
  const told = [];
  onHostReconnected(() => told.push("status"));
  hostFailed();
  const read = statusRead(sessionFailures("host:conversation-shared"));
  await read("failure");
  await read("success");
  hostReconnected();
  assert.deepEqual(told, [], "the recovery already announced this outage");
  await timers.tick(0);
  assert.deepEqual(told, ["status"], "and tells the status controls once, on its later task");
});

test("a recovery after a delivery whose listener threw is still told", async () => {
  const timers = fakeTimers();
  const { onSessionRecovered, sessionFailures } = createSessionSignals(timers);
  const broken = new Error("broken listener");
  let calls = 0;
  onSessionRecovered(() => {
    calls++;
    if (calls === 1) throw broken;
  });
  const read = statusRead(sessionFailures("host:conversation-again"));
  await read("failure");
  await read("success");
  await assert.rejects(timers.tick(0), error => error === broken);
  await read("failure");
  await read("success");
  await timers.tick(0);
  assert.equal(calls, 2);
});

test("a recovery listener that throws does not change the read that recorded the recovery", async () => {
  const timers = fakeTimers();
  const { onSessionRecovered, sessionFailures } = createSessionSignals(timers);
  const broken = new Error("broken listener");
  onSessionRecovered(() => { throw broken; });
  const read = statusRead(sessionFailures("host:conversation-broken"));
  await read("failure");
  assert.equal(await read("success", "row"), "row", "the read keeps its own result");
  // The listener's defect surfaces as itself, where the platform handles a timer callback's throw.
  await assert.rejects(timers.tick(0), error => error === broken);
});

test("a detected reconnect resets every conversation's backoff before it tells each mounted status control to refresh", async () => {
  const timers = fakeTimers();
  const { hostFailed, hostReconnected, onHostReconnected, onSessionRecovered, sessionFailures } = createSessionSignals(timers);
  const a = sessionFailures("host:reconnect-a"), b = sessionFailures("host:reconnect-b");
  for (let i = 0; i < 3; i++) { a.record("failure"); b.record("failure"); }
  assert.equal(sessionPollDelay({ active: true, failures: a.count() }), 30_000);
  const refreshed = [], recovered = [];
  const stopFirst = onHostReconnected(() => refreshed.push(["first", a.count(), b.count()]));
  onHostReconnected(() => refreshed.push(["second", a.count(), b.count()]));
  onSessionRecovered(() => recovered.push("recovered"));
  // Discovery failed to read the host, then heard from it.
  hostFailed();
  hostReconnected();
  assert.deepEqual(refreshed, [["first", 0, 0], ["second", 0, 0]], "every control is told, after every backoff was reset");
  assert.equal(sessionPollDelay({ active: true, failures: b.count() }), 10_000, "back to the ten-second poll");
  a.record("success");
  await timers.tick(0);
  assert.deepEqual(recovered, [], "a read after a reported reconnect is not another recovery");
  stopFirst();
  hostFailed();
  hostReconnected();
  assert.deepEqual(refreshed.map(([name]) => name), ["first", "second", "second"], "an unsubscribed listener is not called");
});

test('a countdown counts in seconds up to and including one minute, and in minutes beyond it', () => {
  for (const remaining of [1, 20_000, 60_000]) assert.equal(countdownUnitMs(remaining), 1_000, `${remaining} ms`);
  for (const remaining of [60_001, 61_000, 4 * 60_000, 3 * 60 * 60_000]) assert.equal(countdownUnitMs(remaining), 60_000, `${remaining} ms`);
});
