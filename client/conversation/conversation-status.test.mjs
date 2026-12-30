import assert from "node:assert/strict";
import { test } from "node:test";
import { STATUS_FRESH_MS } from "../common/cadence.ts";
import { afterCommand, closedStatus, commandFailureText, compactReasonText, controlsModel, conversationStatus, INPUT_IDLE_GRACE_MS } from "./session-state.ts";
import { NO_ACCESS } from "../common/access.ts";
import { DEFAULT_SETTINGS } from "../../shared/settings.ts";

const now = 1_000_000;
const row = {
  agentId: "a", title: "Example", workspace: "/work", provider: "claude",
  tokens: 245000, revision: "rev", enabled: true,
  status: "scheduled", dueAt: now + 4 * 60_000, detail: "",
};
// A row whose text no time changes, so only the read's own limits are left.
const waiting = { ...row, tokens: 1, dueAt: null };
const ready = { status: "ready", values: DEFAULT_SETTINGS };
const nothing = { previous: null, pendingSince: null };
const read = (shown, more = {}) => ({ data: { row: shown }, dataUpdatedAt: now, isError: false, ...more });
const status = (query, { settings = ready, mutating = false, memory = nothing, at = now } = {}) =>
  conversationStatus(query, settings, mutating, memory, at);
const shown = ({ presentation, loading }) => [presentation?.label ?? null, loading];

test("a status read counts until exactly its limit, and the view is due again there", () => {
  const end = now + STATUS_FRESH_MS;
  assert.deepEqual(shown(status(read(waiting), { at: end - 1 })), ["Compact on", false]);
  assert.equal(status(read(waiting), { at: end - 1 }).ready, true);
  const stale = status(read(waiting), { at: end });
  assert.deepEqual([stale.ready, stale.row, ...shown(stale)], [false, waiting, null, true]);
  assert.equal(stale.description, "Loading compact status…");
  assert.equal(status(read(waiting)).nextAt(now, nothing), end);
  // A clock set back after the read leaves its end where it was.
  const setBack = status(read(waiting), { at: now - 1_000 });
  assert.deepEqual([setBack.ready, setBack.nextAt(now - 1_000, setBack.memory)], [true, end]);
  // A failed read, or none yet, is not fresh whatever its time.
  for (const query of [read(waiting, { isError: true }), read(waiting, { dataUpdatedAt: 0 }),
    { data: undefined, dataUpdatedAt: 0, isError: false }]) {
    const decision = status(query, { at: 1 });
    assert.deepEqual([decision.ready, decision.presentation], [false, null]);
  }
});

test("without a current status the view keeps the last one, less its countdown, for one full grace period", () => {
  const first = status(read(row));
  assert.deepEqual(shown(first), ["Compact in 4m", false]);
  const start = now + STATUS_FRESH_MS + 7;
  const waitingOn = status(read(row), { memory: first.memory, at: start });
  assert.deepEqual(shown(waitingOn), ["Compact on", true]);
  assert.equal(waitingOn.nextAt(start, waitingOn.memory), start + STATUS_FRESH_MS, "the grace starts when the status was first missed");
  const later = status(read(row), { memory: waitingOn.memory, at: start + STATUS_FRESH_MS - 1 });
  assert.deepEqual(shown(later), ["Compact on", true]);
  const over = status(read(row), { memory: later.memory, at: start + STATUS_FRESH_MS });
  assert.deepEqual(shown(over), ["Check compact", false]);
  // A read that arrives ends the wait, so the next one gets a period of its own.
  const back = status(read(row, { dataUpdatedAt: over.memory.pendingSince }), { memory: over.memory, at: start });
  assert.deepEqual(shown(back), ["Compact in 4m", false]);
  const again = start + 2 * STATUS_FRESH_MS;
  assert.deepEqual(shown(status(read(row), { memory: back.memory, at: again })), ["Compact on", true]);
});

test("a status hidden by a change in flight is still the last one", () => {
  const off = status(read({ ...row, enabled: false }));
  const hidden = status(read(row), { memory: off.memory, mutating: true });
  assert.deepEqual(shown(hidden), ["Compact on", true]);
  assert.deepEqual(shown(status(read(row, { isError: true }), { memory: hidden.memory })), ["Compact on", true]);
});

test("a wait that another text covers still runs from when it began", () => {
  const covered = status(read(null), { at: now });
  assert.equal(covered.presentation.label, "Check compact");
  const uncovered = status(read(null, { isError: true }), { memory: covered.memory, at: now + STATUS_FRESH_MS });
  assert.match(uncovered.description, /could not be refreshed/);
});

