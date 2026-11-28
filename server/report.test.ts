import assert from "node:assert/strict";
import { test } from "node:test";
import { DaemonConnectionError } from "@getpaseo/client/internal/daemon-client";
import { DeadlineExceeded, Stopped } from "./deadline";
import { ObserverFileFault } from "./model";
import { pathOf } from "../tests/support/faults";
import { createReporter, REPORT_GRACE_MS, REPORT_REPEAT_MS, SubjectFailure, conversationSubject, operationSubject } from "./report";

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

test("a cause that recurs for one subject is logged once in each repeat window", () => {
  const { reporter: r, lines, advance } = reporter();
  // Each pass makes new error objects; the same cause is judged by what they say.
  const eacces = () => new Error("observer read failed", { cause: Object.assign(new Error("EACCES"), { code: "EACCES" }) });
  r.report("conversation a", eacces());
  r.report("conversation a", eacces());
  assert.equal(lines.length, 1, "the same cause again is not logged again");
  r.report("conversation b", eacces());
  assert.equal(lines.length, 2, "another subject's cause is its own");
  const changed = new Error("observer read failed", { cause: Object.assign(new Error("EIO"), { code: "EIO" }) });
  r.report("conversation a", changed);
  assert.equal(lines.length, 3, "a different cause is logged when it first appears");
  r.report("conversation a", new Stopped());
  r.report("conversation a", new DeadlineExceeded());
  r.report("conversation a", eacces());
  assert.equal(lines.length, 3, "within the window, a cause the subject already logged stays quiet, whatever came in between");
  advance(REPORT_REPEAT_MS - 1);
  r.report("conversation a", eacces());
  assert.equal(lines.length, 3);
  advance(1);
  r.report("conversation a", eacces());
  assert.equal(lines.length, 4, "once the window since it was last logged has passed, the cause is logged again");
  r.report("conversation a", eacces());
  assert.equal(lines.length, 4, "and a new window starts from that entry");
  assert.deepEqual(lines.map(line => line.subject),
    ["conversation a", "conversation b", "conversation a", "conversation a"]);
});

test("the repeat window is an hour", () => {
  assert.equal(REPORT_REPEAT_MS, 60 * 60_000);
});

test("the same cause met twice in one report is logged once", () => {
  const { reporter: r, lines } = reporter();
  r.report("tick", new AggregateError([new Error("EACCES: state.json"), new Error("EACCES: state.json")]));
  assert.equal(lines.length, 1);
});

test("the same fault on two files is two causes, so the second file's is logged when it first appears", () => {
  const { reporter: r, lines } = reporter();
  const unsafe = (path: string) => new ObserverFileFault("Unsafe observer receipt directory", path, { code: "not_a_directory" });
  r.report("cleanup", unsafe("/data/observers/a/receipts"));
  r.report("cleanup", unsafe("/data/observers/b/receipts"));
  r.report("cleanup", unsafe("/data/observers/a/receipts"));
  assert.deepEqual(lines.map(line => pathOf(line.error)), ["/data/observers/a/receipts", "/data/observers/b/receipts"]);
});

test("one failure handed to several callers is logged once in a window, under the first that reports it", () => {
  const { reporter: r, lines, advance } = reporter();
  // A pass that several callers joined rejects each of them with what it met.
  const failure = new Error("EACCES: listing");
  r.report("observation", failure);
  r.report("conversation a", failure);
  r.report("conversation a", new SubjectFailure("conversation b", failure));
  assert.deepEqual(lines, [{ subject: "observation", error: failure }]);
  advance(REPORT_REPEAT_MS);
  r.report("conversation a", failure);
  assert.deepEqual(lines.map(line => line.subject), ["observation", "conversation a"], "a window later it is a recurrence");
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

test("the Paseo client's lost connection and request timeout are the host not answering", () => {
  const { reporter: r, lines, advance } = reporter();
  r.report("tick", new DaemonConnectionError("Transport not connected", "DAEMON_CONNECTION_LOST"));
  advance(REPORT_GRACE_MS - 1);
  r.report("tick", new DaemonConnectionError("Timed out waiting for connection to send message", "DAEMON_REQUEST_TIMEOUT"));
  assert.deepEqual(lines, [], "a short outage is silent");
  advance(1);
  const lasting = new DaemonConnectionError("Transport not connected", "DAEMON_CONNECTION_LOST");
  r.report("tick", lasting);
  assert.deepEqual(lines, [{ subject: "tick", error: lasting }], "a lasting one is logged");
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
  const failure = new Error("EIO: rename"), removal = new Error("EACCES: rm");
  r.teardown(failure);
  r.report("operation x", failure);
  r.teardown(new AggregateError([failure, removal]));
  assert.deepEqual(lines.map(line => [line.subject, line.error]), [["shutdown", failure], ["shutdown", removal]]);
});

test("after shutdown began, separately issued failures that read alike are each logged", () => {
  const { reporter: r, lines } = reporter();
  r.dispose();
  const first = new Error("EIO: host refresh"), second = new Error("EIO: host refresh");
  r.report("conversation a auto-compact.session", first);
  r.report("conversation a auto-compact.session", second);
  assert.deepEqual(lines.map(line => line.error), [first, second]);
});

test("after shutdown began, a group is still taken apart by subject, so a stop inside it stays quiet", () => {
  const { reporter: r, lines } = reporter();
  r.dispose();
  const defect = new TypeError("bad read of b");
  r.report("observation", new AggregateError([new SubjectFailure(conversationSubject("a"), new Stopped()),
    new SubjectFailure(conversationSubject("b"), defect)]));
  assert.deepEqual(lines, [{ subject: "conversation b", error: defect }]);
});
