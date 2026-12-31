import assert from "node:assert/strict";
import { test } from "node:test";
import { DaemonConnectionError } from "@getpaseo/client/internal/daemon-client";
import { HostTimeout, LocalTimeout, Stopped, WindowEnded } from "./deadline";
import { ObserverFileFault } from "../state/model";
import { assertSame } from "../../tests/support/same";
import { AccountDenied, createReporter, REPORT_GRACE_MS, REPORT_REPEAT_MS, SubjectFailure, conversationSubject, operationSubject } from "./report";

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
  assertSame(lines, [{ subject: "conversation a", error }], "the object, not its text");
  assert.equal(error.cause, cause, "with its cause");
});

// One report is one decision: whether an outage has lasted the grace period
// is judged at the time that report read, so a clock that moves on every read
// cannot make the outage's first failure look as if it had lasted.
test("a host outage is measured from the one time each report reads", () => {
  let time = 0;
  const lines: unknown[] = [];
  const r = createReporter((_subject, error) => lines.push(error), { now: () => time++, graceMs: 1 });
  r.report("tick", new HostTimeout("agent"));
  assertSame(lines, [], "the outage's first failure has lasted no time at all");
  const lasting = new HostTimeout("agent");
  r.report("tick", lasting);
  assertSame(lines, [lasting], "the next report, a moment later, finds it lasted the grace period");
});

test("a cause that recurs for one subject is logged once in each repeat window", () => {
  const { reporter: r, lines, advance } = reporter();
  // Each pass makes new error objects; the same cause is judged by what they say.
  const eacces = () => new Error("observer read failed", { cause: Object.assign(new Error("EACCES"), { code: "EACCES" }) });
  const first = eacces();
  r.report("conversation a", first);
  r.report("conversation a", eacces());
  assertSame(lines, [{ subject: "conversation a", error: first }], "the same cause again is not logged again");
  const other = eacces();
  r.report("conversation b", other);
  const changed = new Error("observer read failed", { cause: Object.assign(new Error("EIO"), { code: "EIO" }) });
  r.report("conversation a", changed);
  const logged = [{ subject: "conversation a", error: first }, { subject: "conversation b", error: other },
    { subject: "conversation a", error: changed }];
  assertSame(lines, logged, "another subject's cause is its own, and a different cause is logged when it first appears");
  r.report("conversation a", new Stopped());
  r.report("conversation a", new HostTimeout("agent"));
  r.report("conversation a", eacces());
  assertSame(lines, logged, "within the window, a cause the subject already logged stays quiet, whatever came in between");
  advance(REPORT_REPEAT_MS - 1);
  r.report("conversation a", eacces());
  assertSame(lines, logged);
  advance(1);
  const again = eacces();
  r.report("conversation a", again);
  r.report("conversation a", eacces());
  assertSame(lines, [...logged, { subject: "conversation a", error: again }],
    "once the window since it was last logged has passed, the cause is logged again, and a new window starts from that entry");
});

test("a thrown value that is not an error is judged by its own text, null and undefined included", () => {
  const { reporter: r, lines } = reporter();
  r.report("settings", undefined);
  r.report("settings", null);
  r.report("settings", "");
  r.report("settings", undefined);
  assertSame(lines, [{ subject: "settings", error: undefined }, { subject: "settings", error: null },
    { subject: "settings", error: "" }], "each is its own cause, and the same one again is not logged again");
});

test("the repeat window is an hour", () => {
  assert.equal(REPORT_REPEAT_MS, 60 * 60_000);
});

test("the same cause met twice in one report is logged once", () => {
  const { reporter: r, lines } = reporter();
  const first = new Error("EACCES: state.json");
  r.report("tick", new AggregateError([first, new Error("EACCES: state.json")]));
  assertSame(lines, [{ subject: "tick", error: first }]);
});

test("the same fault on two files is two causes, so the second file's is logged when it first appears", () => {
  const { reporter: r, lines } = reporter();
  const unsafe = (path: string) => new ObserverFileFault("Unsafe observer receipt directory", path, { code: "not_a_directory" });
  const a = unsafe("/data/observers/a/receipts"), b = unsafe("/data/observers/b/receipts");
  r.report("cleanup", a);
  r.report("cleanup", b);
  r.report("cleanup", unsafe("/data/observers/a/receipts"));
  assertSame(lines, [{ subject: "cleanup", error: a }, { subject: "cleanup", error: b }]);
});