test("returning to the foreground restarts the wait, at the clock's next question and at the next render", () => {
  const { memory } = status(read(row));
  const missed = status(read(row, { isError: true }), { memory });
  const asked = now + 5;
  assert.equal(missed.nextAt(asked, missed.memory), now + STATUS_FRESH_MS);
  const refocused = { ...missed.memory, pendingSince: null };
  assert.equal(missed.nextAt(asked, refocused), null);
  const rendered = status(read(row, { isError: true }), { memory: refocused, at: now + STATUS_FRESH_MS });
  assert.deepEqual(shown(rendered), ["Compact on", true]);
  assert.equal(rendered.nextAt(asked, rendered.memory), now + 2 * STATUS_FRESH_MS);
});

test("compacting outranks a change in flight, which outranks unreadable settings, a missing row and the current status", () => {
  const running = { ...row, status: "running" };
  const loading = { status: "loading" };
  const updating = "Updating compact settings…";
  const says = (query, options) => { const { description, loading: busy } = status(query, options); return [description, busy]; };
  assert.deepEqual(shown(status(read(running), { mutating: true })), ["Compacting…", false]);
  const { memory } = status(read(running));
  assert.deepEqual(says(read(running, { isError: true }), { memory, mutating: true }), [updating, true], "only a current status");
  for (const settings of [ready, loading, { status: "invalid" }, { status: "error" }])
    for (const query of [read(row), read(null)])
      assert.deepEqual(says(query, { settings, memory, mutating: true }), [updating, true]);
  assert.deepEqual(says(read(row), { mutating: true, at: now + STATUS_FRESH_MS * 9, memory: { ...memory, pendingSince: now } }), [updating, true],
    "a change never turns into a failed refresh");
  const unreadable = status(read(null), { settings: { status: "invalid" } });
  assert.deepEqual(shown(unreadable), ["Check compact", false]);
  assert.deepEqual(says(read(row), { settings: { status: "error" } }), [unreadable.description, false]);
  const missing = status(read(null), { settings: loading });
  assert.deepEqual(shown(missing), ["Check compact", false]);
  assert.match(unreadable.description, /Open Settings/);
  assert.match(missing.description, /unavailable for this conversation/);
  assert.deepEqual(shown(status(read(null, { isError: true }), { settings: loading })), [null, true]);
  assert.deepEqual(shown(status(read(row), { settings: loading })), [null, true]);
});

test("the undo window and the input grace change the text exactly when the view is due again", () => {
  const end = now + 5_000;
  for (const [what, changing] of [
    ["undo", { ...row, status: "skipped", dueAt: null, undoSkip: { id: "skip", dueAt: end } }],
    ["input", { ...row, status: "busy", busyReason: "input", inputIdleSince: end - INPUT_IDLE_GRACE_MS }],
  ]) {
    const before = status(read(changing), { at: end - 1 });
    assert.equal(before.nextAt(end - 1, before.memory), end, what);
    assert.notEqual(before.description, status(read(changing), { at: end }).description, what);
    // The controls read the row's times too, so they stay due with no current status.
    const missed = status(read(changing, { isError: true }));
    assert.equal(missed.nextAt(now, missed.memory), end, what);
    assert.equal(missed.nextAt(end, missed.memory), now + STATUS_FRESH_MS, `${what}: a time that has come is not due again`);
  }
});

test("the undo and input times are due whatever the row shows, each until it has come", () => {
  const undoEnd = now + 5_000, inputEnd = now + 7_000;
  const times = { undoSkip: { id: "skip", dueAt: undoEnd }, inputIdleSince: inputEnd - INPUT_IDLE_GRACE_MS };
  for (const changes of [{}, { status: "skipped", revision: null }, { status: "skipped", tokens: 1 }]) {
    const decision = status(read({ ...row, dueAt: null, ...changes, ...times }));
    assert.equal(decision.nextAt(now, decision.memory), undoEnd);
    assert.equal(decision.nextAt(undoEnd, decision.memory), inputEnd);
    assert.equal(decision.nextAt(inputEnd, decision.memory), now + STATUS_FRESH_MS);
  }
});

test("a countdown's label and the time it is next due change unit together at exactly one minute", () => {
  // One minute shows seconds and next changes a second later; a millisecond
  // more shows minutes and changes as soon as that millisecond has passed.
  for (const [remaining, label, step] of [[60_000, "Compact in 60s", 1_000], [60_001, "Compact in 2m", 1], [59_000, "Compact in 59s", 1_000]]) {
    const decision = status(read({ ...row, dueAt: now + remaining }));
    assert.equal(decision.presentation.label, label);
    assert.equal(decision.nextAt(now, decision.memory), now + step);
  }
  // The clock can ask again before the view renders: the answer is for its time.
  const decision = status(read({ ...row, dueAt: now + 60_001 }));
  assert.equal(decision.nextAt(now + 1, decision.memory), now + 1_001);
});

