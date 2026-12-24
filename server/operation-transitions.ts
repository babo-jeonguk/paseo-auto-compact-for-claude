import type { AttemptEvidence, CompactOutcome, Refusal, State, StoredOperation } from "./model";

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

export function createOperationTransitions(_now: () => number) {
  return {
    claim(_state: State, _id: string, _remembered: Ending | undefined): Claim {
      throw new TypeError("not implemented");
    },
    checkpoint(_state: State, _id: string, _evidence: AttemptEvidence): void {
      throw new TypeError("not implemented");
    },
    mark(_state: State, _id: string, _evidence: AttemptEvidence, _abandoned: AbortSignal): number {
      throw new TypeError("not implemented");
    },
    afterFault(_state: State, _id: string, _refusal: Refusal | undefined): FailureDecision {
      throw new TypeError("not implemented");
    },
    finish(_state: State, _id: string, _ending: Ending): StoredOperation | null {
      throw new TypeError("not implemented");
    },
  };
}
export function pendingRetryAt(_record: StoredOperation, _remembered: boolean, _at: number): number | null {
  throw new TypeError("not implemented");
}
export function expiredUnsent(_request: Pick<StoredOperation, "sendBy" | "deliveryExpiresAt">, _at: number): boolean {
  throw new TypeError("not implemented");
}
export function inspectionRecord(_stored: StoredOperation, _latest: AttemptEvidence | undefined): StoredOperation {
  throw new TypeError("not implemented");
}
