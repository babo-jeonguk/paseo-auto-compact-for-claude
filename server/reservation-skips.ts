import type { BlockedReason, CommandRefusal, Row } from "../shared/rpc";
import type { Settings } from "../shared/settings";
import type { Job, Observation } from "./model";

type SkipRequest =
  | { kind: "skip"; revision: string }
  | { kind: "undo"; revision: string; skipId: string };
type SkipResult =
  | { changed: true; job: Job }
  | { changed: false; refusal: CommandRefusal };
export type InspectionDisposition =
  | { kind: "expired" | "skipped"; detail: string }
  | { kind: "blocked"; detail: string; reason: BlockedReason };
type ReservationSkips = {
  command(job: Job | undefined, request: SkipRequest, agent: Observation | null, settings: Settings | null): SkipResult;
  row(job: Job | undefined, agent: Observation, settings: Settings | null, shown: Row["status"],
    operationActive: boolean): Pick<Row, "undoSkip" | "skipCause">;
};
class NotImplemented extends Error {}

export function createReservationSkips(now: () => number, issueId: () => string): ReservationSkips {
  throw new NotImplemented(`${now()} ${issueId()}`);
}
export function afterActivity(job: Job | undefined): Job | null {
  throw new NotImplemented(job?.agentId);
}
export function afterInspection(job: Job, outcome: InspectionDisposition): Job {
  throw new NotImplemented(`${job.agentId} ${outcome.kind}`);
}
