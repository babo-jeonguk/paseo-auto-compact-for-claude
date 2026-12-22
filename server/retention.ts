import { operationPending } from "../shared/rpc";
import { DAY_MS, HOUR_MS } from "../shared/units";
import type { State, StoredOperation } from "./model";

// An operation's outcome and receipt stay readable for a week, so a screen
// reopened or a request ID retried after a long absence still finds what
// happened instead of reading a missing record as "nothing was sent".
export const HISTORY_RETENTION_MS = 7 * DAY_MS;
// Retention is counted in days, so an hourly sweep keeps a record at most an
// hour past its window while costing one pass an hour.
export const HISTORY_SWEEP_INTERVAL_MS = HOUR_MS;
const BATCH_SIZE = 100;

export interface OperationReceipts {
  remove(agentId: string, operationId: string): Promise<void>;
  sweep(retained: readonly StoredOperation[], cutoff: number): Promise<void>;
}

// The caller holds the scheduler's state queue throughout cleanup and commit.
// Delete evidence first: a commit that did not land leaves the outcome queryable
// and the next pass repeats an idempotent receipt removal, and one that landed
// without anyone knowing leaves no receipt behind. Pending work never qualifies.
// A removal that fails is collected for the caller to report, and the pass goes
// on with the others.
export async function pruneOperationHistory(
  state: State, now: number, receipts: OperationReceipts
): Promise<{ changed: boolean; backlog: boolean; failed: unknown[] }> {
  const cutoff = now - HISTORY_RETENTION_MS;
  const expired = state.operations.filter(operation => !operationPending(operation) &&
    Math.max(operation.createdAt, operation.updatedAt) <= cutoff).slice(0, BATCH_SIZE);
  const removed = new Set<string>();
  const failed: unknown[] = [];
  for (const operation of expired) {
    try {
      await receipts.remove(operation.agentId, operation.id);
      removed.add(operation.id);
    } catch (error) { failed.push(error); }
  }
  state.operations = state.operations.filter(operation => !removed.has(operation.id));
  for (const operation of expired) {
    if (!removed.has(operation.id)) continue;
    for (const job of state.jobs) {
      if (job.operationId !== operation.id) continue;
      // Keep the last activity's guard, not an indefinitely queryable operation
      // ID/outcome. syncJobs has already set attemptedAt only if it may have sent.
      // New native activity replaces this projection.
      job.sessionId ??= operation.target.sessionId ?? undefined;
      job.activityKey ??= operation.target.activityKey ?? undefined;
      delete job.operationId;
      job.detail = "Compaction history for this activity expired";
    }
  }
  return {
    changed: removed.size > 0,
    backlog: expired.length === BATCH_SIZE || removed.size < expired.length,
    failed,
  };
}
