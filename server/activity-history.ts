import type { CompactResult } from "../shared/rpc";
import type { Observation, State, StoredOperation } from "./model";

type Activity = Pick<Observation, "agentId" | "revision" | "sessionId" | "activityKey">;
type ExistingAnswer = Pick<CompactResult, "status" | "detail" | "operationId" | "operation"> & { code: "existing" };

export function compactNowHistory(_state: State, _agent: Activity): ExistingAnswer | null {
  throw new TypeError("not implemented");
}
export function automaticHistory(_state: State, _agent: Activity): string | undefined {
  throw new TypeError("not implemented");
}
export function syncJobs(_state: State): State {
  throw new TypeError("not implemented");
}
export function retireOperations(_state: State, _retired: readonly StoredOperation[]): void {
  throw new TypeError("not implemented");
}
