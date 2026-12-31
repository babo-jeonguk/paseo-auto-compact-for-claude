import { knownBlockedReason, knownCommandRefusal, knownCompactReason, knownSkipCause, operationFinished, operationPending, operationRowStatus,
  sentNothing, type ClosedHistory, type CommandResult, type CompactOperation, type CompactReason, type CompactResult,
  type ConversationAccess, type Row, type SessionAnswer } from "../../shared/rpc";
import type { Settings } from "../../shared/settings";
import { HOUR_MS, MINUTE_MS, SECOND_MS } from "../../shared/units";
import { isDenied, NO_ACCESS, type Denied } from "../common/access";
import { countdownUnitMs, nextRenderAt, STATUS_FRESH_MS } from "../common/cadence";
import { formatTokenThreshold } from "../common/format";

// The kind is the presentation's structure: decisions read it, never the label
// or the pill. The pill is the short form Paseo's composer shows, where a label
// is cut off at 160px; the controls keep the full label as their title.
export interface Presentation {
  kind: "off" | "on" | "countdown" | "compacting" | "check" | "closed";
  label: string;
  pill: string;
  description: string;
}

export type CompactCompletionNotice =
  | { variant: "success"; message: string }
  | { variant: "error"; message: string };

// An outcome as the server reports it: a row status, the result code that says
// whether anything was sent, and the reason code that chooses the text.
export interface CompactOutcomeReport { status: Row["status"]; code?: string; reason?: string }

// One wording per outcome, whether it arrives in the request's reply or later
// from polling the operation. Null while the outcome is still pending. The
// reason code alone chooses what to say; the result message is for the log.
export function compactOutcomeNotice(report: CompactOutcomeReport): CompactCompletionNotice | null {
  const message = outcomeText(report);
  if (message === null) return null;
  return { variant: report.status === "completed" ? "success" : "error", message };
}

export function compactCompletionNotice(
  tracked: CompactOutcomeReport & { operationId: string | null } | null | undefined,
  operationId: string | null
): CompactCompletionNotice | null {
  if (!tracked || !operationId || tracked.operationId !== operationId) return null;
  return compactOutcomeNotice({ status: tracked.status, code: tracked.code, reason: tracked.reason });
}

// Pending input normally clears within seconds of a reply ending, so a minute
// of it with no reply running is stuck, not slow, and the control asks for a check.
export const INPUT_IDLE_GRACE_MS = MINUTE_MS;

// When pending input counts as stuck, or null with no idle input.
const inputStuckAt = (row: Row): number | null =>
  row.inputIdleSince != null ? row.inputIdleSince + INPUT_IDLE_GRACE_MS : null;

export function canUndoSkip(row: Row, now: number): boolean {
  return row.status === "skipped" && !!row.revision && !!row.undoSkip && row.undoSkip.dueAt > now;
}

const off = (description: string): Presentation => ({
  kind: "off", label: "Compact off", pill: "Compact off", description,
});
const on = (description: string): Presentation => ({
  kind: "on", label: "Compact on", pill: "Compact on", description,
});
const check = (description: string): Presentation => ({
  kind: "check", label: "Check compact", pill: "Needs check", description,
});
const DENIED_STATUS: Presentation = { ...check(NO_ACCESS), label: "No access", pill: "No access" };
const CLOSED_STATUS: Presentation = { kind: "closed", label: "Conversation closed", pill: "Closed",
  description: "Send a message to reopen this conversation. The controls return with it." };
const compacting = (description: string): Presentation => ({
  kind: "compacting", label: "Compacting…", pill: "Compacting…", description,
});
// The countdown amount and unit are computed here once; the pill shortens a
// countdown longer than an hour to whole hours.
const countdown = (remaining: number, description: string): Presentation => {
  const unit = countdownUnitMs(remaining);
  const seconds = unit === SECOND_MS;
  const amount = Math.ceil(remaining / unit);
  const labelUnit = seconds ? "s" : "m";
  return {
    kind: "countdown",
    label: `Compact in ${amount}${labelUnit}`,
    pill: seconds || amount * MINUTE_MS <= HOUR_MS
      ? `Compact ${amount}${labelUnit}`
      : `Compact ${Math.floor(amount * MINUTE_MS / HOUR_MS)}h`,
    description,
  };
};

