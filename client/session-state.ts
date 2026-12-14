import { sentNothing, type CommandResult, type CompactOperation, type Row } from "../shared/rpc";
import type { Settings } from "../shared/settings";
import { STATUS_FRESH_MS } from "./cadence";
import { formatTokenThreshold } from "./format";

export const sessionKey = (hostId: string, agentId: string) =>
  ["auto-compact", hostId, "session", agentId] as const;

// Under the session key, so reading a conversation's status again also reads
// the operation its controls track.
export const operationKey = (hostId: string, agentId: string, operationId: string | null) =>
  [...sessionKey(hostId, agentId), "operation", operationId] as const;

export interface Presentation {
  label: "Compact off" | "Compact on" | "Compacting…" | "Check compact" | `Compact in ${number}${"m" | "s"}`;
  description: string;
}

// Paseo 0.16 caps a composer pill at 160px, which leaves about 90px for the
// label: "Compact in 55m" and "Check compact" are cut off there. The pill shows
// a shorter form; the controls keep the full label as their title.
export function pillLabel(label: string | null): string | undefined {
  if (label === null) return undefined;
  if (label === "Check compact") return "Needs check";
  const countdown = /^Compact in (\d+)([ms])$/.exec(label);
  if (!countdown) return label;
  const amount = Number(countdown[1]);
  return countdown[2] === "m" && amount > 60 ? `Compact ${Math.floor(amount / 60)}h` : `Compact ${amount}${countdown[2]}`;
}

export type CompactCompletionNotice =
  | { variant: "success"; message: "Conversation compacted" }
  | { variant: "error"; message: string };

// An outcome as the server reports it: a row status, the server's reason, and
// the result code that says whether anything was sent.
export interface CompactOutcomeReport { status: Row["status"]; detail?: string; code?: string }

// One wording per outcome, whether it arrives in the request's reply or later
// from polling the operation. Null while the outcome is still pending. When
// nothing was sent the server's reason says what to do before trying again.
export function compactOutcomeNotice({ status, detail, code }: CompactOutcomeReport): CompactCompletionNotice | null {
  if (status === "completed")
    return { variant: "success", message: "Conversation compacted" };
  if (status === "unknown")
    return { variant: "error", message: "Check the conversation before trying again." };
  if (status === "expired")
    return { variant: "error", message: "Compaction request expired before it could start; nothing was sent. Try again." };
  if (status === "failed" && sentNothing(code))
    return { variant: "error", message: `Compaction didn’t start; nothing was sent. ${detail ? `${detail}.` : "Try again."}` };
  if (status === "failed")
    return { variant: "error", message: "Couldn’t compact. Check the conversation." };
  if (status === "blocked" && detail)
    return { variant: "error", message: `${detail}.` };
  return null;
}

export function compactCompletionNotice(
  tracked: CompactOutcomeReport & { operationId: string | null } | null | undefined,
  operationId: string | null
): CompactCompletionNotice | null {
  if (!tracked || !operationId || tracked.operationId !== operationId) return null;
  return compactOutcomeNotice(tracked);
}

export const INPUT_IDLE_GRACE_MS = 60_000;

export function canUndoSkip(row: Row, now: number): boolean {
  return row.status === "skipped" && !!row.revision && !!row.undoSkip && row.undoSkip.dueAt > now;
}

const on = (description: string): Presentation => ({ label: "Compact on", description });
const check = (description: string): Presentation => ({ label: "Check compact", description });

// Describe automation now, rather than preserving a previous reservation's result.
export function sessionPresentation(row: Row, settings: Settings, now: number): Presentation {
  if (row.status === "running") return {
    label: "Compacting…", description: "Wait for compaction to finish before sending a message.",
  };
  if (!settings.enabled) return {
    label: "Compact off", description: "Automatic compaction is off in Settings.",
  };
  if (settings.disabledProviders.includes(row.provider)) return {
    label: "Compact off", description: "Automatic compaction is off for this provider in Settings.",
  };
  if (!row.enabled || row.status === "disabled") return {
    label: "Compact off", description: "Automatic compaction is off for this conversation.",
  };
  if (row.status === "unknown")
    return check("Compaction could not be confirmed. Check the conversation before trying again.");
  // Ahead of any earlier result: until the session resumes nothing is compacted there.
  if (row.resumeRequired)
    return check("Paseo restarted this plugin. Send a message to continue; after a plugin update Paseo reopens the session once Claude’s background work ends, and the reply schedules compaction again.");
  if (row.status === "failed" && sentNothing(row.latestOperation?.result?.code)) {
    const reason = row.latestOperation?.result?.message;
    return check(`Compaction didn’t start; nothing was sent. ${reason ? `${reason}.` : "You can try again."}`);
  }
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
  if (row.status === "blocked") switch (row.blockedReason) {
    case "settings_unreadable":
      return check("Compact settings could not be read. Open Settings to check them.");
    case "observer_missing":
      return check("Automatic compaction is unavailable in this session. Reopen the conversation session with a Claude executable and settings that can load the observer.");
    case "observer_fault":
      return check("Automatic compaction can’t read this session’s activity. Reopen the conversation session; if that doesn’t help, check the plugin log.");
    case "idle_delay_exceeds_cache":
      return check("The idle delay is too long to compact within the available time. Choose a shorter delay in Settings.");
    case "observer_starting":
      return on("Automatic compaction is starting in this session. Waiting for the next reply to finish before checking the schedule.");
    case "observer_unreadable":
      return on("Waiting to read this session’s activity before checking the schedule.");
  }
  if (row.tokens === null)
    return on("Waiting for context usage before checking the schedule.");
  if (row.tokens < settings.threshold)
    return on(`Automatic compaction is scheduled at ${formatTokenThreshold(settings.threshold)} context tokens or more.`);
  if (row.status === "scheduled" && row.dueAt !== null && row.dueAt > now) {
    const remaining = row.dueAt - now;
    const countdown = remaining <= 60_000
      ? `${Math.ceil(remaining / 1000)}s` as const
      : `${Math.ceil(remaining / 60_000)}m` as const;
    return {
      label: `Compact in ${countdown}`,
      description: "Compaction will run if the conversation stays idle. New messages cancel this schedule.",
    };
  }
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
      label: previous.label.startsWith("Compact in ") ? "Compact on" : previous.label,
      description: changing ? "Updating compact settings…" : "Refreshing compact status…",
    } : null,
    loading: true,
  };
}

// The fixed text for one of COMPACT_REASONS; the generic text for any other code.
export function compactReasonText(reason: string | undefined): string {
  return reason ?? "";
}

// How the last compaction ended, from its state and its result's reason code.
export function outcomeText(operation: Pick<CompactOperation, "state" | "result">): string {
  return operation.state;
}

// Why skip or undo skip changed nothing, from one of COMMAND_REFUSALS.
export function commandRefusalText(refusal: string | undefined): string {
  return refusal ?? "";
}

export type CommandKind = "toggle" | "skip" | "undo-skip";

// The toast for a command's result: success, or its refusal's text.
export function commandNotice(_kind: CommandKind, _result: CommandResult): CompactCompletionNotice | null {
  return null;
}

// The one fixed sentence for a command whose call was rejected.
export function commandFailureText(kind: CommandKind | "compact"): string {
  return kind;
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

export function controlsModel(_input: ControlsInput): Controls {
  return { locked: false, skip: null, undo: null, undoGone: false, compactNow: null, refresh: null, lastCompaction: null };
}
