import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

export const StatusSchema = z.enum([
  "scheduled",
  "disabled",
  "busy",
  "blocked",
  "expired",
  "skipped",
  "running",
  "completed",
  "failed",
  "unknown",
]);
// Operation state is independent of reservation/presentation status.
export const OperationStateSchema = z.enum(["requested", "dispatching", "observing", "succeeded", "failed", "expired", "unknown"]);
export const CompactTargetSchema = z.object({
  sessionId: z.string().nullable(),
  activityKey: z.string().nullable(),
});
export type CompactTarget = z.infer<typeof CompactTargetSchema>;
export const CompactOperationSchema = z.object({
  id: z.string().min(1),
  agentId: z.string(),
  revision: z.string(),
  target: CompactTargetSchema,
  // Releases before operations did not record who asked; their history is "legacy".
  kind: z.enum(["manual", "automatic", "legacy"]),
  state: OperationStateSchema,
  createdAt: z.number(),
  updatedAt: z.number(),
  // `code` is one of RESULT_CODES and `reason` one of COMPACT_REASONS, both read
  // as plain strings (knownCompactReason) so a code from a newer release still
  // reads after a rollback. `message` is wording for the log only: the controls
  // never read or show it. `reason` is absent from results earlier releases wrote.
  result: z.object({ code: z.string(), message: z.string(), reason: z.string().optional() }).nullable(),
});
export type CompactOperation = z.infer<typeof CompactOperationSchema>;
// Every result code this release writes. The `_before_dispatch` codes prove
// nothing was sent; the others may have sent.
export const RESULT_CODES = ["completed", "unknown", "failed_before_dispatch", "failed_after_dispatch",
  "expired_before_dispatch", "legacy_outcome"] as const;
export type ResultCode = typeof RESULT_CODES[number];
const SENT_NOTHING: readonly ResultCode[] = ["failed_before_dispatch", "expired_before_dispatch"];
// Whether a result proves nothing was sent, so trying again is safe.
export const sentNothing = (code: string | undefined) => SENT_NOTHING.includes(code as ResultCode);
const PENDING_STATES = ["requested", "dispatching", "observing"] as const;
const FinishedStateSchema = OperationStateSchema.exclude(PENDING_STATES);
export const operationPending = (operation: Pick<CompactOperation, "state">) =>
  PENDING_STATES.some(state => state === operation.state);
export const operationFinished = <T extends Pick<CompactOperation, "state">>(operation: T):
  operation is T & { state: z.infer<typeof FinishedStateSchema> } => !operationPending(operation);
// The two directions between an operation's state and a row/outcome status;
// the only places these vocabularies are translated.
export function operationRowStatus(operation: Pick<CompactOperation, "state">) {
  switch (operation.state) {
    case "succeeded": return "completed" as const;
    case "failed": case "unknown": case "expired": return operation.state;
    case "requested": case "dispatching": case "observing": return "running" as const;
  }
}
export const finishedState = (status: "completed" | "failed" | "unknown" | "expired") =>
  status === "completed" ? "succeeded" as const : status;

// Why nothing is compacted in a session whose running observer this plugin
// instance has not opened: after a restart until a message has Paseo open the
// session, and after an observer update until Paseo has reopened it.
export const SESSION_RESUME_REQUIRED = "Waiting for this session to pick up the plugin; send a message first";

// Every code on the wire or in storage is read as a plain string through one of
// these, so a code from a newer release, or one this release retired, reads as
// unknown instead of failing the whole record.
const knownCode = <T extends string>(codes: readonly T[]) => (code: string | undefined): T | undefined =>
  codes.find(known => known === code);

// Why a row is blocked. The controls choose their explanation from this code
// alone; `detail` is the human-readable reason and may be reworded freely.
export const BLOCKED_REASONS = [
  "settings_unreadable",
  "context_usage_unknown",
  // The session's observer has not written yet and no turn has finished since
  // its launch was prepared: normal startup.
  "observer_starting",
  // The observer's file exists but could not be read just now.
  "observer_unreadable",
  // No usable observer for this session; reopening it may load one.
  "observer_missing",
  // The session's observer cannot be read for a real reason (not caught
  // mid-write), or could not be set up when the session opened.
  "observer_fault",
  "resume_required",
  "claude_working",
  "waiting_for_reply",
  "cache_window_passed",
  "idle_delay_exceeds_cache",
  "policy_changed",
  "waiting_for_turn",
] as const;
export type BlockedReason = typeof BLOCKED_REASONS[number];
export type Blocked = { reason: BlockedReason; detail: string };
export const knownBlockedReason = knownCode(BLOCKED_REASONS);

