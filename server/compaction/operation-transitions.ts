import { createHash, randomUUID } from "node:crypto";
import { finishedState, operationPending, type CompactReason, type ResultCode } from "../../shared/rpc";
import { SECOND_MS } from "../../shared/units";
import { Stopped } from "../runtime/deadline";
import { deadlineOf, sendByOf, type AttemptEvidence, type CompactOutcome, type OperationEvidence, type Refusal, type State,
  type StoredOperation } from "../state/model";

export type Ending = CompactOutcome | "expired";
type RequestToPrepare = Pick<StoredOperation, "id" | "agentId" | "kind" | "revision" | "target" |
  "sendBy" | "deliveryExpiresAt" | "reservationEndedAt">;
type Claim =
  | { kind: "none" }
  | { kind: "finish"; ending: Ending }
  | { kind: "inspect"; record: StoredOperation }
  | { kind: "prepare"; request: RequestToPrepare };
type FailureDecision =
  | { kind: "not-classified" }
  | { kind: "refused"; refusal: Refusal }
  | { kind: "expired" }
  | { kind: "retry"; at: number };

// A checkpoint from a worker that no longer holds `operationId`, or whose
// phase deadline has passed: its evidence is not saved.
export class OwnershipExpired extends Error {
  override readonly name = "OwnershipExpired";
  readonly operationId: string;
  constructor(operationId: string) {
    super("Compaction worker ownership expired");
    this.operationId = operationId;
  }
}

// The backoff before a request's next attempt, by the attempt that failed. Its
// jitter is read from the request and attempt, so one request's retry is the
// same every time, while requests whose faults began together do not all retry
// at once.
export function retryDelay(operationId: string, attempt: number): number {
  const jitter = createHash("sha256").update(`${operationId}:${attempt}`).digest()
    .readUInt32BE(0) % RETRY_JITTER_MS;
  return Math.min(RETRY_BASE_MS * 2 ** Math.max(0, attempt - 1) + jitter, MAX_RETRY_DELAY_MS);
}

// Retries of a fault before the marker; the send deadline bounds how many.
export const MAX_RETRY_DELAY_MS = 30 * SECOND_MS;
// The first retry waits a second, doubling with each attempt.
const RETRY_BASE_MS = SECOND_MS;
// Spreads requests whose faults began together, such as several conversations
// after one outage, by up to half a second, as the random value did.
const RETRY_JITTER_MS = 500;

function resultOf(ending: Ending, dispatched: boolean): { code: ResultCode; message: string; reason: CompactReason } {
  if (ending === "expired")
    return { code: "expired_before_dispatch", message: "Compaction request expired before dispatch", reason: "expired" };
  const code = ending.status === "completed" ? "completed" : ending.status === "unknown" ? "unknown"
    : dispatched ? "failed_after_dispatch" : "failed_before_dispatch";
  return { code, message: ending.detail, reason: ending.reason };
}
const stateOf = (ending: Ending): StoredOperation["state"] =>
  finishedState(ending === "expired" ? "expired" : ending.status);

export function recoverOperations(state: State, now: number) {
  for (const operation of state.operations) {
    if (!operationPending(operation)) continue;
    operation.state = operation.evidence?.dispatchStartedAt !== undefined ? "observing" : "requested";
    delete operation.owner;
    operation.updatedAt = now;
  }
}

// A record's evidence with what an attempt found: the stored evidence, then the
// attempt's, with invalidation either already holds. The dispatch marker's
// time is never what an attempt brings: the stored one is kept, or its
// absence, and only dispatch's own transaction ever sets it.
function merge(stored: StoredOperation["evidence"], incoming: AttemptEvidence): OperationEvidence {
  const merged: OperationEvidence = { ...stored, ...incoming,
    invalidated: !!stored?.invalidated || !!incoming.invalidated };
  if (incoming.boundary === false && incoming.turnId === undefined) delete merged.turnId;
  if (stored?.dispatchStartedAt === undefined) delete merged.dispatchStartedAt;
  else merged.dispatchStartedAt = stored.dispatchStartedAt;
  return merged;
}

// A stored record as an inspection sees it: with the attempt's latest evidence
// merged in, or the record itself when there is none.
export function inspectionRecord(stored: StoredOperation, latest: AttemptEvidence | undefined): StoredOperation {
  return latest === undefined ? stored : { ...stored, evidence: merge(stored.evidence, latest) };
}

export function pendingRetryAt(record: StoredOperation, remembered: boolean, at: number): number | null {
  if (remembered) return null;
  const due = record.nextAttemptAt ?? 0;
  return at < due && at < deadlineOf(record) ? due : null;
}

// Sending must start by sendBy, and automatic work within its delivery window.
export function expiredUnsent(request: Pick<StoredOperation, "sendBy" | "deliveryExpiresAt">, at: number): boolean {
  return at >= sendByOf(request) || at > (request.deliveryExpiresAt ?? Infinity);
}

