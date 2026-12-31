import assert from "node:assert/strict";
import { test } from "node:test";
import { joinUntil, createLifetime, host, HostTimeout, INSPECT_TIMEOUT_MS, local, LocalTimeout, mapped, pause,
  pending, readUntil, staged, Stopped, waitEnded, waitUntil, WindowEnded, type HostStep, type LocalStep,
  type Pending, type Timers } from "./deadline";
import { drainer } from "../../tests/support/drained";
import { fakeTimers, reusedHandleTimers, undefinedHandleTimers } from "../../tests/support/timers";
import { changes } from "../../tests/support/changes";
import { held } from "../../tests/support/gate";
import { cleanupScope } from "../../tests/support/scope";
import { anInstanceOf, assertSame, sameAs } from "../../tests/support/same";

const watch = <T>(work: Pending<T>, limit: number, timers: Timers, late: (error: unknown) => void, stop?: AbortSignal) =>
  joinUntil(work, Infinity, timers.now() + limit, timers, late, stop);

// The owner of a wait's work, for a rejection that arrives after the wait has
// ended; `handed()` resolves with the first one it is given.
function owner() {
  const received: unknown[] = [];
  const signal = changes();
  const handed = async () => { await signal.until(() => received.length > 0); return received[0]; };
  return { received, handed, late: (error: unknown) => { received.push(error); signal.changed(); } };
}

test("a wait with a limit runs on the caller's timers and clears its timer once the work settles", async (t) => {
  const timers = fakeTimers();
  const work = owner();
  const finish = held<string>(cleanupScope(t));
  const waiting = waitUntil(finish.promise, 5_000, timers, work.late);
  assert.equal(timers.pending, 1, "the deadline is armed on the injected timers");
  await timers.tick(4_999);
  finish.resolve("done");
  assert.equal(await waiting, "done");
  assert.equal(timers.pending, 0, "nothing is left armed after the work ends");
  const failure = new Error("EIO");
  const failing = waitUntil(Promise.reject(failure), 5_000, timers, work.late);
  assert.equal(await failing.then(() => null, (error: unknown) => error), failure,
    "a rejection before the wait ended goes to the caller");
  assert.equal(timers.pending, 0);
  assert.deepEqual(work.received, [], "and is not handed to the owner as well");
});

test("a wait fails at its limit, and a later rejection of its work goes to the work's owner", async (t) => {
  const timers = fakeTimers();
  const work = owner();
  const fail = held<never>(cleanupScope(t));
  const waiting = waitUntil(fail.promise, 5_000, timers, work.late);
  await timers.tick(5_000);
  await assert.rejects(waiting, WindowEnded);
  assert.equal(timers.pending, 0);
  const late = new Error("late");
  fail.reject(late);
  assert.equal(await work.handed(), late, "the owner receives the original error");
  assert.deepEqual(work.received, [late]);
});

test("a rejection after the wait was stopped goes to the work's owner", async (t) => {
  const timers = fakeTimers();
  const work = owner();
  const attempt = new AbortController();
  const fail = held<never>(cleanupScope(t));
  const waiting = waitUntil(fail.promise, Infinity, timers, work.late,
    attempt.signal);
  attempt.abort();
  await assert.rejects(waiting, Stopped);
  const late = new Error("late after stop");
  fail.reject(late);
  assert.equal(await work.handed(), late);
  assert.deepEqual(work.received, [late]);
});

test("a wait with a limit ends when its attempt stops, and leaves no timer armed", async () => {
  const timers = fakeTimers();
  const attempt = new AbortController();
  const waiting = waitUntil(new Promise<never>(() => {}), 5_000, timers, owner().late, attempt.signal);
  attempt.abort();
  await assert.rejects(waiting, Stopped);
  assert.equal(timers.pending, 0, "stopping the attempt clears its deadline");
  let armed = 0;
  const counted = { ...timers, setTimeout: (callback: () => void, ms: number) => { armed++; return timers.setTimeout(callback, ms); } };
  await assert.rejects(waitUntil(new Promise<never>(() => {}), 5_000, counted, owner().late, attempt.signal), Stopped,
    "a wait started after its attempt stopped ends at once");
  assert.equal(armed, 0, "a wait started after its attempt stopped arms no deadline");
});