const SETTINGS_UNREADABLE = "Compact settings could not be read. Open Settings to check them.";

// Describe automation now, rather than preserving a previous reservation's result.
export function sessionPresentation(row: Row, settings: Settings, now: number): Presentation {
  if (row.status === "running")
    return compacting("Wait for compaction to finish before sending a message.");
  if (!settings.enabled)
    return off("Automatic compaction is off in Settings.");
  if (settings.disabledProviders.includes(row.provider))
    return off("Automatic compaction is off for this provider in Settings.");
  if (!row.enabled || row.status === "disabled")
    return off("Automatic compaction is off for this conversation.");
  // One text for a failed row and for one whose outcome is unknown, from the
  // operation that ended it; a missing text falls through (these statuses
  // always have one). Computed once, above the resume check that sits between.
  const outcome = row.status === "unknown" || row.status === "failed"
    ? outcomeText({ status: row.status, code: row.latestOperation?.result?.code, reason: row.latestOperation?.result?.reason })
    : null;
  if (row.status === "unknown" && outcome !== null)
    return check(outcome);
  // Ahead of any earlier result: until the session resumes nothing is compacted there.
  if (row.resumeRequired)
    return check("Paseo restarted this plugin. Send a message to continue; after a plugin update Paseo reopens the session once Claude’s background work ends, and the reply schedules compaction again.");
  if (row.status === "failed" && outcome !== null)
    return check(outcome);
  if (row.status === "busy") {
    const stuckAt = inputStuckAt(row);
    if (stuckAt !== null && now >= stuckAt)
      return check("Claude still reports pending input after the reply ended. Check the conversation; reopen the session if no work is pending.");
    if (row.busyReason === "permission")
      return on("Resolve the permission request before automatic compaction can be scheduled.");
    if (row.busyReason === "input")
      return on("Waiting for pending input to finish before checking the schedule.");
    return on("A new schedule will be checked after the current reply finishes.");
  }
  // Chosen by the reason code alone: `detail` is the server's wording and may
  // change. A row without a code, from an older server, gets the generic text.
  if (row.status === "blocked") switch (knownBlockedReason(row.blockedReason)) {
    case "settings_unreadable":
      return check(SETTINGS_UNREADABLE);
    case "observer_missing":
      return check("Automatic compaction is unavailable in this session. Reopen the conversation session with a Claude executable and settings that can load the observer.");
    case "observer_fault":
      return check("Automatic compaction can’t read this session’s activity. Reopen the conversation session; if that doesn’t help, check the plugin log.");
    case "idle_delay_exceeds_cache":
      return check("The idle delay is too long to compact within the available time. Choose a shorter delay in Settings.");
    case "resume_required":
      return check("Paseo restarted this plugin. Send a message to continue; after a plugin update Paseo reopens the session once Claude’s background work ends, and the reply schedules compaction again.");
    case "observer_starting":
      return on("Automatic compaction is starting in this session. Waiting for the next reply to finish before checking the schedule.");
    case "observer_unreadable":
      return on("Waiting to read this session’s activity before checking the schedule.");
    case "context_usage_unknown":
      return on("Waiting for context usage before checking the schedule.");
    case "claude_working":
      return on("Claude is working. The schedule is checked after its work finishes.");
    case "waiting_for_reply":
      return on("Waiting for the current reply to finish before checking the schedule.");
    case "waiting_for_turn":
      return on("Waiting for a turn to finish before checking the schedule.");
    case "policy_changed":
      return on("The conversation’s settings changed. A new schedule is checked after the next reply finishes.");
    case "cache_window_passed":
      return on("The prompt cache window passed. A new schedule is checked after the next reply finishes.");
    case undefined:
      break;
  }
  if (row.tokens === null)
    return on("Waiting for context usage before checking the schedule.");
  if (row.tokens < settings.threshold)
    return on(`Automatic compaction is scheduled at ${formatTokenThreshold(settings.threshold)} context tokens or more.`);
  if (row.status === "scheduled" && row.dueAt !== null && row.dueAt > now)
    return countdown(row.dueAt - now, "Compaction will run if the conversation stays idle. New messages cancel this schedule.");
  if (row.status === "scheduled" && row.dueAt !== null)
    return on("Checking whether the scheduled compaction can start.");
  if (row.status === "skipped" && canUndoSkip(row, now))
    return on("This schedule was skipped. Undo skip to restore it, or continue the conversation to schedule again.");
  return on("A new schedule will be checked after the next reply finishes.");
}

