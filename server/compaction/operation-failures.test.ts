import assert from "node:assert/strict";
import { test } from "node:test";
import { HostTimeout, LocalTimeout, WindowEnded } from "../runtime/deadline";
import { Refusal } from "../state/model";
import { createOperationFailures } from "./operation-failures";
import { assertSame } from "../../tests/support/same";

// The failures of one running worker, and every report it makes, in order.
function fixture() {
  const reports: Array<{ id: string; error: unknown }> = [];
  const failures = createOperationFailures(() => true, (id, error) => { reports.push({ id, error }); });
  return { failures, reports };
}
const refusal = () => new Refusal("Conversation busy", "session_busy");

test("the first thrown failure that is not a wait's end is the cause, after the others are reported in order", () => {
  const { failures, reports } = fixture();
  const run = failures.attempt("a");
  const joined = new Error("met by the run's work"), sibling = new Error("thrown beside it");
  run.late(joined);
  // A thrown value may be undefined, which is still a failure.
  run.caught(new AggregateError([new HostTimeout("agent"), new AggregateError([undefined, sibling]), refusal()]))
    .conclude("report");
  assertSame(reports, [{ id: "a", error: sibling }, { id: "a", error: joined }, { id: "a", error: undefined }]);
});

test("a carried null is a failure, not the absence of one", () => {
  const { failures, reports } = fixture();
  failures.attempt("a").caught(null).conclude("carry");
  assertSame(reports, []);
  failures.stop();
  assertSame(reports, [{ id: "a", error: null }]);
});

test("a wait's end beside a refusal reaches the reporter only when the request does not end as refused", () => {
  for (const [route, reported] of [["report", true], ["refused", false]] as const) {
    const { failures, reports } = fixture();
    const refused = refusal(), ended = new HostTimeout("agent");
    const caught = failures.attempt("a").caught(new AggregateError([refused, ended]));
    assert.equal(caught.refusal, refused);
    caught.conclude(route);
    assertSame(reports, reported ? [{ id: "a", error: ended }] : []);
  }
});

test("a refusal the run's work meets late decides nothing and is not reported", () => {
  const { failures, reports } = fixture();
  const run = failures.attempt("a"), fault = new Error("host failed");
  run.late(refusal());
  const caught = run.caught(fault);
  assert.equal(caught.refusal, undefined);
  caught.conclude("report");
  run.end();
  assertSame(reports, [{ id: "a", error: fault }]);
});

test("among waits' ends alone the first thrown is the cause", () => {
  const unanswered = new HostTimeout("agent"), window = new WindowEnded();
  for (const thrown of [[unanswered, window], [window, unanswered]]) {
    const { failures, reports } = fixture();
    failures.attempt("a").caught(new AggregateError(thrown)).conclude("report");
    assertSame(reports, [{ id: "a", error: thrown[0] }]);
  }
});

test("a run that only ran out of its own time keeps the carried cause, and one the host did not answer replaces it", () => {
  const earlier = new Error("an earlier run's fault"), unanswered = new HostTimeout("agent");
  for (const [met, carried] of [[new WindowEnded(), earlier], [unanswered, unanswered]] as const) {
    const { failures, reports } = fixture();
    failures.attempt("a").caught(earlier).conclude("carry");
    failures.attempt("a").caught(met).conclude("carry");
    failures.stop();
    assertSame(reports, [{ id: "a", error: carried }]);
  }
});

test("after hand-over a later failure replaces only a wait's end, and each request keeps its own cause", () => {
  for (const [settled, unsettled] of [["expired", "forget"], ["forget", "expired"]] as const) {
    const { failures, reports } = fixture();
    const settling = failures.attempt("settled"), waiting = failures.attempt("waiting");
    const cause = new Error("the run's fault");
    settling.caught(cause).conclude("carry");
    waiting.caught(new HostTimeout("agent")).conclude("carry");
    const stuck = new LocalTimeout("state"), extra = new Error("one more"), found = new Error("the fault behind the wait");
    settling.late(stuck);
    waiting.late(stuck);
    settling.late(extra);
    waiting.late(found);
    const atOnce = [{ id: "settled", error: stuck }, { id: "waiting", error: stuck }, { id: "settled", error: extra }];
    assertSame(reports, atOnce);
    failures.terminalWriteReturned("settled", settled);
    failures.terminalWriteReturned("waiting", unsettled);
    const last = settled === "expired" ? { id: "settled", error: cause } : { id: "waiting", error: found };
    assertSame(reports, [...atOnce, last]);
    failures.stop();
    assertSame(reports, [...atOnce, last]);
  }
});

test("a local timeout that takes a wait's end's place leaves the expiry nothing to report", () => {
  const { failures, reports } = fixture();
  const run = failures.attempt("a"), stuck = new LocalTimeout("state");
  run.caught(new HostTimeout("agent")).conclude("carry");
  run.late(stuck);
  failures.terminalWriteReturned("a", "expired");
  assertSame(reports, [{ id: "a", error: stuck }]);
});

test("failures met while a refusal is written are reported in order as the run ends, and later ones at once", () => {
  const { failures, reports } = fixture();
  const run = failures.attempt("a");
  run.caught(refusal()).conclude("refused");
  const first = new Error("first"), second = new Error("second"), after = new Error("after the end");
  run.late(first);
  run.late(second);
  assertSame(reports, []);
  run.end();
  assertSame(reports, [{ id: "a", error: first }, { id: "a", error: second }]);
  // A later run of the same request does not take an ended run's failures.
  const next = failures.attempt("a");
  run.late(after);
  next.late(new Error("the next run's own"));
  assertSame(reports, [{ id: "a", error: first }, { id: "a", error: second }, { id: "a", error: after }]);
});