test("a wait with no deadline of its own arms no timer and ends only when its attempt stops", async (t) => {
  const timers = fakeTimers();
  const attempt = new AbortController();
  const finish = held<string>(cleanupScope(t));
  const finishing = waitUntil(finish.promise, Infinity, timers, owner().late,
    attempt.signal);
  assert.equal(timers.pending, 0, "no deadline is armed");
  finish.resolve("done");
  assert.equal(await finishing, "done");
  const stopped = waitUntil(new Promise<never>(() => {}), Infinity, timers, owner().late, attempt.signal);
  assert.equal(timers.pending, 0);
  attempt.abort();
  await assert.rejects(stopped, Stopped);
});

test("a stopped wait clears its timer whatever handle the timers returned", async () => {
  // Timers is opaque about handles, so one may be undefined.
  const timers = undefinedHandleTimers();
  const attempt = new AbortController();
  const waiting = waitUntil(new Promise<never>(() => {}), 5_000, timers, owner().late, attempt.signal);
  attempt.abort();
  await assert.rejects(waiting, Stopped);
  assert.deepEqual(timers.cleared, [undefined], "the armed deadline is cleared");
});

test("a wait clears only its own timer, even on timers that reuse a retired handle", async (t) => {
  // Numbered handles, the lowest free one reused, as some timer implementations do.
  const timers = reusedHandleTimers();
  const late = owner();
  const fail = held<never>(cleanupScope(t));
  const first = waitUntil(fail.promise, 5_000, timers, late.late);
  timers.fire(1);
  await assert.rejects(first, WindowEnded);
  // The next wait takes the retired handle; then the first wait's work settles late.
  const second = waitUntil(new Promise<never>(() => {}), timers.now() + 5_000, timers, owner().late);
  fail.reject(new Error("late"));
  await late.handed();
  assert.equal(timers.pending, 1, "the second wait's deadline is still armed");
  timers.fire(1);
  await assert.rejects(second, WindowEnded);
});

test("ending a lifetime ends every wait on it at once, and a wait after it arms nothing", async () => {
  const timers = fakeTimers();
  const lifetime = createLifetime(timers, owner().late);
  const unbounded = lifetime.wait(new Promise<never>(() => {}));
  const windowed = lifetime.window(new Promise<never>(() => {}), 5_000);
  assert.equal(timers.pending, 1, "only a wait with a limit arms a timer");
  assert.equal(lifetime.live(), true);
  lifetime.end();
  assert.equal(lifetime.live(), false);
  assert.equal(timers.pending, 0);
  await assert.rejects(unbounded, Stopped);
  await assert.rejects(windowed, Stopped);
  await assert.rejects(lifetime.window(Promise.resolve("late"), 5_000), Stopped);
  assert.equal(timers.pending, 0);
});

test("a lifetime begins work only while it lasts", async () => {
  const timers = fakeTimers();
  const lifetime = createLifetime(timers, owner().late);
  const begun: string[] = [];
  assert.equal(await lifetime.begin(async () => { begun.push("live"); return "read"; }), "read");
  lifetime.end();
  await assert.rejects(lifetime.begin(async () => { begun.push("ended"); return "read"; }), Stopped);
  assert.deepEqual(begun, ["live"]);
  assert.equal(timers.pending, 0);
});

test("a lifetime hands a rejection after it ended to its owner, or to the owner a wait names", async (t) => {
  const timers = fakeTimers();
  const component = owner(), attempt = owner();
  const lifetime = createLifetime(timers, component.late);
  const scope = cleanupScope(t);
  const failComponent = held<never>(scope), failAttempt = held<never>(scope);
  const waits = [
    lifetime.wait(failComponent.promise),
    lifetime.window(failAttempt.promise, 5_000, attempt.late),
  ];
  lifetime.end();
  for (const waiting of waits) await assert.rejects(waiting, Stopped);
  const first = new Error("component work failed late"), second = new Error("attempt work failed late");
  failComponent.reject(first);
  failAttempt.reject(second);
  assert.equal(await component.handed(), first);
  assert.equal(await attempt.handed(), second);
  assert.deepEqual(component.received, [first]);
  assert.deepEqual(attempt.received, [second]);
});