// Short reads and mutations use a spinner. Never retain a stale countdown.
export function pendingPresentation(previous: Presentation | null, elapsed: number,
  changing = false): { presentation: Presentation | null; loading: boolean } {
  if (!changing && elapsed >= STATUS_FRESH_MS) return {
    presentation: check("Compact status could not be refreshed. Refresh the status and check the connection."),
    loading: false,
  };
  return {
    presentation: previous ? {
      ...previous,
      ...(previous.kind === "countdown" ? { kind: "on" as const, label: "Compact on", pill: "Compact on" } : {}),
      description: changing ? "Updating compact settings…" : "Refreshing compact status…",
    } : null,
    loading: true,
  };
}

export type SessionStatus = Readonly<SessionAnswer>;
// The cached status once a command has answered with `row`. The answer stands
// only on the status the command started from: a refusal, or another read since,
// is newer, and it stays until the next read.
export const afterCommand = (cached: SessionStatus | Denied | undefined, started: SessionStatus | Denied | undefined,
  row: Row | null): SessionStatus | Denied | undefined =>
  cached === undefined || isDenied(cached) || cached !== started ? cached
    : row === null ? { ...cached, row } : { row, ...cached.access ? { access: cached.access } : {} };
const FULL_ACCESS: ConversationAccess = { write: true };

// What the view remembers between renders: the last current status, even one a
// change in flight hid, and when it began waiting for the next.
export type StatusMemory = Readonly<{ previous: Presentation | null; pendingSince: number | null }>;
type StatusRead = Readonly<{ data?: SessionStatus | Denied | undefined; dataUpdatedAt: number; isError: boolean }>;
type StatusSettings = Readonly<{ status: "ready"; values: Settings } | { status: "loading" | "invalid" | "error" }>;
type ConversationStatus = Readonly<{
  row: Row | null;
  ready: boolean;
  denied: boolean;
  // What the account may do, null until a status read has said. It decides what
  // is offered, never what is allowed.
  access: ConversationAccess | null;
  presentation: Presentation | null;
  description: string;
  loading: boolean;
  memory: StatusMemory;
  // Takes live memory rather than this decision's: returning to the foreground
  // restarts the wait and asks the clock before the view renders again.
  nextAt(at: number, live: StatusMemory): number | null;
}>;

// A read's time as the current status, and what the view remembers of `current`.
const freshness = (query: StatusRead, now: number) => {
  const staleAt = query.dataUpdatedAt + STATUS_FRESH_MS;
  return { staleAt, fresh: !query.isError && query.dataUpdatedAt > 0 && now < staleAt };
};
const remembered = (denied: boolean, current: Presentation | null, before: StatusMemory, now: number): StatusMemory =>
  denied
    ? { previous: null, pendingSince: null }
    : current
    ? { previous: current, pendingSince: null }
    : { previous: before.previous, pendingSince: before.pendingSince ?? now };

type ClosedStatus = Pick<ConversationStatus, "presentation" | "description" | "loading" | "memory" | "nextAt"> &
  Readonly<{ lastCompaction: string | null }>;

