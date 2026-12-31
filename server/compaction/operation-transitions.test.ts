import assert from "node:assert/strict";
import { test } from "node:test";
import { OBSERVATION_MS, Stopped } from "../runtime/deadline";
import { createOperationTransitions, expiredUnsent, inspectionRecord, OwnershipExpired, pendingRetryAt, recoverOperations,
  retryDelay, type Ending } from "./operation-transitions";
import { Refusal, type AttemptEvidence, type OperationEvidence, type State, type StoredOperation } from "../state/model";
import { present } from "../../tests/support/present";
import { anInstanceOf, assertSame, sameAs } from "../../tests/support/same";

const SEND_BY = 10_000;
const native = { id: "native-op", launchId: "launch", generation: "generation", sessionId: "native-a", revision: 1 };
// Each call gives a record of its own, down to its evidence, so an expected one
// never changes with the draft.
const operation = (fields: Partial<StoredOperation> = {}): StoredOperation => structuredClone({
  id: "op", agentId: "a", revision: "rev", target: { sessionId: "native-a", activityKey: "activity" },
  kind: "manual", state: "requested", createdAt: 1, updatedAt: 1, result: null, inputFingerprint: "fingerprint",
  sendBy: SEND_BY, ...fields,
});
const finished = (fields: Partial<StoredOperation> = {}) => operation({ state: "failed",
  result: { code: "legacy_outcome", message: "from an earlier release" }, ...fields });
// The record with some of its fields left out, to compare the others.
const without = (record: StoredOperation, ...left: Array<keyof StoredOperation>) =>
  Object.fromEntries(Object.entries(structuredClone(record)).filter(([key]) => !left.some(name => name === key)));
const completed: Ending = { status: "completed", reason: "completed", detail: "the outcome's text" };
const unabandoned = new AbortController().signal;
const expiredFor = (id: string) => sameAs(anInstanceOf(OwnershipExpired, { operationId: id }));

// A draft with one neighbour beside the operation under test, and one worker's
// transitions on it. The clock steps on with each reading, so a decision that
// reads it twice gives its fields two times.
function draftOf(...operations: StoredOperation[]) {
  const neighbour = () => operation({ id: "neighbour", owner: "somebody", attempt: 3 });
  const state: State = { version: 1, disabled: [], jobs: [], operations: [neighbour(), ...operations] };
  const clock = { time: 1000, readings: 0 };
  const now = () => { clock.readings += 1; return clock.time + clock.readings - 1; };
  const at = (time: number) => { clock.time = time; clock.readings = 0; };
  const find = () => present(state.operations.find(entry => entry.id === "op"), "the operation");
  return { state, clock, at, now, find, transitions: createOperationTransitions(now),
    // The operation without its owner, a token only its worker knows.
    record: () => without(find(), "owner"),
    copy: () => structuredClone(state),
    othersUntouched: () => assert.deepEqual(state.operations.filter(entry => entry.id !== "op"), [neighbour()]) };
}
// The same, after its worker claimed the operation, with the clock at `time`.
function claimed(fields: Partial<StoredOperation> = {}, time = 1000) {
  const f = draftOf(operation(fields));
  f.transitions.claim(f.state, "op", undefined, held);
  f.at(time);
  return f;
}

// This worker can send whatever it claims.
const held = () => true;

// Changes the draft's record in every nested part: what a method gave stays as it was.
function assertDetached(given: StoredOperation, stored: StoredOperation) {
  const before = structuredClone(given);
  stored.target.sessionId = "changed";
  if (stored.evidence?.native) stored.evidence.native.launchId = "changed";
  if (stored.evidence) stored.evidence.turnId = "changed";
  if (stored.result) stored.result.code = "changed";
  assert.deepEqual(given, before);
}

test("recovery gives pending work its phase and no owner, and keeps everything else", () => {
  const unsent = operation({ id: "unsent", state: "dispatching", owner: "earlier", attempt: 2, nextAttemptAt: 5000, evidence: { native } });
  const sent = operation({ id: "sent", state: "dispatching", owner: "earlier", attempt: 1, evidence: { native, dispatchStartedAt: 0, turnId: "turn" } });
  const done = finished({ id: "done", owner: "earlier", evidence: { dispatchStartedAt: 5 } });
  const state: State = { version: 1, disabled: [], jobs: [], operations: structuredClone([unsent, sent, done]) };
  recoverOperations(state, 700);
  assert.deepEqual(state.operations, [
    { ...without(unsent, "owner"), state: "requested", updatedAt: 700 }, { ...without(sent, "owner"), state: "observing", updatedAt: 700 }, done]);
});