test("a pause ends at its time, or at once with Stopped when its caller stops, and arms nothing once stopped", async () => {
  const timers = fakeTimers();
  let ended = false;
  const pausing = pause(1_000, timers).then(() => { ended = true; });
  assert.equal(timers.pending, 1);
  await timers.tick(999);
  assert.equal(ended, false);
  await timers.tick(1);
  await pausing;
  assert.equal(timers.pending, 0);
  const attempt = new AbortController();
  const stopped = pause(1_000, timers, attempt.signal);
  attempt.abort();
  await assert.rejects(stopped, Stopped);
  assert.equal(timers.pending, 0, "stopping clears its timer");
  await assert.rejects(pause(1_000, timers, attempt.signal), Stopped);
  assert.equal(timers.pending, 0, "a pause after the stop arms nothing");
});

// Every wait's failure, listened to from the start: several can end in one tick.
const failures = (waits: Promise<unknown>[]) => waits.map(wait => wait.then(() => assert.fail("the wait ended with a value"), (error: unknown) => error));
const never = () => new Promise<never>(() => {});
const hostTimeout = (step: HostStep) => sameAs(anInstanceOf(HostTimeout, { step }));
const localTimeout = (step: LocalStep) => sameAs(anInstanceOf(LocalTimeout, { step }));
const windowEnded = sameAs(anInstanceOf(WindowEnded));

test("a watched wait that reaches its limit fails with the part of the work it was waiting on", async () => {
  const timers = fakeTimers();
  const [onHost, onDisk] = failures([host("agent"), local("settings")].map(step =>
    watch(pending(step, never()), 5_000, timers, owner().late)));
  await timers.tick(4_999);
  assert.equal(timers.pending, 2, "neither ends before its limit");
  await timers.tick(1);
  assertSame([await onHost, await onDisk], [anInstanceOf(HostTimeout, { step: "agent" }), anInstanceOf(LocalTimeout, { step: "settings" })]);
  assert.equal(timers.pending, 0);
});

test("a work of several parts names the one running at the limit, and gets no fresh limit for a later part", async (t) => {
  const timers = fakeTimers();
  const scope = cleanupScope(t);
  const agents = [held<string>(scope), held<string>(scope)];
  // Two runs of the same work, one held at its host part, one at its file.
  const reads = agents.map(agent => staged(host("agent"), async at => {
    await agent.promise;
    at(local("observer"));
    return await never();
  }));
  const [onHost, onDisk] = failures(reads.map(read => watch(read, 5_000, timers, owner().late)));
  await timers.tick(4_900);
  agents[1].resolve("answered");
  await drainer()();
  await timers.tick(100);
  assertSame([await onHost, await onDisk], [anInstanceOf(HostTimeout, { step: "agent" }), anInstanceOf(LocalTimeout, { step: "observer" })]);
});

test("a work whose wait is over starts no further part, and only what the part under way fails with reaches its owner", async (t) => {
  const late = new Error("EACCES: ledger"), stopped = sameAs(anInstanceOf(Stopped));
  type Wait = (read: Pending<string>, timers: Timers, owner: (error: unknown) => void, stop: AbortSignal) => Promise<string>;
  const limited: Wait = (read, timers, owner) => watch(read, 5_000, timers, owner);
  const window: Wait = (read, timers, owner) => waitUntil(read, 3_000, timers, owner);
  const lasting: Wait = (read, timers, owner, stop) => watch(read, Infinity, timers, owner, stop);
  // A busy process can finish a part before it runs the timer that came due
  // meanwhile: the clock has passed the limit, and the timer has yet to run.
  for (const { over, wait, says } of [
    { over: "timer", wait: limited, says: hostTimeout("agent") }, { over: "clock", wait: limited, says: hostTimeout("agent") },
    { over: "timer", wait: window, says: windowEnded }, { over: "clock", wait: window, says: windowEnded },
    { over: "stop", wait: lasting, says: stopped },
  ] as const) for (const ending of ["another part", "its value", "a failure"] as const) {
    const timers = fakeTimers(), drained = drainer(), stop = new AbortController();
    const agent = held<string>(cleanupScope(t)), handed: unknown[] = [], parts: string[] = [];
    const read = mapped(staged(host("agent"), async at => {
      const answer = await agent.promise;
      if (ending !== "another part") return answer;
      at(local("observer"));
      parts.push("observer");
      return answer;
    }), answer => answer);
    const ended = assert.rejects(wait(read, timers, error => { handed.push(error); }, stop.signal), says);
    if (over === "timer") await timers.tick(5_000);
    else if (over === "clock") timers.stepClock(5_000);
    else stop.abort();
    if (ending === "a failure") agent.reject(late);
    else agent.resolve("answered");
    await drained();
    await ended;
    assert.equal(timers.pending, 0, over);
    assert.deepEqual([parts, handed], [[], ending === "a failure" ? [late] : []], `${over}, ${ending}`);
  }
});