// Why Compact now was blocked or a finished operation ended as it did. The
// controls choose their text from this code (with the result code) alone.
// Codes shared with BLOCKED_REASONS name the same condition.
export const COMPACT_REASONS = [
  // Before sending: the request was not sent for this reason.
  "conversation_changed",
  "conversation_busy",
  "conversation_unavailable",
  "settings_unreadable",
  "resume_required",
  // The observer cannot be read just now; trying again may work.
  "observer_unreadable",
  // The session's observer is not usable; reopening the session may fix it.
  "observer_fault",
  // Automatic work only: the reservation's policy no longer allows it.
  "automation_changed",
  "expired",
  // After sending.
  "query_restarted",
  "session_changed",
  "observer_changed",
  "compaction_failed",
  "unconfirmed",
  "completed",
] as const;
export type CompactReason = typeof COMPACT_REASONS[number];
// Why skip, undo skip or the conversation switch changed nothing.
export const COMMAND_REFUSALS = ["reservation_changed", "undo_expired", "conversation_closed"] as const;
export type CommandRefusal = typeof COMMAND_REFUSALS[number];
// Why a reservation was skipped: by the user (undoable while its window
// lasts), or because the conversation changed or is no longer eligible.
export const SKIP_CAUSES = ["user", "changed"] as const;
export type SkipCause = typeof SKIP_CAUSES[number];
export const knownCompactReason = knownCode(COMPACT_REASONS);
export const knownCommandRefusal = knownCode(COMMAND_REFUSALS);
export const knownSkipCause = knownCode(SKIP_CAUSES);

export const RowSchema = z.object({
  agentId: z.string(),
  title: z.string().nullable(),
  workspace: z.string(),
  provider: z.string(),
  tokens: z.number().nullable(),
  revision: z.string().nullable(),
  enabled: z.boolean(),
  target: CompactTargetSchema.optional(),
  activeOperation: CompactOperationSchema.nullable().optional(),
  latestOperation: CompactOperationSchema.nullable().optional(),
  // Only pending reservations have a due time; finished jobs keep their history privately.
  dueAt: z.number().nullable(),
  // Separate from an active reservation: only an explicit, still reversible skip.
  undoSkip: z.object({ id: z.string(), dueAt: z.number() }).nullable().default(null),
  status: StatusSchema,
  detail: z.string(),
  // Only for a blocked row, one of BLOCKED_REASONS read as a plain string
  // (knownBlockedReason). Absent from older servers. A server writes only codes
  // an earlier client's enum also lists, so that client still parses the row.
  blockedReason: z.string().optional(),
  // Only for a skipped row, one of SKIP_CAUSES (knownSkipCause). Absent from
  // older servers.
  skipCause: z.string().optional(),
  // Present for an explicit Compact now attempt so the client can correlate
  // its eventual polled outcome without keeping the initiating RPC open.
  operationId: z.string().nullable().default(null),
  busyReason: z.enum(['reply', 'permission', 'input']).nullable().optional(),
  // Nothing is compacted until an ordinary message resumes the session (see Observation).
  resumeRequired: z.boolean().optional(),
  inputIdleSince: z.number().nullable().optional(),
  cache: z.object({ ttlMinutes: z.number(), source: z.enum(['transcript', 'settings', 'environment', 'default']),
    deadline: z.number(), observedAt: z.number().optional(), mixed: z.boolean().optional() }).nullable().optional(),
});
export type Row = z.infer<typeof RowSchema>;
// What the account that asked may do here: whether it may change this
// conversation. Absent where the host tells no accounts apart.
export const ConversationAccessSchema = z.object({ write: z.boolean() });
export type ConversationAccess = z.infer<typeof ConversationAccessSchema>;
// How a closed conversation's last finished compaction ended, by the codes of its
// operation's result; null when no result is retained.
export const ClosedHistorySchema = z.object({
  last: z.object({ state: FinishedStateSchema, code: z.string().optional(), reason: z.string().optional() }).nullable(),
});
export type ClosedHistory = z.infer<typeof ClosedHistorySchema>;
export const sessionRpc = defineRpc({
  name: "auto-compact.session",
  input: z.object({ agentId: z.string().min(1) }),
  // `closedHistory` comes only with the null row of a closed conversation. A null
  // row without it, all an earlier server sends, says nothing of its history.
  output: z.union([
    z.object({ row: RowSchema, access: ConversationAccessSchema.optional(), closedHistory: z.undefined().optional() }),
    z.object({ row: z.null(), access: ConversationAccessSchema.optional(), closedHistory: ClosedHistorySchema.optional() }),
  ]),
});
export type SessionAnswer = z.infer<typeof sessionRpc.output>;
export const listRpc = defineRpc({
  name: "auto-compact.list",
  input: z.object({}),
  output: z.object({
    rows: z.array(RowSchema),
    automaticDispatch: z.boolean(),
    providers: z.array(z.object({ id: z.string(), label: z.string() })),

  }),
});
// What skip, undo skip and the conversation switch return: the row the
// command produced, or why it changed nothing (one of COMMAND_REFUSALS, read
// through knownCommandRefusal) with the current row. The row is null when the
// conversation cannot be read. An earlier client reads only `changed`.
export const CommandResultSchema = z.discriminatedUnion("changed", [
  z.object({ changed: z.literal(true), row: RowSchema.nullable() }),
  z.object({ changed: z.literal(false), refusal: z.string(), row: RowSchema.nullable() }),
]);
export type CommandResult = z.infer<typeof CommandResultSchema>;
export const toggleRpc = defineRpc({
  name: "auto-compact.toggle",
  input: z.object({ agentId: z.string().min(1), enabled: z.boolean() }),
  output: CommandResultSchema,
});
export const skipRpc = defineRpc({
  name: "auto-compact.skip",
  input: z.object({ agentId: z.string(), revision: z.string() }),
  output: CommandResultSchema,
});
export const undoSkipRpc = defineRpc({
  name: "auto-compact.undo-skip",
  input: z.object({
    agentId: z.string().min(1),
    revision: z.string().min(1),
    skipId: z.string().min(1),
  }),
  output: CommandResultSchema,
});
export const compactRpc = defineRpc({
  name: "auto-compact.now",
  input: z.object({
    agentId: z.string(), revision: z.string(),
    // Optional only for clients mounted before the upgrade. New clients supply both.
    operationId: z.uuid().optional(),
    target: CompactTargetSchema.optional(),
  }),
  output: z.object({
    status: StatusSchema,
    detail: z.string(),
    operationId: z.string().nullable().default(null),
    operation: CompactOperationSchema.nullable(),
    code: z.enum(["accepted", "existing", "blocked", "idempotency_conflict"]),
    // Why a `blocked` request was refused, one of COMPACT_REASONS
    // (knownCompactReason); absent for every other code and from earlier servers.
    reason: z.string().optional(),
  }),
});
export type CompactResult = z.infer<typeof compactRpc.output>;
export const operationRpc = defineRpc({
  name: "auto-compact.operation",
  // Clients of earlier releases leave the conversation out.
  input: z.object({ operationId: z.string().min(1), agentId: z.string().min(1).optional() }),
  output: z.object({ operation: CompactOperationSchema.nullable() }),
});
// Pushed when a save changes what a screen shows of the plugin's state. It
// names only what changed: the conversation, or null when settings changed or
// the change cannot be narrowed, which means "read everything again". Screens
// read the state itself through the RPCs above, so a missed or late event
// never shows wrong state. Narrowed to one conversation, a subscription still
// hears the null events. The revision moves on with every event a plugin
// instance pushes and starts again when it restarts.
export const stateChangedSubscription = defineSubscription({
  name: "auto-compact.state-changed",
  input: z.object({ agentId: z.string().min(1).optional() }),
  event: z.object({ agentId: z.string().min(1).nullable(), revision: z.number().int().nonnegative() }),
});
// The same for one conversation alone, while the account may read it. It says
// only that this conversation is to be read again, and its revision counts only
// its own events.
export const conversationChangedSubscription = defineSubscription({
  name: "auto-compact.conversation-changed",
  input: z.object({ agentId: z.string().min(1) }),
  event: z.object({ agentId: z.string().min(1), revision: z.number().int().nonnegative() }),
});