test("a claim leaves alone what is missing, finished or waiting for its retry", () => {
  for (const { name, operations, readings } of [
    { name: "missing", operations: [], readings: 0 },
    { name: "finished", operations: [finished()], readings: 0 },
    { name: "retry not due", operations: [operation({ nextAttemptAt: 1001, attempt: 1 })], readings: 1 },
    { name: "marked with a retry not due", operations: [operation({ nextAttemptAt: 1001, evidence: { dispatchStartedAt: 900 } })], readings: 1 },
  ]) {
    const f = draftOf(...operations), before = f.copy();
    assert.deepEqual(f.transitions.claim(f.state, "op", undefined, held), { kind: "none" }, name);
    assert.deepEqual(f.state, before, name);
    assert.equal(f.clock.readings, readings, name);
  }
});

test("a claim of unsent work takes it from any worker and counts the attempt", () => {
  for (const { name, fields, attempt } of [
    { name: "first attempt", fields: {}, attempt: 1 },
    { name: "held by an earlier worker", fields: { state: "dispatching", owner: "earlier", attempt: 1 }, attempt: 2 },
    { name: "retry due now", fields: { nextAttemptAt: 1000, attempt: 4 }, attempt: 5 },
    { name: "retry not due, but the send deadline has come", fields: { nextAttemptAt: 1001, sendBy: 1000 }, attempt: 1 },
  ] as Array<{ name: string; fields: Partial<StoredOperation>; attempt: number }>) {
    const automatic = { kind: "automatic", deliveryExpiresAt: 9000, reservationEndedAt: 500 } as const;
    const f = draftOf(operation({ ...automatic, ...fields }));
    const before = f.record();
    const claim = f.transitions.claim(f.state, "op", undefined, held);
    assert(claim.kind === "prepare", name);
    const { id, agentId, kind, revision, target, sendBy, deliveryExpiresAt, reservationEndedAt } = claim.request;
    assert.deepEqual({ id, agentId, kind, revision, target, sendBy, deliveryExpiresAt, reservationEndedAt },
      { id: "op", agentId: "a", ...automatic, revision: "rev", target: operation().target, sendBy: fields.sendBy ?? SEND_BY }, name);
    assert.deepEqual(f.record(), { ...before, state: "dispatching", attempt, updatedAt: 1000 }, name);
    assert.equal(f.clock.readings, 1, name);
    f.find().target.sessionId = "changed";
    assert.equal(claim.request.target.sessionId, "native-a", `${name}: the request is not the draft's own`);
    f.othersUntouched();
  }
});

test("a claim of marked work inspects it as stored", () => {
  const f = draftOf(operation({ state: "observing", owner: "earlier", attempt: 2, evidence: { native, dispatchStartedAt: 0 } }));
  const before = f.record();
  const claim = f.transitions.claim(f.state, "op", undefined, held);
  assert(claim.kind === "inspect");
  assert.deepEqual(claim.record, f.find());
  assert.deepEqual(f.record(), { ...before, updatedAt: 1000 });
  assert.equal(f.clock.readings, 1);
  assertDetached(claim.record, f.find());
});

test("a remembered ending is finished whatever the record's phase, and counts no attempt", () => {
  for (const { name, stored } of [
    { name: "unsent", stored: operation({ attempt: 2 }) },
    { name: "waiting for a retry", stored: operation({ attempt: 2, nextAttemptAt: 5000 }) },
    { name: "marked", stored: operation({ state: "observing", evidence: { dispatchStartedAt: 900 } }) },
  ]) {
    const f = draftOf(stored), before = f.record();
    assert.deepEqual(f.transitions.claim(f.state, "op", completed, held), { kind: "finish", ending: completed }, name);
    assert.deepEqual(f.record(), { ...before, updatedAt: 1000 }, name);
    assert.equal(typeof f.find().owner, "string", name);
  }
  const f = draftOf(finished()), before = f.copy();
  assert.deepEqual(f.transitions.claim(f.state, "op", "expired", held), { kind: "finish", ending: "expired" });
  assert.deepEqual(f.state, before, "a record already finished is not claimed");
  assert.equal(f.clock.readings, 0);
});