// Each method takes the state of the transaction it runs in. It decides on one
// clock reading and does no I/O, waiting or reporting. A change it makes counts
// only once that transaction is saved.
export function createOperationTransitions(now: () => number) {
  const owner = randomUUID();
  // Pending work this worker claimed and still holds.
  const held = (operation: StoredOperation | undefined): operation is StoredOperation =>
    !!operation && operationPending(operation) && operation.owner === owner;
  function settle(operation: StoredOperation, ending: Ending) {
    operation.state = stateOf(ending);
    operation.result = resultOf(ending, operation.evidence?.dispatchStartedAt !== undefined);
    operation.updatedAt = now();
    delete operation.owner;
  }
  return {
    // `sendable` says whether this worker holds what the record's kind sends
    // through. Unsent work it cannot send ends here, whatever its retry time.
    claim(state: State, id: string, remembered: Ending | undefined, sendable: (record: StoredOperation) => boolean): Claim {
      const current = state.operations.find(entry => entry.id === id);
      if (!current) return { kind: "none" };
      if (!operationPending(current))
        return remembered === undefined ? { kind: "none" } : { kind: "finish", ending: remembered };
      const at = now();
      if (remembered === undefined && current.evidence?.dispatchStartedAt === undefined && !sendable(current)) {
        current.owner = owner;
        current.updatedAt = at;
        return { kind: "finish", ending: "expired" };
      }
      // A snapshot read before a fault must not skip the wait that fault wrote.
      if (pendingRetryAt(current, remembered !== undefined, at) !== null) return { kind: "none" };
      // Startup recovery clears owners, so a claim only ever replaces an earlier
      // worker of this process; that worker's later checkpoints then fail.
      current.owner = owner;
      current.updatedAt = at;
      if (current.evidence?.dispatchStartedAt === undefined && remembered === undefined) {
        current.state = "dispatching";
        current.attempt = (current.attempt ?? 0) + 1;
      }
      if (remembered !== undefined) return { kind: "finish", ending: remembered };
      if (current.evidence?.dispatchStartedAt !== undefined)
        return { kind: "inspect", record: structuredClone(current) };
      return { kind: "prepare", request: structuredClone(current) };
    },
    checkpoint(state: State, id: string, evidence: AttemptEvidence): void {
      const current = state.operations.find(entry => entry.id === id);
      const at = now();
      // The time fence protects unsent work only: once marked, holding
      // the request is enough to save a revocation or final verification.
      if (!held(current) ||
          (current.evidence?.dispatchStartedAt === undefined && at >= sendByOf(current)))
        throw new OwnershipExpired(id);
      current.evidence = merge(current.evidence, evidence);
      current.updatedAt = at;
    },
    mark(state: State, id: string, evidence: AttemptEvidence, abandoned: AbortSignal): number {
      if (abandoned.aborted) throw new Stopped();
      const current = state.operations.find(entry => entry.id === id);
      const at = now();
      if (!held(current) || current.evidence?.dispatchStartedAt !== undefined || at >= deadlineOf(current))
        throw new OwnershipExpired(id);
      // The dispatch marker's one owner: admitted and stamped in one transaction,
      // from the one time that transaction reads.
      current.evidence = { ...merge(current.evidence, evidence), dispatchStartedAt: at };
      current.state = "observing";
      // Retry timing belongs to unsent work.
      delete current.nextAttemptAt;
      current.updatedAt = at;
      // The attempt is current until the marked record's own deadline, the one
      // recovery and reconciliation also use.
      return deadlineOf(current);
    },
    afterFault(state: State, id: string, refusal: Refusal | undefined, sendable: (record: StoredOperation) => boolean): FailureDecision {
      const current = state.operations.find(entry => entry.id === id);
      if (!held(current) || current.evidence?.dispatchStartedAt !== undefined) return { kind: "not-classified" };
      if (refusal) return { kind: "refused", refusal };
      const at = now();
      if (!sendable(current) || expiredUnsent(current, at)) return { kind: "expired" };
      // Never wait past the send deadline. Once this is saved, the wake-up
      // is armed for what is left until the saved time, at once if it has
      // passed, and the periodic pass checks the saved time again.
      const delay = Math.min(retryDelay(current.id, current.attempt ?? 1), sendByOf(current) - at);
      const nextAttemptAt = at + delay;
      current.state = "requested";
      current.nextAttemptAt = nextAttemptAt;
      delete current.owner;
      current.updatedAt = at;
      return { kind: "retry", at: nextAttemptAt };
    },
    finish(state: State, id: string, ending: Ending): StoredOperation | null {
      const operation = state.operations.find(entry => entry.id === id);
      if (held(operation)) settle(operation, ending);
      else if (!operation || operationPending(operation)) return null;
      return structuredClone(operation);
    },
  };
}
