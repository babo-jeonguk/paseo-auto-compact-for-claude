// The one rule for work an owner tracks (tests/support/tracked.ts, Table W of
// the run's design): every work has one registration from its start to its
// end, and each failure has one route, the waiting caller or one note.
import assert from "node:assert/strict";
import { test } from "node:test";
import { held } from "../support/gate";
import { anInstanceOf, assertSame, sameAs } from "../support/same";
import { cleanupScope } from "../support/scope";
import { fakeTimers } from "../support/timers";
import { TimedOut, TrackedAfterRelease, trackedWorks, type TrackedNote } from "../support/tracked";

// An owner's tracked works on fake time; `notes` is what the owner was told.
function setup() {
  const clock = fakeTimers();
  const notes: TrackedNote[] = [];
  const works = trackedWorks({ note: failure => { notes.push(failure); }, clock });
  return { clock, notes, works };
}

// A work that ends when its signal aborts, as `wrap` makes the rejection from
// the reason: the abort honoured.
const honouring = (wrap: (reason: unknown) => unknown) => (signal: AbortSignal) =>
  new Promise<never>((_resolve, reject) => {
    signal.addEventListener("abort", () => { reject(wrap(signal.reason)); }, { once: true });
  });

test("W1, W12: a started work has a unique id and is open on the owner's route until a caller waits", (t) => {
  const { works } = setup();
  const step = held<void>(cleanupScope(t));
  const first = works.start("read", () => step.promise);
  const second = works.start("read", () => step.promise);
  assert.notEqual(first.id, second.id, "two works with the same name have their own ids");
  assertSame(works.open().map(({ id, name, route, abandoned }) => ({ id, name, route, abandoned })), [
    { id: first.id, name: "read", route: "owner", abandoned: false },
    { id: second.id, name: "read", route: "owner", abandoned: false }]);
  step.resolve();
});

test("W2, W3: a work that settles within its caller's wait is closed first, and its value or failure reaches the caller alone", async () => {
  const { clock, notes, works } = setup();
  const seen: unknown[] = [];
  const value = await works.start("read", async () => { seen.push(works.open().length); return "v"; }).wait({ ms: 1000, clock });
  assert.equal(value, "v");
  assert.deepEqual(works.open(), [], "closed before the caller got the value");
  const failure = new Error("read failed");
  const registration = works.start("read", async () => { throw failure; });
  await assert.rejects(registration.wait({ ms: 1000, clock }), sameAs(failure));
  assert.deepEqual(works.open(), []);
  assertSame(notes, [], "a failure the caller received is not also noted");
  assert.deepEqual(seen, [1]);
  assert.equal(clock.pending, 0);
});

test("W4, W6: at its limit the caller gets the give-up error, the work's signal is aborted with it, and the work honouring it is not noted", async () => {
  const { clock, notes, works } = setup();
  let signal: AbortSignal | undefined;
  const registration = works.start("poll", given => { signal = given; return honouring(reason => reason)(given); });
  const waiting = registration.wait({ ms: 1000, clock }).then(() => assert.fail("the wait ends at its limit"), (error: unknown) => error);
  await clock.tick(999);
  assert.equal(signal?.aborted, false);
  await clock.tick(1);
  const gaveUp = await waiting;
  assertSame(gaveUp, anInstanceOf(TimedOut, { what: "poll", ms: 1000 }));
  assert.equal(signal?.reason, gaveUp);
  await clock.tick(0);
  assert.deepEqual(works.open(), []);
  assertSame(notes, []);
  // An AbortError carrying the give-up as its cause honours it too.
  const wrapped = works.start("poll", honouring(reason => Object.assign(new Error("aborted", { cause: reason }), { code: "ABORT_ERR" })));
  const deadline = new TimedOut("the poll's own deadline", 50);
  const cut = assert.rejects(wrapped.wait({ ms: 50, clock, deadline }), sameAs(deadline));
  await clock.tick(50);
  await cut;
  await clock.tick(0);
  assertSame(notes, []);
});

test("W4: an abort of the caller's signal gives up with its reason, and the work stays open on the owner's route", async (t) => {
  const { clock, notes, works } = setup();
  const step = held<string>(cleanupScope(t));
  const controller = new AbortController();
  const reason = new Error("interrupted");
  const registration = works.start("stop", () => step.promise);
  const waiting = assert.rejects(registration.wait({ ms: 60_000, clock, signal: controller.signal }), sameAs(reason));
  controller.abort(reason);
  await waiting;
  assertSame(works.open().map(({ id, route, abandoned }) => ({ id, route, abandoned })),
    [{ id: registration.id, route: "owner", abandoned: true }]);
  // W5: it fulfils later and is closed with nothing reported.
  step.resolve("done");
  await clock.tick(0);
  assert.deepEqual(works.open(), []);
  assertSame(notes, []);
});