test("a retry is waited for only before it is due, before the deadline and without a remembered ending", () => {
  const waiting = operation({ nextAttemptAt: 2000 });
  assert.equal(pendingRetryAt(waiting, false, 1999), 2000);
  assert.equal(pendingRetryAt(waiting, false, 2000), null);
  assert.equal(pendingRetryAt(waiting, true, 1999), null);
  assert.equal(pendingRetryAt(operation({ nextAttemptAt: 2000, sendBy: 1999 }), false, 1999), null);
  assert.equal(pendingRetryAt(operation({ nextAttemptAt: 2000, sendBy: 1, evidence: { dispatchStartedAt: 0 } }), false, 1999), 2000,
    "marked work has its observation deadline");
  assert.equal(pendingRetryAt(operation(), false, 0), null);
  assert.equal(pendingRetryAt(operation({ nextAttemptAt: 0 }), false, -1), 0, "a retry due at 0 is a time too");
});

test("a worker whose operation another one claimed changes nothing", () => {
  const f = claimed();
  createOperationTransitions(f.now).claim(f.state, "op", undefined, held);
  const before = f.copy();
  assert.throws(() => f.transitions.checkpoint(f.state, "op", { boundary: true }), expiredFor("op"));
  assert.throws(() => f.transitions.mark(f.state, "op", {}, unabandoned), expiredFor("op"));
  assert.deepEqual(f.transitions.afterFault(f.state, "op", new Refusal("busy", "session_busy"), () => true), { kind: "not-classified" });
  assert.deepEqual(f.transitions.afterFault(f.state, "op", undefined, () => true), { kind: "not-classified" });
  assert.equal(f.transitions.finish(f.state, "op", completed), null);
  assert.deepEqual(f.state, before);
});

test("a missing or finished operation takes no evidence, marker or retry", () => {
  for (const f of [draftOf(), draftOf(finished())]) {
    const before = f.copy();
    assert.throws(() => f.transitions.checkpoint(f.state, "op", {}), expiredFor("op"));
    assert.throws(() => f.transitions.mark(f.state, "op", {}, unabandoned), expiredFor("op"));
    assert.deepEqual(f.transitions.afterFault(f.state, "op", undefined, () => true), { kind: "not-classified" });
    assert.deepEqual(f.state, before);
  }
});

// What an attempt brings can carry a marker's time only by mistake.
const withMarker = { boundary: true, dispatchStartedAt: 77 } as AttemptEvidence;
for (const { name, stored, incoming, evidence } of [
  { name: "no evidence yet", stored: undefined, incoming: { native }, evidence: { native, invalidated: false } },
  { name: "an unmarked record stays unmarked", stored: { native }, incoming: withMarker,
    evidence: { native, boundary: true, invalidated: false } },
  { name: "a marker keeps its own time, also 0", stored: { dispatchStartedAt: 0 }, incoming: withMarker,
    evidence: { boundary: true, dispatchStartedAt: 0, invalidated: false } },
  { name: "a withdrawn boundary takes its turn with it", stored: { dispatchStartedAt: 5, boundary: true, turnId: "turn" },
    incoming: { boundary: false }, evidence: { dispatchStartedAt: 5, boundary: false, invalidated: false } },
  { name: "a boundary withdrawn for another turn names that one", stored: { dispatchStartedAt: 5, boundary: true, turnId: "turn" },
    incoming: { boundary: false, turnId: "next" }, evidence: { dispatchStartedAt: 5, boundary: false, turnId: "next", invalidated: false } },
  { name: "stored invalidation stays", stored: { dispatchStartedAt: 5, invalidated: true }, incoming: { invalidated: false },
    evidence: { dispatchStartedAt: 5, invalidated: true } },
  { name: "new invalidation counts", stored: { dispatchStartedAt: 5, turnId: "turn" }, incoming: { invalidated: true },
    evidence: { dispatchStartedAt: 5, turnId: "turn", invalidated: true } },
] satisfies Array<{ name: string; stored: OperationEvidence | undefined; incoming: AttemptEvidence; evidence: OperationEvidence }>)
  test(`evidence of an attempt joins the stored evidence: ${name}`, () => {
    const f = claimed(stored && { evidence: stored }, 2000), before = f.record();
    const record = structuredClone(f.find());
    assert.deepEqual(inspectionRecord(record, incoming), { ...record, evidence });
    assert.deepEqual(record, f.find(), "the stored record is left as it is");
    f.transitions.checkpoint(f.state, "op", incoming);
    assert.deepEqual(f.record(), { ...before, evidence, updatedAt: 2000 });
    assert.equal(f.clock.readings, 1);
    f.othersUntouched();
  });