// The same for a conversation the directory lists as closed: only how its last
// compaction ended. A row says its session is open again, which the directory
// has yet to confirm, so the view waits for the two to agree.
export function closedStatus(query: StatusRead, before: StatusMemory, now: number): ClosedStatus {
  const denied = isDenied(query.data);
  const { row = null, closedHistory } = isDenied(query.data) || !query.data ? {} : query.data;
  const { staleAt, fresh } = freshness(query, now);
  const current = fresh && closedHistory ? CLOSED_STATUS : null;
  const memory = remembered(denied, current, before, now);
  const { presentation, loading } = denied
    ? { presentation: DENIED_STATUS, loading: false }
    : current
    ? { presentation: current, loading: false }
    : fresh && !row
    ? { presentation: check("The last compaction result is unavailable for this conversation. Refresh the status."), loading: false }
    : pendingPresentation(memory.previous, now - (memory.pendingSince ?? now));
  return {
    presentation, loading, memory,
    description: presentation?.description ?? "Loading compact status…",
    lastCompaction: !closedHistory ? null
      : closedHistory.last ? outcomeLine(closedHistory.last) : "No retained compaction result.",
    nextAt: (at, live) => nextRenderAt({ now: at,
      deadlines: [fresh ? staleAt : null, live.pendingSince !== null ? live.pendingSince + STATUS_FRESH_MS : null] }),
  };
}

// What the view shows and when the clock should ask it to render again, from
// the latest status read, its settings and the view's memory.
export function conversationStatus(query: StatusRead, settings: StatusSettings, mutating: boolean,
  before: StatusMemory, now: number): ConversationStatus {
  const denied = isDenied(query.data);
  const row = isDenied(query.data) ? null : query.data?.row ?? null;
  // The session is closed, which the directory has yet to say.
  const closing = !isDenied(query.data) && query.data?.closedHistory !== undefined;
  const { staleAt, fresh } = freshness(query, now);
  // COMPAT(conversationAccess): added in Paseo v0.23.0; remove once the minimum is 0.23.0 or later and the
  // plugin's servers up to v1.3.2, which never send it, are no longer in use. An answer that says nothing of
  // the account's access offers every action, and the server decides.
  const access = isDenied(query.data) ? { write: false }
    : query.data ? query.data.access ?? FULL_ACCESS : null;
  const ready = fresh && !!row && settings.status === "ready";
  const current = ready ? sessionPresentation(row, settings.values, now) : null;
  const memory = remembered(denied, current, before, now);
  const display = denied
    ? { presentation: DENIED_STATUS, loading: false }
    : current?.kind === "compacting"
    ? { presentation: current, loading: false }
    : mutating
    ? pendingPresentation(memory.previous, 0, true)
    : settings.status === "invalid" || settings.status === "error"
    ? { presentation: check(SETTINGS_UNREADABLE), loading: false }
    : fresh && !row && !closing
    ? { presentation: check("Automatic compaction is unavailable for this conversation. Refresh the status."), loading: false }
    : current
    ? { presentation: current, loading: false }
    : pendingPresentation(memory.previous, now - (memory.pendingSince ?? now));
  return {
    row, ready, denied, access, presentation: display.presentation,
    description: display.presentation?.description ?? "Loading compact status…",
    loading: display.loading, memory,
    nextAt: (at, live) => nextRenderAt({
      now: at,
      dueAt: current?.kind === "countdown" ? row?.dueAt ?? null : null,
      deadlines: [
        fresh ? staleAt : null,
        live.pendingSince !== null ? live.pendingSince + STATUS_FRESH_MS : null,
        row?.undoSkip?.dueAt,
        row && inputStuckAt(row),
      ],
    }),
  };
}

