import assert from "node:assert/strict";
import { test } from "node:test";
import { DeadlineExceeded, Stopped } from "./deadline";
import { createReporter, REPORT_GRACE_MS, SubjectFailure, conversationSubject, operationSubject } from "./report";

// A reporter on a clock the test moves, with every entry it logs.
function reporter() {
  let time = 0;
  const lines: { subject: string; error: unknown }[] = [];
  const reporter = createReporter((subject, error) => lines.push({ subject, error }), { now: () => time });
  return { reporter, lines, advance(ms: number) { time += ms; } };
}

test("a logged entry is the error itself, so its stack and cause are logged with it", () => {
  const { reporter: r, lines } = reporter();
  const cause = Object.assign(new Error("EACCES: permission denied, open 'ledger.json'"), { code: "EACCES" });
  const error = new Error("Claude observer file could not be read", { cause });
  r.report("conversation a", error);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].subject, "conversation a");
  assert.equal(lines[0].error, error, "the object, not its text");
  assert.equal(lines[0].error.cause, cause, "with its cause");
});

test("a cause that recurs for one subject is logged once, until it changes or the subject is cleared", () => {
  const { reporter: r, lines } = reporter();
  // Each pass makes new error objects; the same cause is judged by what they say.
  const eacces = () => new Error("observer read failed", { cause: Object.assign(new Error("EACCES"), { code: "EACCES" }) });
  r.report("conversation a", eacces());
  r.report("conversation a", eacces());
  assert.equal(lines.length, 1, "the same cause again is not logged again");
  r.report("conversation b", eacces());
  assert.equal(lines.length, 2, "another subject's cause is its own");
  const changed = new Error("observer read failed", { cause: Object.assign(new Error("EIO"), { code: "EIO" }) });
  r.report("conversation a", changed);
  assert.equal(lines.length, 3, "a changed cause is logged");
  r.report("conversation a", eacces());
  assert.equal(lines.length, 3, "a cause the subject already had since it last succeeded is not logged again");
  r.report("conversation a", new Stopped());
  r.report("conversation a", new DeadlineExceeded());
  r.report("conversation a", eacces());
  assert.equal(lines.length, 3, "a stop or an outage in between is no success");
  r.cleared("conversation a");
  r.report("conversation a", eacces());
  assert.equal(lines.length, 4, "after the subject succeeded, the cause is logged again");
  assert.deepEqual(lines.map(line => line.subject),
    ["conversation a", "conversation b", "conversation a", "conversation a"]);
});

test("each owner remembers its own causes, so one owner's success never clears another's", () => {
  const { reporter: r, lines } = reporter();
  const denied = () => new Error("EACCES: state.json");
  r.report("conversation a", denied(), "conversation a reservation");
  r.report("conversation a", new Error("EIO: ledger"), "conversation a observer");
  r.cleared("conversation a observer");
  r.report("conversation a", denied(), "conversation a reservation");
  assert.deepEqual(lines.map(line => [line.subject, String(line.error)]),
    [["conversation a", "Error: EACCES: state.json"], ["conversation a", "Error: EIO: ledger"]],
    "each entry names the conversation; a clean observer read is not the reservation succeeding");
  r.ended("conversation a");
  r.report("conversation a", denied(), "conversation a reservation");
  assert.equal(lines.length, 3, "an ended conversation forgets every owner under it");
});

test("a failure an owner hands over keeps that owner's memory until that owner's work succeeds", () => {
  const { reporter: r, lines } = reporter();
  const of = (agentId: string) => new SubjectFailure(conversationSubject(agentId), new Error(`EIO: folder of ${agentId}`));
  r.report("launch pruning", new AggregateError([of("a"), of("b")]));
  r.report("launch pruning", of("b"));
  r.report("launch pruning", new AggregateError([of("a"), of("b")]));
  assert.deepEqual(lines.map(line => line.subject), ["conversation a", "conversation b"],
    "a pass that has not succeeded in between logs nothing again, whichever conversations it met this time");
  r.report("list", of("b"));
  assert.equal(lines.length, 3, "another owner's work meeting the same cause logs it under its own request");
  r.cleared("launch pruning");
  r.report("launch pruning", of("b"));
  assert.equal(lines.length, 4, "a pass that succeeded clears what it handed over");
  r.ended("conversation b");
  r.report("list", of("b"));
  assert.equal(lines.length, 5, "an ended conversation is forgotten under every owner");
});