test("one failure handed to several callers is logged once in a window, under the first that reports it", () => {
  const { reporter: r, lines, advance } = reporter();
  // A pass that several callers joined rejects each of them with what it met.
  const failure = new Error("EACCES: listing");
  r.report("observation", failure);
  r.report("conversation a", failure);
  r.report("conversation a", new SubjectFailure("conversation b", failure));
  assertSame(lines, [{ subject: "observation", error: failure }]);
  advance(REPORT_REPEAT_MS);
  r.report("conversation a", failure);
  assertSame(lines, [{ subject: "observation", error: failure }, { subject: "conversation a", error: failure }],
    "a window later it is a recurrence");
});

test("a group is logged cause by cause, each under the subject it belongs to", () => {
  const { reporter: r, lines } = reporter();
  const a = new Error("EIO: ledger of a"), b = new TypeError("bad observation of b"), page = new Error("listing page failed");
  r.report("observation", new AggregateError([
    new SubjectFailure(conversationSubject("a"), a),
    new AggregateError([new SubjectFailure(conversationSubject("b"), b), new Stopped()]),
    page,
  ]));
  assertSame(lines, [{ subject: "conversation a", error: a }, { subject: "conversation b", error: b },
    { subject: "observation", error: page }]);
  assert.equal(operationSubject("x"), "operation x");
});

test("a refused account is never logged, and what failed beside it is, once", () => {
  const { reporter: r, lines } = reporter();
  const broken = new Error("EIO"), refusal = Object.assign(new Error("denied"), { code: "access_denied" });
  const group = () => new AggregateError([new AccountDenied(refusal), broken, new SubjectFailure("conversation a", broken)]);
  r.report("status", new AccountDenied(refusal));
  r.report("status", group());
  assertSame(lines, [{ subject: "status", error: broken }]);
  r.dispose();
  const later = new Error("EACCES");
  r.report("status", group());
  r.teardown(new AggregateError([new AccountDenied(), later]));
  assertSame(lines, [{ subject: "status", error: broken }, { subject: "shutdown", error: later }], "nor after shutdown began");
  // Only the connection says so: the same code on another error is a fault.
  const { reporter: other, lines: logged } = reporter();
  other.report("status", refusal);
  assertSame(logged, [{ subject: "status", error: refusal }]);
});

test("the host being unavailable is logged once it has stayed unavailable for the grace period", () => {
  const { reporter: r, lines, advance } = reporter();
  r.report("tick", new HostTimeout("agent"));
  advance(REPORT_GRACE_MS - 1);
  r.report("tick", new Error("Daemon client closed"));
  assertSame(lines, [], "an outage shorter than the grace period is silent");
  r.hostAnswered();
  advance(REPORT_GRACE_MS);
  r.report("tick", new HostTimeout("agent"));
  assertSame(lines, [], "a host answer starts the measure again");
  advance(REPORT_GRACE_MS);
  const lasting = new HostTimeout("agent");
  r.report("observation", lasting);
  assertSame(lines, [{ subject: "observation", error: lasting }], "a long outage is logged");
  advance(1);
  r.report("tick", new HostTimeout("agent"));
  assertSame(lines, [{ subject: "observation", error: lasting }], "once");
  r.hostAnswered();
  r.report("tick", new HostTimeout("agent"));
  advance(REPORT_GRACE_MS);
  const next = new HostTimeout("agent");
  r.report("tick", next);
  assertSame(lines, [{ subject: "observation", error: lasting }, { subject: "tick", error: next }],
    "a new outage after the host answered is logged again");
  assert.equal(REPORT_GRACE_MS, 30_000);
});

test("the Paseo client's lost connection and request timeout are the host not answering", () => {
  const { reporter: r, lines, advance } = reporter();
  r.report("tick", new DaemonConnectionError("Transport not connected", "DAEMON_CONNECTION_LOST"));
  advance(REPORT_GRACE_MS - 1);
  r.report("tick", new DaemonConnectionError("Timed out waiting for connection to send message", "DAEMON_REQUEST_TIMEOUT"));
  assertSame(lines, [], "a short outage is silent");
  advance(1);
  const lasting = new DaemonConnectionError("Transport not connected", "DAEMON_CONNECTION_LOST");
  r.report("tick", lasting);
  assertSame(lines, [{ subject: "tick", error: lasting }], "a lasting one is logged");
});

