import type { State, StoredOperation } from "./model";

export const HISTORY_RETENTION_MS = 7 * 24 * 60 * 60_000;
export const HISTORY_SWEEP_INTERVAL_MS = 60 * 60_000;

export interface OperationReceipts {
  remove(agentId: string, operationId: string): Promise<void>;
  sweep(retained: readonly StoredOperation[], cutoff: number): Promise<void>;
}

// The caller holds the scheduler's state queue throughout cleanup and commit.
// Delete evidence first: a failed commit leaves the outcome queryable and the
// next pass repeats an idempotent receipt removal. Pending work never qualifies.
export async function pruneOperationHistory(
  state: State, now: number, receipts: OperationReceipts
): Promise<{ changed: boolean; backlog: boolean; failed: unknown[] }> {
  throw new Error(`not implemented: ${state.version} ${now} ${typeof receipts}`);
}