test("a failure that names the work it belongs to is remembered under that work, whoever hands it over", () => {
  const { reporter: r, lines } = reporter();
  const read = () => new SubjectFailure(conversationSubject("a"), new Error("EIO: ledger"), "conversation a read");
  r.report("observation", read());
  r.report("list", read());
  r.cleared("observation");
  r.report("observation", read());
  assert.deepEqual(lines.map(line => line.subject), ["conversation a"],
    "the read's failure is the read's: neither the pass nor the list that met it again logs it, and a pass succeeding clears nothing of it");
  r.cleared("conversation a read");
  r.report("list", read());
  assert.equal(lines.length, 2, "once a read of the conversation succeeded, the cause is logged again");
});

test("the same cause met twice in one report is logged once", () => {
  const { reporter: r, lines } = reporter();
  r.report("tick", new AggregateError([new Error("EACCES: state.json"), new Error("EACCES: state.json")]));
  assert.equal(lines.length, 1);
});

test("ending a subject forgets it and every subject under it", () => {
  const { reporter: r, lines } = reporter();
  const fault = () => new TypeError("broken");
  r.report("conversation a", fault());
  r.report("conversation a auto-compact.session", fault());
  r.report("conversation ab", fault());
  r.ended("conversation a");
  r.report("conversation a", fault());
  r.report("conversation a auto-compact.session", fault());
  r.report("conversation ab", fault());
  assert.deepEqual(lines.map(line => line.subject), ["conversation a", "conversation a auto-compact.session",
    "conversation ab", "conversation a", "conversation a auto-compact.session"],
    "an unrelated subject that only shares a prefix is not under it");
});

test("a group is logged cause by cause, each under the subject it belongs to", () => {
  const { reporter: r, lines } = reporter();
  const a = new Error("EIO: ledger of a"), b = new TypeError("bad observation of b"), page = new Error("listing page failed");
  r.report("observation", new AggregateError([
    new SubjectFailure(conversationSubject("a"), a),
    new AggregateError([new SubjectFailure(conversationSubject("b"), b), new Stopped()]),
    page,
  ]));
  assert.deepEqual(lines.map(line => [line.subject, line.error]),
    [["conversation a", a], ["conversation b", b], ["observation", page]]);
  assert.equal(operationSubject("x"), "operation x");
});

test("the host being unavailable is logged once it has stayed unavailable for the grace period", () => {
  const { reporter: r, lines, advance } = reporter();
  r.report("tick", new DeadlineExceeded());
  advance(REPORT_GRACE_MS - 1);
  r.report("tick", new Error("Daemon client closed"));
  assert.deepEqual(lines, [], "an outage shorter than the grace period is silent");
  r.hostAnswered();
  advance(REPORT_GRACE_MS);
  r.report("tick", new DeadlineExceeded());
  assert.deepEqual(lines, [], "a host answer starts the measure again");
  advance(REPORT_GRACE_MS);
  const lasting = new DeadlineExceeded();
  r.report("observation", lasting);
  assert.deepEqual(lines, [{ subject: "observation", error: lasting }], "a long outage is logged");
  advance(1);
  r.report("tick", new DeadlineExceeded());
  assert.equal(lines.length, 1, "once");
  r.hostAnswered();
  r.report("tick", new DeadlineExceeded());
  advance(REPORT_GRACE_MS);
  r.report("tick", new DeadlineExceeded());
  assert.equal(lines.length, 2, "a new outage after the host answered is logged again");
  assert.equal(REPORT_GRACE_MS, 30_000);
});

test("the plugin's own stop is never logged, and neither is the host closing at shutdown", () => {
  const { reporter: r, lines, advance } = reporter();
  r.report("tick", new Stopped());
  r.report("tick", new DeadlineExceeded());
  r.dispose();
  advance(REPORT_GRACE_MS);
  r.report("tick", new Error("Daemon client closed"));
  r.report("tick", new Stopped());
  r.teardown(new Error("Daemon client closed"));
  r.teardown(new Stopped());
  assert.deepEqual(lines, []);
});

test("after shutdown began, a defect of work already issued is logged once however many owners hand it over", () => {
  const { reporter: r, lines } = reporter();
  r.dispose();
  const failure = new Error("EIO: rename");
  r.teardown(failure);
  r.report("operation x", failure);
  r.teardown(new AggregateError([failure, new Error("EACCES: rm")]));
  assert.deepEqual(lines.map(line => [line.subject, (line.error as Error).message]),
    [["shutdown", "EIO: rename"], ["shutdown", "EACCES: rm"]]);
});

test("after shutdown began, a group is still taken apart by subject, so a stop inside it stays quiet", () => {
  const { reporter: r, lines } = reporter();
  r.dispose();
  const defect = new TypeError("bad read of b");
  r.report("observation", new AggregateError([new SubjectFailure(conversationSubject("a"), new Stopped()),
    new SubjectFailure(conversationSubject("b"), defect)]));
  assert.deepEqual(lines, [{ subject: "conversation b", error: defect }]);
});