test("W7: a work given up on that later fails another way is closed, then noted once", async (t) => {
  const { clock, notes, works } = setup();
  const step = held<void>(cleanupScope(t));
  const registration = works.start("stop of daemon", () => step.promise);
  const cut = assert.rejects(registration.wait({ ms: 10, clock }), sameAs(anInstanceOf(TimedOut, { what: "stop of daemon" })));
  await clock.tick(10);
  await cut;
  const failure = new Error("the stop failed after its limit");
  const openAtNote: number[] = [];
  const counting = trackedWorks({ note: note => { openAtNote.push(counting.open().length); notes.push(note); }, clock });
  step.reject(failure);
  await clock.tick(0);
  assertSame(notes, [{ phase: "tracked", id: registration.id, name: "stop of daemon", error: failure }]);
  assert.deepEqual(works.open(), []);
  // The order is the owner's: closed first, then noted.
  const late = held<void>(cleanupScope(t));
  counting.track("model request r1", () => late.promise);
  late.reject(failure);
  await clock.tick(0);
  assert.deepEqual(openAtNote, [0]);
});

test("W6: a rejection carrying the give-up as its cause but with an output or input failure of its own is noted", async () => {
  const { clock, notes, works } = setup();
  const registration = works.start("adb shell",
    honouring(reason => Object.assign(new Error("cut"), { cause: reason, io: new Error("EPIPE") })));
  const cut = assert.rejects(registration.wait({ ms: 10, clock }), sameAs(anInstanceOf(TimedOut)));
  await clock.tick(10);
  await cut;
  await clock.tick(0);
  assert.equal(notes.length, 1);
  assert.equal(notes[0].id, registration.id);
});

test("W8: a joiner waits for the same work, gets only whether it succeeded, and at its own limit its TimedOut without changing the route", async (t) => {
  const { clock, notes, works } = setup();
  const step = held<void>(cleanupScope(t));
  const registration = works.start("exit of daemon", () => step.promise);
  const first = registration.join({ ms: 1000, clock });
  const second = registration.join({ ms: 1000, clock });
  const short = assert.rejects(registration.join({ ms: 5, clock }), sameAs(anInstanceOf(TimedOut, { what: "exit of daemon", ms: 5 })));
  await clock.tick(5);
  await short;
  assertSame(works.open().map(({ route, abandoned }) => ({ route, abandoned })), [{ route: "owner", abandoned: false }]);
  const failure = new Error("exit wait failed");
  step.reject(failure);
  assertSame(await first, { id: registration.id, ok: false });
  assertSame(await second, { id: registration.id, ok: false });
  assertSame(notes, [{ phase: "tracked", id: registration.id, name: "exit of daemon", error: failure }],
    "two joiners of a failing work: one report, to the owner");
});

test("W9, W10, W11: track before close is admitted; track after close is admitted and noted; start after close is admitted", async () => {
  const { clock, notes, works } = setup();
  await works.track("model request r1", async () => "answered").join({ ms: 10, clock });
  assertSame(notes, []);
  works.close();
  const late = works.track("plugin approval", async () => "clicked");
  assertSame(notes, [{ phase: "tracked", id: late.id, name: "plugin approval", error: anInstanceOf(TrackedAfterRelease, { id: late.id, what: "plugin approval" }) }]);
  assert.equal(await works.start("leak probe", async () => "refused").wait({ ms: 10, clock }), "refused");
  assert.equal(notes.length, 1);
});

test("W12, W-I3: a drain resolves with nothing open once the last work is closed, its failure already noted", async (t) => {
  const { clock, notes, works } = setup();
  const step = held<void>(cleanupScope(t));
  works.track("model request r2", () => step.promise);
  const failure = new Error("the handler failed");
  const draining = works.drain(1000);
  step.reject(failure);
  assertSame(await draining, []);
  assertSame(notes, [{ phase: "tracked", id: notes[0]?.id, name: "model request r2", error: failure }]);
  // A work started after the group went idle is open again, and a new drain waits for it.
  const next = held<void>(cleanupScope(t));
  const again = works.track("model request r3", () => next.promise);
  assertSame(works.open().map(({ id }) => id), [again.id]);
  const second = works.drain(1000);
  next.resolve();
  assertSame(await second, []);
  assert.equal(clock.pending, 0);
});

test("W12: a drain that reaches its limit gives what is still open, and notes nothing", async (t) => {
  const { clock, notes, works } = setup();
  const step = held<void>(cleanupScope(t));
  const hanging = works.track("plugin approval", () => step.promise);
  const draining = works.drain(500);
  await clock.tick(200);
  await clock.tick(300);
  assertSame((await draining).map(({ id, name, route, openMs }) => ({ id, name, route, openMs })),
    [{ id: hanging.id, name: "plugin approval", route: "owner", openMs: 500 }]);
  assertSame(notes, []);
});
