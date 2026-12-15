import assert from "node:assert/strict";
import { test } from "node:test";
import { canUndoSkip, commandFailureText, commandNotice, commandRefusalText, compactCompletionNotice, compactOutcomeNotice,
  compactReasonText, compactReplyOutcome, controlsModel, outcomeText, sessionPresentation, pendingPresentation, sessionKey,
  INPUT_IDLE_GRACE_MS } from "../client/session-state.ts";
import { countdownTickDelay, STATUS_FRESH_MS } from "../client/cadence.ts";
import { DEFAULT_SETTINGS } from "../shared/settings.ts";
import { BLOCKED_REASONS, COMMAND_REFUSALS, COMPACT_REASONS, compactRpc, operationRowStatus, RowSchema } from "../shared/rpc.ts";

const now = 1_000_000;
const row = {
  agentId: "a", title: "Example", workspace: "/work", provider: "claude",
  tokens: 245000, revision: "rev", enabled: true,
  status: "scheduled", dueAt: now + 4 * 60000, detail: "",
};
const present = (changes = {}, settings = DEFAULT_SETTINGS, at = now) =>
  sessionPresentation({ ...row, ...changes }, settings, at);

test("countdowns require a future eligible reservation and known sufficient context", () => {
  assert.equal(present().label, "Compact in 4m");
  assert.equal(present({ dueAt: now + 20001 }).label, "Compact in 21s");
  assert.equal(present({ dueAt: now + 60000 }).label, "Compact in 60s");
  assert.equal(present({ dueAt: now }).label, "Compact on");
  assert.equal(present({ dueAt: null }).label, "Compact on");
  for (const tokens of [null, 100]) {
    const view = present({ tokens });
    assert.equal(view.label, "Compact on");
    assert.doesNotMatch(view.description, /will run|Scheduled at|TTL|Cache /);
  }
  assert.match(present({ tokens: 100 }, { ...DEFAULT_SETTINGS, threshold: 400000 }).description, /400k/);
  assert.equal(present({ tokens: 400000 }, { ...DEFAULT_SETTINGS, threshold: 400000 }).label, "Compact in 4m");
});

test("past cancellation, expiry, skip and success return to on without claiming a new reservation", () => {
  for (const status of ["skipped", "expired", "completed"]) {
    const view = present({ status });
    assert.equal(view.label, "Compact on");
    assert.match(view.description, /next reply/);
  }
  assert.match(present({ status: "skipped", undoSkip: { id: "skip", dueAt: now + 60000 } }).description, /Undo skip/);
});

test("running remains visible when automation is off; off explains the correct scope", () => {
  const off = { ...DEFAULT_SETTINGS, enabled: false };
  assert.equal(present({}, off).label, "Compact off");
  assert.match(present({}, off).description, /Settings/);
  assert.match(present({}, { ...DEFAULT_SETTINGS, disabledProviders: ["claude"] }).description, /provider/);
  assert.match(present({ enabled: false }).description, /conversation/);
  assert.equal(present({ enabled: false, status: "running" }, off).label, "Compacting…");
  assert.notDeepEqual(sessionKey("host-a", "a"), sessionKey("host-b", "a"));
  assert.notDeepEqual(sessionKey("host-a", "a"), sessionKey("host-a", "b"));
});

test("actionable failures share one label but preserve their distinct next steps", () => {
  for (const [changes, explanation] of [
    [{ status: "failed" }, /failed/],
    [{ status: "unknown" }, /could not be confirmed/],
    [{ status: "blocked", blockedReason: "settings_unreadable" }, /Settings/],
    [{ status: "blocked", blockedReason: "observer_missing" }, /Reopen.*load/],
    [{ status: "blocked", blockedReason: "observer_fault" }, /can.t read this session.s activity.*Reopen.*plugin log/],
    [{ status: "blocked", blockedReason: "idle_delay_exceeds_cache" }, /shorter delay/],
  ]) {
    assert.equal(present(changes).label, "Check compact");
    assert.match(present(changes).description, explanation);
  }
});

test("a starting or briefly unreadable observer is waited for, never a reason to reopen", () => {
  for (const blockedReason of ["observer_starting", "observer_unreadable"]) {
    const view = present({ status: "blocked", blockedReason });
    assert.equal(view.label, "Compact on");
    assert.doesNotMatch(view.description, /reopen/i);
    assert.match(view.description, /wait/i);
  }
});