test("a record without an attempt's evidence is inspected as it is", () => {
  const stored = operation({ evidence: { boundary: true } });
  assert.equal(inspectionRecord(stored, undefined), stored);
});

test("evidence is taken before the send deadline, and after a marker at any time", () => {
  const early = claimed({}, SEND_BY - 1);
  early.transitions.checkpoint(early.state, "op", { boundary: true });
  assert.equal(early.find().evidence?.boundary, true);
  const late = claimed({}, SEND_BY), before = late.copy();
  assert.throws(() => late.transitions.checkpoint(late.state, "op", { boundary: true }), expiredFor("op"));
  assert.deepEqual(late.state, before);
  const marked = claimed({ evidence: { dispatchStartedAt: 5 } }, 5 + OBSERVATION_MS + 1);
  marked.transitions.checkpoint(marked.state, "op", { boundary: true });
  assert.equal(marked.find().evidence?.boundary, true);
});

test("a marker is stamped once, with the one time its transaction read", () => {
  const f = claimed({ nextAttemptAt: 900 }, SEND_BY - 1);
  const before = without(f.find(), "owner", "nextAttemptAt");
  assert.equal(f.transitions.mark(f.state, "op", { native, ...withMarker }, unabandoned), SEND_BY - 1 + OBSERVATION_MS);
  assert.deepEqual(f.record(), { ...before, state: "observing", updatedAt: SEND_BY - 1,
    evidence: { native, boundary: true, invalidated: false, dispatchStartedAt: SEND_BY - 1 } });
  assert.equal(f.clock.readings, 1);
  f.othersUntouched();
  const marked = f.copy();
  f.at(2000);
  assert.throws(() => f.transitions.mark(f.state, "op", {}, unabandoned), expiredFor("op"));
  assert.deepEqual(f.state, marked);
});

test("a marker is refused at the send deadline, and once the attempt was abandoned", () => {
  const late = claimed({}, SEND_BY), before = late.copy();
  assert.throws(() => late.transitions.mark(late.state, "op", {}, unabandoned), expiredFor("op"));
  assert.deepEqual(late.state, before);
  const abandoned = new AbortController();
  abandoned.abort();
  const f = claimed(), unmarked = f.copy();
  assert.throws(() => f.transitions.mark(f.state, "op", {}, abandoned.signal), sameAs(anInstanceOf(Stopped)));
  assert.deepEqual(f.state, unmarked);
  assert.equal(f.clock.readings, 0);
});

test("a fault after the marker is not the worker's to expire or retry", () => {
  const f = claimed({ evidence: { dispatchStartedAt: 0 } }, SEND_BY), before = f.copy();
  assert.deepEqual(f.transitions.afterFault(f.state, "op", new Refusal("busy", "session_busy"), () => true), { kind: "not-classified" });
  assert.deepEqual(f.state, before);
  assert.equal(f.clock.readings, 0);
});

test("a refusal comes before expiry, and expiry before a retry", () => {
  const refusal = new Refusal("busy", "session_busy");
  const f = claimed({}, SEND_BY), before = f.copy();
  assertSame({ ...f.transitions.afterFault(f.state, "op", refusal, () => true) }, { kind: "refused", refusal });
  assert.equal(f.clock.readings, 0);
  assert.deepEqual(f.transitions.afterFault(f.state, "op", undefined, () => true), { kind: "expired" });
  assert.deepEqual(f.state, before, "the ending is saved apart from the decision");
});

