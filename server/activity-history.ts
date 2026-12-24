import { operationRowStatus, type CompactOperation, type CompactResult } from "../shared/rpc";
import { targetOf, type Observation, type State, type StoredOperation } from "./model";
import { existingResult } from "./operations";

// How a stored operation, or the job left after it expired, answers for the
// activity it was made for. A manual request repeats only work that sent
// nothing, automatic work repeats nothing, and a job answers after its
// operation expired.

type Activity = Pick<Observation, "agentId" | "revision" | "sessionId" | "activityKey">;
type ExistingAnswer = Pick<CompactResult, "status" | "detail" | "operationId" | "operation"> & { code: "existing" };

function sameActivity(operation: Pick<CompactOperation, "agentId" | "revision" | "target">, agent: {
  agentId: string; revision: string | null; sessionId: string | null; activityKey?: string | null;
}) {
  if (operation.agentId !== agent.agentId) return false;
  // Missing legacy identities are conservative: retain the old revision guard.
  if (operation.target.sessionId && operation.target.sessionId !== agent.sessionId) return false;
  return operation.target.activityKey && agent.activityKey
    ? operation.target.activityKey === agent.activityKey
    : operation.revision === agent.revision;
}

// Only an expired request, or a failure without the persisted dispatch marker,
// proves that nothing was sent. Legacy history never recorded the marker.
const mayHaveSent = (operation: StoredOperation) => operation.kind === "legacy" ||
  !(operation.state === "expired" || (operation.state === "failed" && operation.evidence?.dispatchStartedAt === undefined));

export function compactNowHistory(state: State, agent: Activity): ExistingAnswer | null {
  const attempted = state.operations.find(entry => sameActivity(entry, agent) && mayHaveSent(entry));
  if (attempted) return existingResult(attempted);
  const job = state.jobs.find(entry => entry.agentId === agent.agentId);
  // After its history expires, the job's attemptedAt still guards the activity.
  if (
    job?.attemptedAt !== undefined &&
    !state.operations.some(entry => entry.id === job.operationId) &&
    sameActivity({ agentId: job.agentId, revision: job.revision,
      target: targetOf({ sessionId: job.sessionId ?? null, activityKey: job.activityKey }) }, agent)
  ) {
    return { status: job.status, detail: job.detail,
      operationId: job.operationId ?? null, operation: null, code: "existing" };
  }
  return null;
}

export function automaticHistory(state: State, agent: Activity): string | undefined {
  return state.operations.find(entry => sameActivity(entry, agent))?.id;
}

// Jobs keep the fields v1.0.2 reads, so a rollback neither replays an attempted
// reservation nor blocks a retry of one that sent nothing. The scheduler applies
// this to every state it writes; nothing else writes these job fields.
export function syncJobs(state: State) {
  for (const job of state.jobs) {
    const operation = job.operationId ? state.operations.find(entry => entry.id === job.operationId) : undefined;
    if (!operation) continue;
    job.status = operationRowStatus(operation);
    job.detail = operation.result?.message ?? "Compaction requested; waiting for completed compaction boundary";
    if (mayHaveSent(operation)) job.attemptedAt ??= operation.createdAt;
    else delete job.attemptedAt;
  }
  return state;
}

export function retireOperations(state: State, retired: readonly StoredOperation[]): void {
  const ids = new Set(retired.map(operation => operation.id));
  state.operations = state.operations.filter(operation => !ids.has(operation.id));
  for (const operation of retired) {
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
}