test("the reason code alone chooses the presentation; the server's wording never does", () => {
  for (const blockedReason of BLOCKED_REASONS) {
    const plain = present({ status: "blocked", blockedReason, detail: "" });
    for (const detail of ["Settings unreadable", "Claude observer unavailable", "Idle delay exceeds the cache window",
      "Waiting for connection after launch"])
      assert.deepEqual(present({ status: "blocked", blockedReason, detail }), plain, `${blockedReason}: ${detail}`);
  }
  // An older server sends no code: the generic text, whatever the detail says.
  const generic = present({ status: "blocked", detail: "" });
  assert.match(generic.description, /next reply/);
  for (const detail of ["Settings unreadable", "Claude observer unavailable", "Idle delay exceeds the cache window"])
    assert.deepEqual(present({ status: "blocked", detail }), generic);
  assert.equal(RowSchema.parse({ ...row, status: "blocked", detail: "Claude observer unavailable" }).blockedReason, undefined);
});

test("normal waiting remains on and a persistent pending-input mismatch needs attention", () => {
  for (const blockedReason of ["waiting_for_turn", "context_usage_unknown", "cache_window_passed", "waiting_for_reply",
    "claude_working", "policy_changed", undefined])
    assert.equal(present({ status: "blocked", blockedReason }).label, "Compact on");
  assert.match(present({ status: "busy", busyReason: "permission" }).description, /permission/);
  assert.match(present({ status: "busy", busyReason: "input" }).description, /pending input/);
  assert.equal(present({ status: "busy", busyReason: "input", inputIdleSince: now - INPUT_IDLE_GRACE_MS + 1 }).label, "Compact on");
  const stuck = present({ status: "busy", busyReason: "input", inputIdleSince: now - INPUT_IDLE_GRACE_MS });
  assert.equal(stuck.label, "Check compact");
  assert.match(stuck.description, /if no work is pending/);
  assert.equal(present({ status: "busy", busyReason: "reply", inputIdleSince: null }).label, "Compact on");
});

test("brief reads and mutations use loading, never an old countdown or a sixth label", () => {
  assert.deepEqual(pendingPresentation(null, 0), { presentation: null, loading: true });
  const refreshing = pendingPresentation(present(), STATUS_FRESH_MS - 1);
  assert.equal(refreshing.presentation.label, "Compact on");
  assert.equal(refreshing.loading, true);
  const unavailable = pendingPresentation(present(), STATUS_FRESH_MS);
  assert.equal(unavailable.presentation.label, "Check compact");
  assert.equal(unavailable.loading, false);
  const updating = pendingPresentation(present(), STATUS_FRESH_MS, true);
  assert.equal(updating.presentation.label, "Compact on");
  assert.equal(updating.loading, true);
  const disabled = present({ enabled: false });
  assert.equal(pendingPresentation(disabled, 0).presentation.label, "Compact off");
});

test("undo requires a current explicit skip before its original deadline", () => {
  const skipped = { ...row, status: "skipped", dueAt: null,
    undoSkip: { id: "skip-id", dueAt: now + 60000 } };
  assert.equal(canUndoSkip(skipped, now), true);
  assert.equal(canUndoSkip(skipped, now + 60000), false);
  assert.equal(canUndoSkip({ ...skipped, undoSkip: null }, now), false);
  assert.equal(canUndoSkip({ ...skipped, revision: null }, now), false);
  for (const status of ["scheduled", "busy", "running", "completed", "failed", "unknown", "expired"])
    assert.equal(canUndoSkip({ ...skipped, status }, now), false, status);
});


// Every text below is the client's own copy, chosen by a code. A test pins
// which code chooses which text and that the server's wording never does; it
// pins exact wording only where another suite reads it.
const distinct = (texts, what) => assert.equal(new Set(texts).size, texts.length, `${what}: ${texts.join(" | ")}`);
const BEFORE_SENDING = ["conversation_changed", "conversation_busy", "conversation_unavailable", "settings_unreadable",
  "resume_required", "observer_unreadable", "observer_fault", "automation_changed"];

