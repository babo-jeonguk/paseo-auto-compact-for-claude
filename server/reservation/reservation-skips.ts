import { knownSkipCause, type BlockedReason, type CommandRefusal, type Row } from "../../shared/rpc";
import type { Settings } from "../../shared/settings";
import { terminal, type Job, type Observation } from "../state/model";
import { dueAt } from "../compaction/policy";

export type SkipRequest =
  | { kind: "skip"; revision: string }
  | { kind: "undo"; revision: string; skipId: string };
type SkipResult =
  | { changed: true; job: Job }
  | { changed: false; refusal: CommandRefusal };
export type InspectionDisposition =
  | { kind: "expired" | "skipped"; detail: string }
  | { kind: "blocked"; detail: string; reason: BlockedReason };
type ReservationSkips = {
  // The job a skip or undo skip leaves, or the refusal that keeps the stored
  // job as it was. Called with the job a request picked from stored state.
  command(job: Job | undefined, request: SkipRequest, agent: Observation | null, settings: Settings | null): SkipResult;
  // The undo offer and skip cause a row carries, given its final status and
  // whether an operation is active. Called when a status row is built.
  row(job: Job | undefined, agent: Observation, settings: Settings | null, shown: Row["status"],
    operationActive: boolean): Pick<Row, "undoSkip" | "skipCause">;
};

// A conversation read at another revision than the one a command names no
// longer has that reservation: skip and undo skip both refuse it as
// `reservation_changed`. One that could not be read is not evidence of change.
const readElsewhere = (agent: Observation | null, revision: string) =>
  agent !== null && agent.revision !== revision;

// The skip and undo rules for a conversation's reservation, and what a status
// row shows for them. Created once by the scheduler with its clock and ID source.
export function createReservationSkips(now: () => number, issueId: () => string): ReservationSkips {
  // Only the user's own skip keeps an undo window (`skip`): a skip caused by a
  // change drops it, so the window alone says the skip can be reversed.
  function reversibleSkip(job: Job | undefined, agent: Observation, settings: Settings | null) {
    return settings && job?.status === "skipped" && job.skip &&
      job.attemptedAt === undefined && agent.eligible && agent.idle &&
      job.revision === agent.revision && job.skip.sessionId === agent.sessionId &&
      job.activityKey === agent.activityKey &&
      job.skip.dueAt === dueAt(job.endedAt, settings) && job.skip.dueAt > now()
      ? job.skip : null;
  }
  return {
    command(job, request, agent, settings) {
      if (request.kind === "skip") {
        if (!job || job.revision !== request.revision || terminal(job) || job.status === "running" ||
            readElsewhere(agent, request.revision))
          return { changed: false, refusal: "reservation_changed" };
        const next = { ...job };
        next.status = "skipped";
        next.detail = "This reservation skipped; session policy unchanged";
        next.skipCause = "user";
        if (settings && agent?.eligible && agent.idle &&
            agent.revision === request.revision && agent.sessionId &&
            job.attemptedAt === undefined && dueAt(job.endedAt, settings) > now()) {
          next.skip = { id: issueId(), dueAt: dueAt(job.endedAt, settings), sessionId: agent.sessionId };
        } else delete next.skip;
        return { changed: true, job: next };
      }
      if (!job || job.revision !== request.revision || job.skip?.id !== request.skipId ||
          readElsewhere(agent, request.revision))
        return { changed: false, refusal: "reservation_changed" };
      if (!agent || !reversibleSkip(job, agent, settings))
        return { changed: false, refusal: "undo_expired" };
      const next = { ...job };
      next.status = "scheduled";
      next.detail = "Skip undone; original reservation time preserved";
      delete next.skip;
      delete next.skipCause;
      return { changed: true, job: next };
    },
    row(job, agent, settings, shown, operationActive) {
      const skipped = operationActive ? null : reversibleSkip(job, agent, settings);
      const skipCause = shown === "skipped"
        ? knownSkipCause(job?.skipCause) ?? (job?.skip ? "user" : undefined)
        : undefined;
      return {
        undoSkip: skipped ? { id: skipped.id, dueAt: skipped.dueAt } : null,
        ...(skipCause ? { skipCause } : {}),
      };
    },
  };
}

// The job that activity or a session state change leaves, or null when it
// leaves the record as it is. Called when a conversation reports activity.
export function afterActivity(job: Job | undefined): Job | null {
  if (!job || !((job.status === "skipped" && job.skip) ||
      (!terminal(job) && job.status !== "running"))) return null;
  const next = { ...job };
  next.status = "skipped";
  next.detail = "Activity or session state changed";
  next.skipCause = "changed";
  delete next.skip;
  return next;
}

// The job an inspection that reserves nothing leaves, with the cause and block reason that
// belong to it; a skip window is kept. Called when an inspection is applied to fresh state.
export function afterInspection(job: Job, outcome: InspectionDisposition): Job {
  const next = { ...job };
  next.status = outcome.kind;
  next.detail = outcome.detail;
  if (outcome.kind === "blocked") next.blockedReason = outcome.reason;
  else delete next.blockedReason;
  if (outcome.kind === "skipped") next.skipCause = "changed";
  else delete next.skipCause;
  return next;
}