// The fixed text for one of COMPACT_REASONS; the generic text for any other code.
export function compactReasonText(reason: string | undefined): string {
  switch (knownCompactReason(reason)) {
    case "conversation_changed":
      return "The conversation changed. Try again.";
    case "conversation_busy":
      return "The conversation is busy. Wait for it to finish, then try again.";
    case "conversation_unavailable":
      return "This conversation can’t be compacted now. Open it and try again.";
    case "settings_unreadable":
      return "Compact settings could not be read. Open Settings to check them.";
    case "resume_required":
      return "Paseo restarted this plugin. Send a message to continue, then try again.";
    case "observer_unreadable":
      return "The conversation’s activity could not be read just now. Try again.";
    case "observer_fault":
      return "The conversation’s activity can’t be read. Reopen the session; if that doesn’t help, check the plugin log.";
    case "automation_changed":
      return "Automatic compaction settings changed before it started. A new schedule is checked after the next reply finishes.";
    case "expired":
      return "Compaction request expired before it could start; nothing was sent. Try again.";
    case "query_restarted":
      return "Claude restarted this conversation. Check the conversation and compact again.";
    case "session_changed":
      return "This is no longer the same Claude session. Check the conversation and compact again.";
    case "observer_changed":
      return "The conversation’s activity reader changed. Check the conversation and compact again.";
    case "compaction_failed":
      return "Compaction failed. Check the conversation and try again.";
    case "unconfirmed":
      return "Compaction could not be confirmed. Check the conversation before trying again.";
    case "completed":
      return "Conversation compacted";
    case undefined:
      return "You can try again.";
  }
}

// The reasons each status reads; any other reason reads as that status without one.
const NOTHING_SENT_REASONS: readonly CompactReason[] = ["conversation_changed", "conversation_busy", "conversation_unavailable",
  "settings_unreadable", "resume_required", "observer_unreadable", "observer_fault", "automation_changed"];
const AFTER_SENDING_REASONS: readonly CompactReason[] = ["query_restarted", "session_changed", "compaction_failed"];
const UNCONFIRMED_REASONS: readonly CompactReason[] = ["observer_changed", "unconfirmed"];

// A reason's text when this status admits it, and the status's own text otherwise.
const admittedReasonText = (reason: string | undefined, admitted: readonly CompactReason[],
  otherwise: CompactReason | undefined): string => {
  const known = knownCompactReason(reason);
  return compactReasonText(known !== undefined && admitted.includes(known) ? known : otherwise);
};

// The one text for an outcome, from the row status, the result code and the
// reason code; null while the outcome is pending. Each status reads only its own
// reasons, so another status's code never becomes a sentence that fits this one.
export function outcomeText({ status, code, reason }: CompactOutcomeReport): string | null {
  switch (status) {
    case "completed":
      return compactReasonText("completed");
    case "expired":
      return compactReasonText("expired");
    case "failed":
      return sentNothing(code)
        ? `Compaction didn’t start; nothing was sent. ${admittedReasonText(reason, NOTHING_SENT_REASONS, undefined)}`
        : admittedReasonText(reason, AFTER_SENDING_REASONS, "compaction_failed");
    case "unknown":
      return admittedReasonText(reason, UNCONFIRMED_REASONS, "unconfirmed");
    case "blocked":
      return code === "idempotency_conflict"
        ? "This operation ID was already used for another request. Refresh and try again."
        : admittedReasonText(reason, NOTHING_SENT_REASONS, undefined);
    case "scheduled":
    case "disabled":
    case "busy":
    case "skipped":
    case "running":
      return null;
  }
}

// A Compact now reply as the outcome polling its operation reports.
export function compactReplyOutcome(result: CompactResult): CompactOutcomeReport {
  if (result.operation !== null)
    return { status: operationRowStatus(result.operation), code: result.operation.result?.code,
      reason: result.operation.result?.reason };
  return { status: result.status, code: result.code, reason: result.reason };
}

