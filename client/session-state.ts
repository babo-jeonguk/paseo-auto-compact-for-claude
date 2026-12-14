import { knownBlockedReason, knownCommandRefusal, knownCompactReason, knownSkipCause, operationPending, sentNothing,
  type CommandResult, type CompactOperation, type Row } from "../shared/rpc";
import type { Settings } from "../shared/settings";
import { STATUS_FRESH_MS } from "./cadence";
import { formatTokenThreshold } from "./format";

export const sessionKey = (hostId: string, agentId: string) =>
  ["auto-compact", hostId, "session", agentId] as const;

// Under the session key, so reading a conversation's status again also reads
// the operation its controls track.
export const operationKey = (hostId: string, agentId: string, operationId: string | null) =>
  [...sessionKey(hostId, agentId), "operation", operationId] as const;

// The kind is the presentation's structure: decisions read it, never the label
// or the pill. The pill is the short form Paseo's composer shows, where a label
// is cut off at 160px; the controls keep the full label as their title.
export interface Presentation {
  kind: "off" | "on" | "countdown" | "compacting" | "check";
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
export function compactOutcomeNotice({ status, code, reason }: CompactOutcomeReport): CompactCompletionNotice | null {
  if (status === "completed")
    return { variant: "success", message: "Conversation compacted" };
  if (status === "unknown")
    return { variant: "error", message: "Check the conversation before trying again." };
  if (status === "expired")
    return { variant: "error", message: "Compaction request expired before it could start; nothing was sent. Try again." };
  if (status === "failed" && sentNothing(code))
    return { variant: "error", message: `Compaction didn’t start; nothing was sent. ${compactReasonText(reason)}` };
  if (status === "failed")
    return { variant: "error", message: "Couldn’t compact. Check the conversation." };
  if (status === "blocked") {
    if (code === "idempotency_conflict")
      return { variant: "error", message: "This operation ID was already used for another request. Refresh and try again." };
    return { variant: "error", message: compactReasonText(reason) };
  }
  return null;
}

export function compactCompletionNotice(
  tracked: CompactOutcomeReport & { operationId: string | null } | null | undefined,
  operationId: string | null
): CompactCompletionNotice | null {
  if (!tracked || !operationId || tracked.operationId !== operationId) return null;
  return compactOutcomeNotice({ status: tracked.status, code: tracked.code, reason: tracked.reason });
}

export const INPUT_IDLE_GRACE_MS = 60_000;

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
const compacting = (description: string): Presentation => ({
  kind: "compacting", label: "Compacting…", pill: "Compacting…", description,
});
// The countdown amount and unit are computed here once; the pill shortens a
// countdown longer than an hour to whole hours.
const countdown = (remaining: number, description: string): Presentation => {
  const seconds = remaining <= 60_000;
  const amount = seconds ? Math.ceil(remaining / 1000) : Math.ceil(remaining / 60_000);
  const unit = seconds ? "s" : "m";
  return {
    kind: "countdown",
    label: `Compact in ${amount}${unit}`,
    pill: seconds || amount <= 60 ? `Compact ${amount}${unit}` : `Compact ${Math.floor(amount / 60)}h`,
    description,
  };
};

// The component's own check presentations, built through the same helper.
export function checkPresentation(description: string): Presentation {
  return check(description);
}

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
  if (row.status === "unknown")
    return check("Compaction could not be confirmed. Check the conversation before trying again.");
  // Ahead of any earlier result: until the session resumes nothing is compacted there.
  if (row.resumeRequired)
    return check("Paseo restarted this plugin. Send a message to continue; after a plugin update Paseo reopens the session once Claude’s background work ends, and the reply schedules compaction again.");
  if (row.status === "failed" && sentNothing(row.latestOperation?.result?.code))
    return check(`Compaction didn’t start; nothing was sent. ${compactReasonText(row.latestOperation?.result?.reason)}`);
  if (row.status === "failed")
    return check("Compaction failed. Check the conversation before trying again.");
  if (row.status === "busy") {
    if (row.inputIdleSince != null && now - row.inputIdleSince >= INPUT_IDLE_GRACE_MS)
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
      return check("Compact settings could not be read. Open Settings to check them.");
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
      return "The request expired before it could start. Try again.";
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

// How the last compaction ended, from its state and its result's reason code.
export function outcomeText(operation: Pick<CompactOperation, "state" | "result">): string {
  const code = operation.result?.code;
  const reason = knownCompactReason(operation.result?.reason);
  if (reason !== undefined)
    return sentNothing(code) ? `Compaction didn’t start; nothing was sent. ${compactReasonText(reason)}` : compactReasonText(reason);
  switch (operation.state) {
    case "succeeded":
      return "Conversation compacted";
    case "failed":
      return sentNothing(code)
        ? `Compaction didn’t start; nothing was sent. ${compactReasonText(undefined)}`
        : "Couldn’t compact. Check the conversation.";
    case "unknown":
      return "The outcome could not be confirmed. Check the conversation.";
    case "expired":
      return "Compaction request expired before it could start; nothing was sent. Try again.";
    case "requested":
    case "dispatching":
    case "observing":
      return "Compaction requested";
  }
}

// Why skip or undo skip changed nothing, from one of COMMAND_REFUSALS.
export function commandRefusalText(refusal: string | undefined): string {
  switch (knownCommandRefusal(refusal)) {
    case "reservation_changed":
      return "This schedule changed. Refresh and try again.";
    case "undo_expired":
      return "This skip can no longer be undone.";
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

// The one fixed sentence for a command whose call was rejected.
export function commandFailureText(kind: CommandKind | "compact"): string {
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
  const lastCompaction = operation === null
    ? null
    : operationPending(operation) ? "Compaction requested" : `Last compaction: ${outcomeText(operation)}`;
  return { locked, skip, undo, undoGone, compactNow, refresh, lastCompaction };
}