test("each presentation names its kind, and the pill is computed from the row, never from the label", () => {
  const countdown = (dueIn) => present({ dueAt: now + dueIn });
  for (const [dueIn, pill] of [[55 * 60000, "Compact 55m"], [59000, "Compact 59s"], [60 * 60000, "Compact 60m"],
    [61 * 60000, "Compact 1h"], [119 * 60000, "Compact 1h"], [120 * 60000, "Compact 2h"], [1440 * 60000, "Compact 24h"]]) {
    assert.equal(countdown(dueIn).kind, "countdown", String(dueIn));
    assert.equal(countdown(dueIn).pill, pill, String(dueIn));
  }
  for (const [changes, settings, kind] of [
    [{}, { ...DEFAULT_SETTINGS, enabled: false }, "off"],
    [{ enabled: false }, DEFAULT_SETTINGS, "off"],
    [{ status: "running" }, DEFAULT_SETTINGS, "compacting"],
    [{ dueAt: null }, DEFAULT_SETTINGS, "on"],
    [{ status: "failed" }, DEFAULT_SETTINGS, "check"],
  ]) {
    const view = present(changes, settings);
    assert.equal(view.kind, kind, JSON.stringify(changes));
    assert.equal(view.pill, kind === "check" ? "Needs check" : view.label, JSON.stringify(changes));
  }
  // A countdown that may be stale is not shown while the status refreshes,
  // whatever its label says; the kind alone decides.
  for (const previous of [present(), { ...present(), label: "Compact soon" }]) {
    const refreshing = pendingPresentation(previous, 0).presentation;
    assert.deepEqual([refreshing.kind, refreshing.label, refreshing.pill], ["on", "Compact on", "Compact on"]);
  }
  const off = pendingPresentation(present({ enabled: false }), 0).presentation;
  assert.deepEqual([off.kind, off.pill], ["off", "Compact off"]);
  const stale = pendingPresentation(present(), STATUS_FRESH_MS).presentation;
  assert.deepEqual([stale.kind, stale.pill], ["check", "Needs check"]);
});

test("every blocked reason gives its own guidance: calm while it clears by itself, a check where the user acts", () => {
  const waiting = ["claude_working", "waiting_for_reply", "waiting_for_turn", "observer_starting", "observer_unreadable",
    "context_usage_unknown", "policy_changed", "cache_window_passed"];
  const actionable = ["settings_unreadable", "observer_missing", "observer_fault", "idle_delay_exceeds_cache",
    "resume_required"];
  assert.deepEqual([...waiting, ...actionable].sort(), [...BLOCKED_REASONS].sort());
  for (const blockedReason of waiting) assert.equal(present({ status: "blocked", blockedReason }).kind, "on", blockedReason);
  for (const blockedReason of actionable)
    assert.equal(present({ status: "blocked", blockedReason }).kind, "check", blockedReason);
  const generic = present({ status: "blocked" }).description;
  distinct([...BLOCKED_REASONS.map(blockedReason => present({ status: "blocked", blockedReason }).description), generic],
    "blocked guidance");
  // A code this release retired, or one from a newer release, reads as unknown.
  for (const blockedReason of ["observer_not_supported", "a_future_reason"])
    assert.deepEqual(present({ status: "blocked", blockedReason }), present({ status: "blocked" }), blockedReason);
});

test("a compaction that sent nothing gives the fixed reason its code chooses, never the server's message", () => {
  const failed = (reason, message) => ({ ...row, status: "failed",
    latestOperation: { state: "failed", result: { code: "failed_before_dispatch", message, reason } } });
  const described = (reason, message = "Claude is still working") =>
    sessionPresentation(failed(reason, message), DEFAULT_SETTINGS, now).description;
  for (const reason of [...BEFORE_SENDING, undefined, "a_future_reason"]) {
    assert.match(described(reason), /nothing was sent/, String(reason));
    assert.equal(described(reason, "Settings unreadable"), described(reason), String(reason));
    assert.doesNotMatch(described(reason), /still working/, String(reason));
  }
  distinct([...BEFORE_SENDING.map(reason => described(reason)), described(undefined)], "reasons nothing was sent");
  assert.equal(described("a_future_reason"), described(undefined));
});

test("every compaction reason has its own fixed text, and an unknown one the generic text", () => {
  distinct([...COMPACT_REASONS.map(compactReasonText), compactReasonText(undefined)], "compaction reasons");
  for (const reason of ["observer_not_supported", "a_future_reason", ""])
    assert.equal(compactReasonText(reason), compactReasonText(undefined), reason);
  assert.equal(compactReasonText("completed"), "Conversation compacted");
});