test("a read is not started with no time left, or after the stop", async () => {
  const start = () => assert.fail("the read started"), stop = new AbortController();
  for (const left of [0, -1])
    await assert.rejects(readUntil(start, left, fakeTimers(), owner().late, stop.signal), windowEnded);
  stop.abort();
  await assert.rejects(readUntil(start, 5_000, fakeTimers(), owner().late, stop.signal), sameAs(anInstanceOf(Stopped)));
});

test("what starting a read takes is part of the read's time", async (t) => {
  const timers = fakeTimers(), agent = held<string>(cleanupScope(t));
  const read = assert.rejects(readUntil(() => {
    timers.stepClock(2_000);
    return pending(host("agent"), agent.promise);
  }, 5_000, timers, owner().late), hostTimeout("agent"));
  assert.deepEqual(timers.dueTimes, [3_000]);
  timers.stepClock(3_000);
  agent.resolve("answered");
  await read;
  assert.equal(timers.pending, 0);
});

test("a work passed on through a change keeps its part, its value and its own failure", async () => {
  const timers = fakeTimers();
  const doubled = mapped(pending(local("state"), Promise.resolve(2)), value => value * 2);
  assert.equal(await watch(doubled, 5_000, timers, owner().late), 4);
  const failure = new Error("EIO");
  await assert.rejects(watch(mapped(pending(local("state"), Promise.reject<number>(failure)), value => value), 5_000, timers, owner().late),
    sameAs(failure));
  const waiting = watch(mapped(pending(local("state"), never()), value => value), 5_000, timers, owner().late);
  await timers.tick(5_000);
  await assert.rejects(waiting, localTimeout("state"));
});

test("a window that ends says nothing about the work", async () => {
  const timers = fakeTimers();
  const waiting = waitUntil(never(), 1_000, timers, owner().late);
  await timers.tick(1_000);
  await assert.rejects(waiting, windowEnded);
});

test("a capped wait names the work only when its own limit is reached", async () => {
  // The cap, what is left of the caller's time, when the wait ends and how.
  for (const { cap, remaining, ends, how } of [
    { cap: INSPECT_TIMEOUT_MS, remaining: 60_000, ends: INSPECT_TIMEOUT_MS, how: localTimeout("state") },
    { cap: INSPECT_TIMEOUT_MS, remaining: INSPECT_TIMEOUT_MS, ends: INSPECT_TIMEOUT_MS, how: localTimeout("state") },
    { cap: INSPECT_TIMEOUT_MS, remaining: INSPECT_TIMEOUT_MS - 0.5, ends: INSPECT_TIMEOUT_MS - 0.5, how: windowEnded },
    { cap: INSPECT_TIMEOUT_MS, remaining: INSPECT_TIMEOUT_MS - 1, ends: INSPECT_TIMEOUT_MS - 1, how: windowEnded },
    { cap: Infinity, remaining: 60_000, ends: 60_000, how: windowEnded },
    { cap: 30_000, remaining: 12_000, ends: 12_000, how: windowEnded },
    { cap: Infinity, remaining: 1_000, ends: 1_000, how: windowEnded },
    { cap: INSPECT_TIMEOUT_MS, remaining: 0, ends: 0, how: windowEnded },
    { cap: INSPECT_TIMEOUT_MS, remaining: -1, ends: 0, how: windowEnded },
  ]) {
    const timers = fakeTimers();
    const waiting = joinUntil(pending(local("state"), never()), remaining, cap, timers, owner().late);
    const outcome = assert.rejects(waiting, how, `cap ${cap}, ${remaining} left`);
    if (ends > 0) {
      await timers.tick(ends - 1);
      assert.equal(timers.pending, 1, `cap ${cap}, ${remaining} left: not before ${ends}`);
    }
    await timers.tick(ends > 0 ? 1 : 0);
    await outcome;
  }
});