// The last-compaction line for a finished operation, in the same words as its notice.
const outcomeLine = ({ state, code, reason }: NonNullable<ClosedHistory["last"]>): string | null => {
  const text = outcomeText({ status: operationRowStatus({ state }), code, reason });
  return text === null ? null : `Last compaction: ${text}`;
};

// Why a command changed nothing, from one of COMMAND_REFUSALS.
export function commandRefusalText(refusal: string | undefined): string {
  switch (knownCommandRefusal(refusal)) {
    case "reservation_changed":
      return "This schedule changed. Refresh and try again.";
    case "undo_expired":
      return "This skip can no longer be undone.";
    case "conversation_closed":
      return "This conversation is closed. Send a message to reopen it, then try again.";
    case undefined:
      return "This action could not be completed. Refresh and try again.";
  }
}

export type CommandKind = "toggle" | "skip" | "undo-skip";

// The toast for a command's result: success, or its refusal's text.
export function commandNotice(kind: CommandKind, result: CommandResult): CompactCompletionNotice | null {
  if (!result.changed) return { variant: "error", message: commandRefusalText(result.refusal) };
  switch (kind) {
    case "skip":
      return { variant: "success", message: "Skipped this schedule" };
    case "undo-skip":
      return { variant: "success", message: "Skip undone" };
    case "toggle":
      return null;
  }
}

// The one fixed sentence for a command whose call was rejected. Paseo checks
// the account again after the plugin has answered, so a refused compaction may
// still have been sent.
export function commandFailureText(kind: CommandKind | "compact", denied = false): string {
  if (denied) return kind === "compact"
    ? `${NO_ACCESS} ${compactReasonText("unconfirmed")}`
    : NO_ACCESS;
  switch (kind) {
    case "toggle":
      return "Couldn’t update this conversation. Try again.";
    case "skip":
    case "undo-skip":
      return "This action failed. Refresh the status and try again.";
    case "compact":
      return "Request status unconfirmed. Refresh status or retry the same request.";
  }
}

export interface ControlsInput {
  row: Row | null;
  presentation: Presentation | null;
  // The row and settings are fresh and readable.
  ready: boolean;
  // A command on this conversation is in flight.
  mutating: boolean;
  now: number;
  operation: Pick<CompactOperation, "id" | "state" | "result"> | null;
  trackedId: string | null;
  lookupExpired: boolean;
  queryError: boolean;
  queryPending: boolean;
}

// What the controls offer and show; the component only renders it. A null
// action is not offered; `locked` disables every offered action.
export interface Controls {
  locked: boolean;
  skip: { revision: string } | null;
  undo: { revision: string; skipId: string } | null;
  undoGone: boolean;
  compactNow: { revision: string } | null;
  refresh: { operation: boolean } | null;
  lastCompaction: string | null;
}

export function controlsModel(input: ControlsInput): Controls {
  const { row, presentation, ready, mutating, now, operation, trackedId, lookupExpired, queryError, queryPending } = input;
  const locked = !ready || mutating || row?.status === "running" || (operation !== null && operationPending(operation));
  const skip = ready && presentation?.kind === "countdown" && row !== null && row.revision !== null
    ? { revision: row.revision }
    : null;
  const undo = ready && row !== null && canUndoSkip(row, now) && row.revision !== null && row.undoSkip !== null
    ? { revision: row.revision, skipId: row.undoSkip.id }
    : null;
  const undoGone = ready && row?.status === "skipped" && knownSkipCause(row.skipCause) === "user" && undo === null;
  const compactNow = row !== null && row.revision !== null && row.status !== "busy"
    ? { revision: row.revision }
    : null;
  const refresh = presentation?.kind === "check" || queryError || (!ready && !queryPending) || lookupExpired
    ? { operation: trackedId !== null }
    : null;
  const lastCompaction = operation === null ? null
    : operationFinished(operation)
    ? outcomeLine({ state: operation.state, code: operation.result?.code, reason: operation.result?.reason })
    : "Compaction requested";
  return { locked, skip, undo, undoGone, compactNow, refresh, lastCompaction };
}