test("only the matching Compact now operation produces a final toast notice", () => {
  assert.equal(compactCompletionNotice({ operationId: "operation-a", status: "running" }, "operation-a"), null);
  assert.equal(compactCompletionNotice({ operationId: "operation-b", status: "completed", reason: "completed" },
    "operation-a"), null);
  assert.equal(compactCompletionNotice({ operationId: "operation-a", status: "completed" }, null), null);
  assert.deepEqual(compactCompletionNotice({ operationId: "operation-a", status: "completed", reason: "completed" },
    "operation-a"), { variant: "success", message: "Conversation compacted" });
  for (const status of ["unknown", "failed", "expired", "blocked"])
    assert.equal(compactCompletionNotice({ operationId: "operation-a", status }, "operation-a").variant, "error", status);
});

test("a Compact now reply and a polled operation give the same notice, chosen by status, code and reason", () => {
  const reports = [
    { status: "completed", reason: "completed" }, { status: "unknown", reason: "unconfirmed" },
    { status: "expired", code: "expired_before_dispatch", reason: "expired" },
    { status: "failed", code: "failed_after_dispatch", reason: "query_restarted" },
    { status: "failed", code: "failed_after_dispatch", reason: "session_changed" },
    ...BEFORE_SENDING.map(reason => ({ status: "failed", code: "failed_before_dispatch", reason })),
    ...BEFORE_SENDING.map(reason => ({ status: "blocked", code: "blocked", reason })),
    { status: "blocked", code: "idempotency_conflict" },
  ];
  for (const report of reports) {
    const notice = compactOutcomeNotice(report);
    assert.deepEqual(notice, compactCompletionNotice({ ...report, operationId: "operation-a" }, "operation-a"),
      JSON.stringify(report));
    // The server's wording is never read.
    assert.deepEqual(compactOutcomeNotice({ ...report, detail: "The conversation is busy. Wait until it finishes" }),
      notice, JSON.stringify(report));
  }
  const messages = (status, code) => BEFORE_SENDING.map(reason => compactOutcomeNotice({ status, code, reason }).message);
  distinct(messages("failed", "failed_before_dispatch"), "failed before sending");
  distinct(messages("blocked", "blocked"), "refused");
  for (const message of messages("failed", "failed_before_dispatch")) assert.match(message, /nothing was sent/);
  // A refusal carries the reason's own text.
  for (const reason of BEFORE_SENDING)
    assert.equal(compactOutcomeNotice({ status: "blocked", code: "blocked", reason }).message, compactReasonText(reason));
  // An operation ID reused with other input, and a refusal from an earlier
  // server without a reason, each have their own text.
  distinct([...messages("blocked", "blocked"), compactOutcomeNotice({ status: "blocked", code: "idempotency_conflict" }).message,
    compactOutcomeNotice({ status: "blocked", code: "blocked" }).message], "every refusal");
  assert.equal(compactOutcomeNotice({ status: "running" }), null);
  assert.equal(compactOutcomeNotice({ status: "scheduled" }), null);
});

test("the row tells a failure that sent nothing, and a session awaiting resume, from one to check", () => {
  const failed = (code) => ({ ...row, status: "failed",
    latestOperation: { state: "failed", result: { code, message: "reason", reason: "conversation_busy" } } });
  assert.match(sessionPresentation(failed("failed_before_dispatch"), DEFAULT_SETTINGS, 0).description, /nothing was sent/);
  assert.match(sessionPresentation(failed("failed_after_dispatch"), DEFAULT_SETTINGS, 0).description, /Check the conversation/);
  // Whatever the earlier result, a session awaiting resume says to send a
  // message, and that after an update Paseo may wait for Claude's background work.
  for (const status of ["blocked", "completed", "failed", "expired"])
    assert.match(sessionPresentation({ ...row, status, resumeRequired: true }, DEFAULT_SETTINGS, 0).description,
      /Send a message to continue.*after a plugin update.*background work/, status);
});