test("a watched wait and a window end at once with Stopped, and hand a later failure to the work's owner", async (t) => {
  const timers = fakeTimers();
  for (const start of [
    (work: Promise<never>, late: (error: unknown) => void, stop: AbortSignal) => watch(pending(local("marker"), work), 5_000, timers, late, stop),
    (work: Promise<never>, late: (error: unknown) => void, stop: AbortSignal) => waitUntil(work, 5_000, timers, late, stop),
  ]) {
    const work = owner(), attempt = new AbortController(), fail = held<never>(cleanupScope(t));
    const waiting = start(fail.promise, work.late, attempt.signal);
    attempt.abort();
    await assert.rejects(waiting, Stopped);
    assert.equal(timers.pending, 0);
    const late = new Error("late");
    fail.reject(late);
    assert.equal(await work.handed(), late);
  }
});

test("only local work that did not finish is a failure of its own; every other end of a wait is just that", () => {
  for (const ended of [new HostTimeout("agent"), new WindowEnded(), new Stopped()]) assert.equal(waitEnded(ended), true, ended.name);
  for (const failure of [new LocalTimeout("state"), new Error("EIO"), "text"]) assert.equal(waitEnded(failure), false, String(failure));
});

// The code tells one part from another whatever the message says.
test("a timeout carries a code of its own for each part of the work", () => {
  const hosts: Record<HostStep, string> = { agent: "HOST_TIMEOUT_AGENT", "access-status": "HOST_TIMEOUT_ACCESS_STATUS", config: "HOST_TIMEOUT_CONFIG",
    queue: "HOST_TIMEOUT_QUEUE", list: "HOST_TIMEOUT_LIST", providers: "HOST_TIMEOUT_PROVIDERS",
    subscription: "HOST_TIMEOUT_SUBSCRIPTION", history: "HOST_TIMEOUT_HISTORY", send: "HOST_TIMEOUT_SEND" };
  const locals: Record<LocalStep, string> = { settings: "LOCAL_TIMEOUT_SETTINGS", state: "LOCAL_TIMEOUT_STATE",
    observer: "LOCAL_TIMEOUT_OBSERVER", turn: "LOCAL_TIMEOUT_TURN", preparation: "LOCAL_TIMEOUT_PREPARATION",
    marker: "LOCAL_TIMEOUT_MARKER", receipt: "LOCAL_TIMEOUT_RECEIPT", result: "LOCAL_TIMEOUT_RESULT" };
  assert.deepEqual(Object.keys(hosts).map(step => new HostTimeout(step as HostStep).code), Object.values(hosts));
  assert.deepEqual(Object.keys(locals).map(step => new LocalTimeout(step as LocalStep).code), Object.values(locals));
});

test("a fractional timer waking early leaves the wait open until the original end", async (t) => {
  const timers = fakeTimers();
  const early = { ...timers, setTimeout: (callback: () => void, ms: number) =>
    timers.setTimeout(callback, Math.max(1, Math.floor(ms))) };
  const answer = held<string>(cleanupScope(t));
  const silent = held<string>(cleanupScope(t));
  const timeout = assert.rejects(waitUntil(silent.promise, 10.75, early, owner().late), windowEnded);
  const waiting = waitUntil(answer.promise, 10.75, early, owner().late);
  await timers.tick(10);
  answer.resolve("in time");
  assert.equal(await waiting, "in time");
  assert.equal(timers.pending, 1);
  await timers.tick(1);
  await timeout;
  silent.resolve("late");
  assert.equal(timers.pending, 0);
});

test("a pause between deciding the end and starting a read consumes its window", async () => {
  const timers = fakeTimers(100);
  const end = timers.now() + 1;
  timers.stepClock(2);
  await assert.rejects(readUntil(() => assert.fail("expired read"), end, timers, owner().late), windowEnded);
  assert.equal(timers.pending, 0);
});