test("unsent work expires at its send deadline, or once its delivery window has passed", () => {
  assert.equal(expiredUnsent({ sendBy: 2000 }, 1999), false);
  assert.equal(expiredUnsent({ sendBy: 2000 }, 2000), true);
  assert.equal(expiredUnsent({ sendBy: 2000, deliveryExpiresAt: 1500 }, 1500), false);
  assert.equal(expiredUnsent({ sendBy: 2000, deliveryExpiresAt: 1500 }, 1501), true);
  assert.equal(expiredUnsent({}, 0), true, "a record without a send deadline has passed it");
  const inWindow = claimed({ deliveryExpiresAt: 1500 }, 1500);
  assert.equal(inWindow.transitions.afterFault(inWindow.state, "op", undefined, () => true).kind, "retry");
  const past = claimed({ deliveryExpiresAt: 1500 }, 1501);
  assert.equal(past.transitions.afterFault(past.state, "op", undefined, () => true).kind, "expired");
});

test("a fault before the marker gives the request back for a retry, never past the send deadline", () => {
  for (const { attempt, time, due } of [
    { attempt: 0, time: 1000, due: 1000 + retryDelay("op", 1) },
    { attempt: 1, time: 1000, due: 1000 + retryDelay("op", 2) },
    { attempt: 0, time: SEND_BY - 500, due: SEND_BY },
  ]) {
    const f = claimed({ attempt, evidence: { native } }, time), before = f.record();
    assert.deepEqual(f.transitions.afterFault(f.state, "op", undefined, () => true), { kind: "retry", at: due });
    assert.deepEqual(f.find(), { ...before, state: "requested", nextAttemptAt: due, updatedAt: time });
    assert.equal(f.clock.readings, 1);
    f.othersUntouched();
  }
});

for (const { ending, marked, state, code, reason } of [
  { ending: completed, marked: true, state: "succeeded", code: "completed", reason: "completed" },
  { ending: { status: "unknown", reason: "unconfirmed", detail: "the outcome's text" }, marked: true, state: "unknown", code: "unknown", reason: "unconfirmed" },
  { ending: { status: "failed", reason: "conversation_busy", detail: "the outcome's text" }, marked: false, state: "failed", code: "failed_before_dispatch", reason: "conversation_busy" },
  { ending: { status: "failed", reason: "conversation_busy", detail: "the outcome's text" }, marked: true, state: "failed", code: "failed_after_dispatch", reason: "conversation_busy" },
  { ending: "expired", marked: false, state: "expired", code: "expired_before_dispatch", reason: "expired" },
] satisfies Array<{ ending: Ending; marked: boolean; state: string; code: string; reason: string }>)
  test(`a held operation finishes as ${code}`, () => {
    const f = claimed({ nextAttemptAt: 900, evidence: marked ? { native, dispatchStartedAt: 0 } : { native } }, 2000);
    const before = without(f.find(), "owner", "result");
    const record = present(f.transitions.finish(f.state, "op", ending), "the finished record");
    const { result } = record;
    assert.deepEqual({ code: result?.code, reason: result?.reason }, { code, reason });
    if (ending !== "expired") assert.equal(result?.message, ending.detail);
    assert.deepEqual(without(record, "result"), { ...before, state, updatedAt: 2000 });
    assert.deepEqual(f.find(), record);
    assert.equal(f.clock.readings, 1);
    f.othersUntouched();
    assertDetached(record, f.find());
  });

test("an operation already finished keeps its own result", () => {
  const f = draftOf(finished()), before = f.copy();
  const record = present(f.transitions.finish(f.state, "op", completed), "the finished record");
  assert.deepEqual(record, finished());
  assert.deepEqual(f.state, before);
  assert.equal(f.clock.readings, 0);
  assertDetached(record, f.find());
});

test("a missing operation, or pending work nobody claimed, has nothing to finish", () => {
  for (const f of [draftOf(), draftOf(operation())]) {
    const before = f.copy();
    assert.equal(f.transitions.finish(f.state, "op", completed), null);
    assert.deepEqual(f.state, before);
    assert.equal(f.clock.readings, 0);
  }
});