// Every outcome after sending, with the status and result code it ends with.
const AFTER_SENDING = [["failed", "failed_after_dispatch", "query_restarted"], ["failed", "failed_after_dispatch", "session_changed"],
  ["failed", "failed_after_dispatch", "compaction_failed"], ["unknown", "unknown", "observer_changed"],
  ["unknown", "unknown", "unconfirmed"]];

test("one text per outcome, and each status reads only its own reasons", () => {
  const text = (status, code, reason) => outcomeText({ status, code, reason });
  // After sending, each reason has its own text, the same in a notice as on the row.
  distinct(AFTER_SENDING.map(([status, code, reason]) => text(status, code, reason)), "outcomes after sending");
  for (const [status, code, reason] of AFTER_SENDING) {
    assert.equal(text(status, code, reason), compactReasonText(reason), reason);
    assert.equal(compactOutcomeNotice({ status, code, reason }).message, text(status, code, reason), reason);
  }
  // A reason that belongs to another status reads as this status without one:
  // never a success, and never "nothing was sent" for what may have been sent.
  for (const reason of ["completed", "expired", ...BEFORE_SENDING, "a_future_reason"]) {
    assert.equal(text("failed", "failed_after_dispatch", reason), text("failed", "failed_after_dispatch", undefined), reason);
    assert.equal(text("unknown", "unknown", reason), text("unknown", "unknown", undefined), reason);
  }
  for (const reason of ["completed", "expired", "query_restarted", "unconfirmed", "a_future_reason"]) {
    assert.equal(text("failed", "failed_before_dispatch", reason), text("failed", "failed_before_dispatch", undefined), reason);
    assert.equal(text("blocked", "blocked", reason), text("blocked", "blocked", undefined), reason);
  }
  // Each sentence has one owner.
  assert.equal(text("failed", "failed_after_dispatch", undefined), compactReasonText("compaction_failed"));
  assert.equal(text("unknown", "unknown", undefined), compactReasonText("unconfirmed"));
  for (const reason of ["completed", undefined]) assert.equal(text("completed", "completed", reason), compactReasonText("completed"));
  for (const reason of ["expired", undefined]) assert.equal(text("expired", "expired_before_dispatch", reason), compactReasonText("expired"));
  assert.match(compactReasonText("expired"), /nothing was sent/);
  for (const status of ["running", "scheduled", "busy", "skipped", "disabled"]) assert.equal(text(status), null, status);
});

test("a Compact now reply is told by the operation it carries, as polling that operation tells it", () => {
  const operation = (state, result) => ({ id: "operation-a", agentId: "a", revision: "rev",
    target: { sessionId: "session", activityKey: "activity" }, kind: "manual", state, createdAt: 1, updatedAt: 2, result });
  const reply = (fields) => compactRpc.output.parse({ detail: "The conversation is busy. Wait until it finishes",
    operationId: null, operation: null, ...fields });
  const polled = (op) => compactCompletionNotice({ operationId: op.id, status: operationRowStatus(op), code: op.result?.code,
    reason: op.result?.reason }, op.id);
  // A retried request answered with its earlier, finished operation.
  const finished = [
    operation("failed", { code: "failed_before_dispatch", message: "x", reason: "conversation_busy" }),
    ...AFTER_SENDING.map(([status, code, reason]) => operation(status, { code, message: "x", reason })),
    operation("succeeded", { code: "completed", message: "x", reason: "completed" }),
    operation("expired", { code: "expired_before_dispatch", message: "x", reason: "expired" }),
  ];
  for (const op of finished) {
    const existing = reply({ status: operationRowStatus(op), operationId: op.id, operation: op, code: "existing" });
    assert.deepEqual(compactReplyOutcome(existing),
      { status: operationRowStatus(op), code: op.result.code, reason: op.result.reason }, op.result.reason);
    assert.deepEqual(compactOutcomeNotice(compactReplyOutcome(existing)), polled(op), op.result.reason);
  }
  assert.deepEqual(compactOutcomeNotice(compactReplyOutcome(reply({ status: "failed", operationId: "operation-a",
    operation: finished[0], code: "existing" }))), { variant: "error",
    message: `Compaction didn’t start; nothing was sent. ${compactReasonText("conversation_busy")}` });
  // An accepted or still pending one is tracked, not announced.
  for (const code of ["accepted", "existing"])
    assert.equal(compactOutcomeNotice(compactReplyOutcome(reply({ status: "running", operationId: "operation-a",
      operation: operation("requested", null), code }))), null, code);
  // A refusal carries no operation: its own status, code and reason.
  assert.deepEqual(compactReplyOutcome(reply({ status: "blocked", code: "blocked", reason: "conversation_busy" })),
    { status: "blocked", code: "blocked", reason: "conversation_busy" });
  assert.equal(compactOutcomeNotice(compactReplyOutcome(reply({ status: "blocked", code: "blocked",
    reason: "conversation_busy" }))).message, compactReasonText("conversation_busy"));
  assert.deepEqual(compactReplyOutcome(reply({ status: "blocked", code: "idempotency_conflict" })),
    { status: "blocked", code: "idempotency_conflict", reason: undefined });
});

