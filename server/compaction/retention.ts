import { operationPending } from "../../shared/rpc";
import { DAY_MS, HOUR_MS } from "../../shared/units";
import { retireOperations } from "./activity-history";
import { failureOf } from "../runtime/group";
import type { StateStore, StoredOperation } from "../state/model";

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

// The history sweep of one scheduler: each call runs a pass if one is due and
// gives what failed in it. The caller holds the scheduler's state queue for the
// whole call.
export function createHistorySweep(options: {
  store: StateStore;
  receipts: OperationReceipts | undefined;
  now: () => number;
  elapsed: () => number;
}): () => Promise<{ error: unknown } | null> {
  // The next run, in elapsed time: a wall-clock step moves it neither way.
  let dueAt = -Infinity;
  const { store, receipts, now, elapsed } = options;
  return async () => {
    if (!receipts) return null;
    const sweepAt = elapsed();
    if (sweepAt < dueAt) return null;
    // Retention is measured on the wall clock, which the stored times use.
    const cutoff = now() - HISTORY_RETENTION_MS;
    const failures: unknown[] = [];
    try {
      const state = await store.read();
      // Pending work never qualifies.
      const expired = state.operations.filter(operation => !operationPending(operation) &&
        Math.max(operation.createdAt, operation.updatedAt) <= cutoff).slice(0, BATCH_SIZE);
      // Delete evidence first: a commit that did not land leaves the outcome
      // queryable and the next pass repeats an idempotent receipt removal, and
      // one that landed without anyone knowing leaves no receipt behind. A
      // removal that fails is collected for the caller to report, and the pass
      // goes on with the others.
      const removed = new Set<string>();
      for (const operation of expired) {
        try {
          await receipts.remove(operation.agentId, operation.id);
          removed.add(operation.id);
        } catch (error) { failures.push(error); }
      }
      retireOperations(state, expired.filter(operation => removed.has(operation.id)));
      if (removed.size > 0) await store.write(state);
      // Only sweep orphans after the authoritative state commit succeeds.
      await receipts.sweep(state.operations, cutoff);
      // A full batch or a failed removal leaves the next pass due at once.
      dueAt = expired.length === BATCH_SIZE || failures.length > 0
        ? -Infinity
        : sweepAt + HISTORY_SWEEP_INTERVAL_MS;
    } catch (error) {
      // A failed pass leaves the due time as it was, so the next pass stays due
      // and retries what it could not save. A throw comes after the removal
      // failures already collected, so a failed save still delivers them.
      failures.push(error);
    }
    if (!failures.length) return null;
    return { error: failureOf(failures) };
  };
}