test("the plugin's own stop is never logged, and neither is the host closing at shutdown", () => {
  const { reporter: r, lines, advance } = reporter();
  r.report("tick", new Stopped());
  r.report("tick", new HostTimeout("agent"));
  r.dispose();
  advance(REPORT_GRACE_MS);
  r.report("tick", new Error("Daemon client closed"));
  r.report("tick", new Stopped());
  r.teardown(new Error("Daemon client closed"));
  r.teardown(new Stopped());
  assertSame(lines, []);
});

test("after shutdown began, a defect of work already issued is logged once however many owners hand it over", () => {
  const { reporter: r, lines } = reporter();
  r.dispose();
  const failure = new Error("EIO: rename"), removal = new Error("EACCES: rm");
  r.teardown(failure);
  r.report("operation x", failure);
  r.teardown(new AggregateError([failure, removal]));
  assertSame(lines, [{ subject: "shutdown", error: failure }, { subject: "shutdown", error: removal }]);
});

test("after shutdown began, separately issued failures that read alike are each logged", () => {
  const { reporter: r, lines } = reporter();
  r.dispose();
  const first = new Error("EIO: host refresh"), second = new Error("EIO: host refresh");
  r.report("conversation a auto-compact.session", first);
  r.report("conversation a auto-compact.session", second);
  assertSame(lines, [{ subject: "conversation a auto-compact.session", error: first },
    { subject: "conversation a auto-compact.session", error: second }]);
});

test("after shutdown began, a group is still taken apart by subject, so a stop inside it stays quiet", () => {
  const { reporter: r, lines } = reporter();
  r.dispose();
  const defect = new TypeError("bad read of b");
  r.report("observation", new AggregateError([new SubjectFailure(conversationSubject("a"), new Stopped()),
    new SubjectFailure(conversationSubject("b"), defect)]));
  assertSame(lines, [{ subject: "conversation b", error: defect }]);
});

test("local work that did not finish in time is logged at once and is no part of a host outage", () => {
  const { reporter: r, lines, advance } = reporter();
  const settings = new LocalTimeout("settings"), marker = new LocalTimeout("marker"), outage = new HostTimeout("agent");
  r.report("tick", settings);
  assertSame(lines, [{ subject: "tick", error: settings }], "logged at once");
  advance(REPORT_GRACE_MS - 1);
  r.report("observation", new HostTimeout("list"));
  advance(1);
  r.report("observation", new HostTimeout("list"));
  assertSame(lines, [{ subject: "tick", error: settings }], "the outage is measured from the host's own first failure");
  // Met during the outage, it neither joins nor restarts it.
  r.report("operation a", marker);
  advance(REPORT_GRACE_MS - 1);
  r.report("observation", outage);
  assertSame(lines, [{ subject: "tick", error: settings }, { subject: "operation a", error: marker }, { subject: "observation", error: outage }]);
});

test("a host that answers does not hide local work that did not finish in time", () => {
  const { reporter: r, lines } = reporter();
  const state = new LocalTimeout("state");
  r.hostAnswered();
  r.report("operation a", state);
  r.hostAnswered();
  assertSame(lines, [{ subject: "operation a", error: state }]);
});

test("a recurring local timeout is logged once an hour for each part of the work", () => {
  const { reporter: r, lines, advance } = reporter();
  const first = new LocalTimeout("settings"), other = new LocalTimeout("state"), again = new LocalTimeout("settings");
  r.report("tick", first);
  r.report("tick", new LocalTimeout("settings"));
  r.report("tick", other);
  advance(REPORT_REPEAT_MS);
  r.report("tick", again);
  assertSame(lines.map(line => line.error), [first, other, again]);
});

test("after shutdown began a local timeout is still logged, and the host not answering is not", () => {
  const { reporter: r, lines } = reporter();
  const state = new LocalTimeout("state");
  r.dispose();
  r.report("operation a", new HostTimeout("agent"));
  r.report("operation a", state);
  assertSame(lines, [{ subject: "operation a", error: state }]);
});

test("a caller that ran out of time is never logged and opens no outage", () => {
  const { reporter: r, lines, advance } = reporter();
  r.report("list", new WindowEnded());
  advance(REPORT_GRACE_MS);
  r.report("list", new WindowEnded());
  r.report("tick", new HostTimeout("agent"));
  r.teardown(new WindowEnded());
  assertSame(lines, []);
});