test("skip, undo skip and the switch tell their result by code, and a rejected call in one fixed sentence", () => {
  const changed = { changed: true, row: null };
  assert.equal(commandNotice("toggle", changed), null);
  assert.deepEqual(commandNotice("skip", changed), { variant: "success", message: "Skipped this schedule" });
  assert.deepEqual(commandNotice("undo-skip", changed), { variant: "success", message: "Skip undone" });
  for (const kind of ["skip", "undo-skip"])
    for (const refusal of [...COMMAND_REFUSALS, "a_future_refusal"])
      assert.deepEqual(commandNotice(kind, { changed: false, refusal, row: null }),
        { variant: "error", message: commandRefusalText(refusal) }, `${kind}/${refusal}`);
  distinct([...COMMAND_REFUSALS.map(commandRefusalText), commandRefusalText(undefined)], "command refusals");
  assert.equal(commandRefusalText("a_future_refusal"), commandRefusalText(undefined));
  // The rejection's own message never reaches the screen: the text depends on
  // the command alone. Compact now does not know whether it was sent.
  distinct(["toggle", "skip", "compact"].map(commandFailureText), "rejected commands");
  assert.equal(commandFailureText("undo-skip"), commandFailureText("skip"));
  assert.match(commandFailureText("compact"), /unconfirmed/);
});

// The controls' decisions for a row, its presentation and the time.
const controls = (changes = {}, input = {}) => {
  const current = { ...row, ...changes };
  return controlsModel({ row: current, presentation: sessionPresentation(current, DEFAULT_SETTINGS, now), ready: true,
    mutating: false, now, operation: null, trackedId: null, lookupExpired: false, queryError: false, queryPending: false,
    ...input });
};

test("Skip this time is offered exactly while a countdown shows for the current reservation", () => {
  assert.deepEqual(controls().skip, { revision: "rev" });
  for (const changes of [{ dueAt: now }, { dueAt: null }, { revision: null }, { status: "busy" },
    { status: "blocked", blockedReason: "claude_working" }, { status: "skipped" }, { enabled: false }])
    assert.equal(controls(changes).skip, null, JSON.stringify(changes));
  // The presentation's kind decides, whatever its label says.
  const countdown = present();
  assert.deepEqual(controls({}, { presentation: { ...countdown, label: "Compact soon" } }).skip, { revision: "rev" });
  assert.equal(controls({}, { presentation: { ...countdown, kind: "on" } }).skip, null);
  assert.equal(controls({}, { presentation: null, ready: false }).skip, null);
});

test("undo skip is offered while the user's skip can be reversed, and says so once it no longer can", () => {
  const skipped = { status: "skipped", dueAt: null, skipCause: "user", undoSkip: { id: "skip-id", dueAt: now + 60000 } };
  assert.deepEqual(controls(skipped).undo, { revision: "rev", skipId: "skip-id" });
  assert.equal(controls(skipped).undoGone, false);
  const gone = controls(skipped, { now: now + 60000 });
  assert.deepEqual([gone.undo, gone.undoGone], [null, true]);
  // Decided by the skip's cause, never by the row's wording.
  for (const detail of ["", "This reservation skipped; session policy unchanged"]) {
    assert.equal(controls({ ...skipped, undoSkip: null, detail }).undoGone, true, detail);
    assert.equal(controls({ ...skipped, undoSkip: null, skipCause: "changed", detail }).undoGone, false, detail);
    assert.equal(controls({ ...skipped, undoSkip: null, skipCause: undefined, detail }).undoGone, false, detail);
  }
  const unread = controls(skipped, { ready: false, presentation: null });
  assert.deepEqual([unread.undo, unread.undoGone], [null, false]);
});