test("a countdown ticks while a change hides it, and a remembered one does not", () => {
  const counting = read({ ...row, dueAt: now + 20_000 });
  const hidden = status(counting, { mutating: true });
  assert.equal(hidden.presentation.label, "Compact on");
  assert.equal(hidden.nextAt(now, hidden.memory), now + 1_000);
  const remembered = status({ ...counting, isError: true }, { memory: hidden.memory });
  assert.equal(remembered.nextAt(now, remembered.memory), now + STATUS_FRESH_MS);
});

test("a status read refused for lack of access shows only that, whatever was read before, until a read succeeds", () => {
  const before = status(read(row));
  // A failure after the refusal leaves the refusal as the last answer.
  for (const [isError, options] of [[false, {}], [true, {}], [false, { mutating: true }], [false, { settings: { status: "error" } }]]) {
    const refused = status({ data: { denied: true }, dataUpdatedAt: now, isError }, { memory: before.memory, ...options });
    assert.deepEqual([refused.denied, refused.row, refused.ready, refused.description, refused.loading],
      [true, null, false, NO_ACCESS, false]);
    assert.equal(refused.memory.previous, null, "the earlier status does not come back as a refresh");
    const controls = controlsModel({ row: refused.row, presentation: refused.presentation, ready: refused.ready, mutating: false,
      now, operation: null, trackedId: null, lookupExpired: false, queryError: true, queryPending: false });
    assert.deepEqual([controls.locked, controls.compactNow, controls.refresh], [true, null, { operation: false }]);
  }
  assert.equal(status(read(row, { isError: true })).denied, false);
  assert.equal(status(read(row)).denied, false);
});

test("a refused compaction is shown as unconfirmed, since Paseo can refuse the answer to one it sent", () => {
  assert.equal(commandFailureText("toggle", true), NO_ACCESS);
  assert.ok(commandFailureText("compact", true).includes(compactReasonText("unconfirmed")));
});

test("an account is offered no more than the host says it may do, and everything where the host says nothing", () => {
  const readOnly = status({ ...read(row), data: { row, access: { write: false } } });
  assert.deepEqual([readOnly.ready, readOnly.presentation.kind, readOnly.access], [true, "countdown", { write: false }]);
  assert.deepEqual(status(read(row)).access, { write: true });
  assert.deepEqual(status({ ...read(row), data: { denied: true } }).access, { write: false });
});

test("what an account may do stays unknown until a status read succeeds, however the first ones fail", () => {
  for (const isError of [false, true]) {
    const first = status({ data: undefined, dataUpdatedAt: 0, isError });
    assert.deepEqual([first.access, first.ready, first.denied, ...shown(first)], [null, false, false, null, true]);
  }
  // A later failure leaves the last answer standing.
  assert.deepEqual(status(read(row, { isError: true })).access, { write: true });
});

test("a command's answer changes only the status it started from, never a refusal, a newer read or an empty cache", () => {
  const started = { row, access: { write: true } };
  const changed = { ...row, enabled: false };
  assert.deepEqual(afterCommand(started, started, changed), { row: changed, access: started.access });
  for (const cached of [undefined, { denied: true }, { row, access: { write: false } }]) {
    assert.equal(afterCommand(cached, started, changed), cached);
    assert.equal(afterCommand(cached, undefined, changed), cached);
  }
  const refused = { denied: true };
  assert.equal(afterCommand(refused, refused, changed), refused);
});

test("only a closed history answer can show a saved outcome or confirm empty history", () => {
  const history = last => read(null, { data: { row: null, closedHistory: { last } } });
  const answer = history({ state: "succeeded", code: "completed" });
  const shownResult = closedStatus(answer, nothing, now);
  assert.equal(shownResult.lastCompaction, "Last compaction: Conversation compacted");
  assert.equal(shownResult.presentation.kind, "closed");
  assert.equal(closedStatus(history(null), nothing, now).lastCompaction, "No retained compaction result.");
  for (const query of [read(null), read(row), read(null, { data: { denied: true } })])
    assert.equal(closedStatus(query, shownResult.memory, now).lastCompaction, null);
  assert.equal(status(answer, { memory: status(read(row)).memory }).ready, false);
});