// The size of a client defect's report, so a malformed or huge report cannot
// flood the plugin's log: each text in characters, and how many causes follow
// the defect itself. The client cuts its report to these before sending.
export const CLIENT_DEFECT_LIMITS = { subject: 200, name: 200, message: 2_000, code: 200, stack: 8_000, causes: 5 } as const;
const ClientDefectEntrySchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("error"),
    name: z.string().max(CLIENT_DEFECT_LIMITS.name),
    message: z.string().max(CLIENT_DEFECT_LIMITS.message),
    code: z.string().max(CLIENT_DEFECT_LIMITS.code).optional(),
    stack: z.string().max(CLIENT_DEFECT_LIMITS.stack).optional(),
  }),
  // A thrown value that is not an error, as its description.
  z.object({ kind: z.literal("value"), description: z.string().max(CLIENT_DEFECT_LIMITS.message) }),
]);
export type ClientDefectEntry = z.infer<typeof ClientDefectEntrySchema>;
// A defect in the client's own background work, sent to the plugin server's
// one log. `subject` names the work it came from; `chain` is the defect, then
// its causes in order.
export const clientDefectRpc = defineRpc({
  name: "auto-compact.client-defect",
  input: z.object({
    subject: z.string().min(1).max(CLIENT_DEFECT_LIMITS.subject),
    // A value that is not an error ends the chain, so only the last entry may be one.
    chain: z.array(ClientDefectEntrySchema).min(1).max(CLIENT_DEFECT_LIMITS.causes + 1)
      .refine(chain => chain.every((entry, index) => entry.kind === "error" || index === chain.length - 1),
        { error: "Only the last entry of a client defect's chain may be a value" }),
  }),
  output: z.object({}),
});
export type ClientDefectReport = z.infer<typeof clientDefectRpc.input>;