test("Compact now is offered for a current revision the conversation is not busy with", () => {
  assert.deepEqual(controls().compactNow, { revision: "rev" });
  assert.deepEqual(controls({ status: "completed", dueAt: null }).compactNow, { revision: "rev" });
  for (const changes of [{ revision: null }, { status: "busy" }])
    assert.equal(controls(changes).compactNow, null, JSON.stringify(changes));
});

test("the controls lock while unread, changing or compacting", () => {
  assert.equal(controls().locked, false);
  for (const [changes, input] of [
    [{}, { ready: false }], [{}, { mutating: true }], [{ status: "running" }, {}],
    [{}, { operation: { id: "operation-a", state: "observing", result: null } }],
  ]) assert.equal(controls(changes, input).locked, true, JSON.stringify([changes, input]));
  assert.equal(controls({}, { operation: { id: "operation-a", state: "succeeded", result: null } }).locked, false);
});

test("Refresh status is offered when there is something to refresh, and looks up an operation only when one is tracked", () => {
  assert.equal(controls().refresh, null);
  assert.equal(controls({}, { queryPending: true, ready: false, presentation: null }).refresh, null);
  for (const [changes, input] of [
    [{ status: "failed" }, {}], [{}, { queryError: true }], [{}, { ready: false, presentation: null }],
  ]) assert.deepEqual(controls(changes, input).refresh, { operation: false }, JSON.stringify([changes, input]));
  assert.deepEqual(controls({ status: "failed" }, { trackedId: "operation-a" }).refresh, { operation: true });
  assert.deepEqual(controls({}, { trackedId: "operation-a", lookupExpired: true }).refresh, { operation: true });
});

test("the last compaction line is chosen from the operation's state and reason", () => {
  assert.equal(controls().lastCompaction, null);
  assert.equal(controls({}, { operation: { id: "operation-a", state: "dispatching", result: null } }).lastCompaction,
    "Compaction requested");
  const finished = { id: "operation-a", state: "succeeded",
    result: { code: "completed", message: "Compaction completed in the same Claude session", reason: "completed" } };
  assert.equal(controls({}, { operation: finished }).lastCompaction, "Last compaction: Conversation compacted");
});

test("the last compaction is told by its operation's status, code and reason, never by its result message", () => {
  const line = (state, result) => controls({}, { operation: { id: "operation-a", state, result } }).lastCompaction;
  const ops = [["succeeded", "completed", "completed"], ["failed", "failed_before_dispatch", "conversation_busy"],
    ["expired", "expired_before_dispatch", "expired"],
    ...AFTER_SENDING.map(([status, code, reason]) => [status, code, reason])];
  for (const [state, code, reason] of ops) {
    const expected = `Last compaction: ${outcomeText({ status: operationRowStatus({ state }), code, reason })}`;
    assert.equal(line(state, { code, message: "Compaction completed in the same Claude session", reason }), expected, reason);
    assert.equal(line(state, { code, message: "Settings unreadable", reason }), expected, reason);
  }
  distinct(AFTER_SENDING.map(([state, code, reason]) => line(state, { code, message: "x", reason })), "lines after sending");
  // A result written before reasons, or none at all, is told by its status.
  for (const state of ["succeeded", "failed", "unknown", "expired"])
    assert.equal(line(state, null), `Last compaction: ${outcomeText({ status: operationRowStatus({ state }) })}`, state);
  assert.equal(line("succeeded", { code: "completed", message: "x" }), "Last compaction: Conversation compacted");
});

test("a countdown's label and its next tick change unit together at exactly one minute", () => {
  // One minute shows seconds and next changes a second later; a millisecond
  // more shows minutes and changes as soon as that millisecond has passed.
  assert.deepEqual([present({ dueAt: now + 60_000 }).label, countdownTickDelay(60_000)], ["Compact in 60s", 1_000]);
  assert.deepEqual([present({ dueAt: now + 60_001 }).label, countdownTickDelay(60_001)], ["Compact in 2m", 1]);
  assert.deepEqual([present({ dueAt: now + 60_000 - 1_000 }).label, countdownTickDelay(59_000)], ["Compact in 59s", 1_000]);
});
