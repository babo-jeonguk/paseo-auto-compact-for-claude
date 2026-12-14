import { z } from "zod";

// The response schemas of release 1.3.1, copied from its shared/rpc.ts and
// frozen: a control mounted before an upgrade keeps parsing with these until
// it remounts, so every result this server returns must still parse here.
// Never edit them to match the current schemas.

const StatusSchema = z.enum([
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
const OperationStateSchema = z.enum(["requested", "dispatching", "observing", "succeeded", "failed", "expired", "unknown"]);
const CompactTargetSchema = z.object({
  sessionId: z.string().nullable(),
  activityKey: z.string().nullable(),
});
const CompactOperationSchema = z.object({
  id: z.string().min(1),
  agentId: z.string(),
  revision: z.string(),
  target: CompactTargetSchema,
  kind: z.enum(["manual", "automatic", "legacy"]),
  state: OperationStateSchema,
  createdAt: z.number(),
  updatedAt: z.number(),
  result: z.object({ code: z.string(), message: z.string() }).nullable(),
});
const BlockedReasonSchema = z.enum([
  "settings_unreadable",
  "context_usage_unknown",
  "observer_not_supported",
  "observer_starting",
  "observer_unreadable",
  "observer_missing",
  "observer_fault",
  "resume_required",
  "claude_working",
  "waiting_for_reply",
  "cache_window_passed",
  "idle_delay_exceeds_cache",
  "policy_changed",
  "waiting_for_turn",
]);
export const EARLIER_BLOCKED_REASONS: readonly string[] = BlockedReasonSchema.options;
const RowSchema = z.object({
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
  dueAt: z.number().nullable(),
  undoSkip: z.object({ id: z.string(), dueAt: z.number() }).nullable().default(null),
  status: StatusSchema,
  detail: z.string(),
  blockedReason: BlockedReasonSchema.optional(),
  operationId: z.string().nullable().default(null),
  busyReason: z.enum(['reply', 'permission', 'input']).nullable().optional(),
  resumeRequired: z.boolean().optional(),
  inputIdleSince: z.number().nullable().optional(),
  cache: z.object({ ttlMinutes: z.number(), source: z.enum(['transcript', 'settings', 'environment', 'default']),
    deadline: z.number(), observedAt: z.number().optional(), mixed: z.boolean().optional() }).nullable().optional(),
});

// auto-compact.session
export const EarlierSessionResultSchema = z.object({ row: RowSchema.nullable() });
// auto-compact.toggle, auto-compact.skip and auto-compact.undo-skip
export const EarlierCommandResultSchema = z.object({ changed: z.boolean() });
// auto-compact.now
export const EarlierCompactResultSchema = z.object({
  status: StatusSchema,
  detail: z.string(),
  operationId: z.string().nullable().default(null),
  operation: CompactOperationSchema.nullable(),
  code: z.enum(["accepted", "existing", "blocked", "idempotency_conflict"]),
});
