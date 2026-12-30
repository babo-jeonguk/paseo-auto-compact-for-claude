import { LocalTimeout, waitEnded, WindowEnded } from "../runtime/deadline";
import { Refusal } from "../state/model";
import { accountDenial, AccountDenied, causesOf } from "../runtime/report";

// Where a failure a run throws, or its work meets late, goes: to the log, or to
// the run's request as the cause it carries. The worker decides and saves what
// happens to the request, and says so here.

// What the worker decided for a run that failed: `report` when no decision of
// this run is known to be saved, `refused` before the refusal is written, and
// `carry` for a saved retry before it is armed, or for an expiry before that is
// written.
type Route = "report" | "refused" | "carry";
type Caught = {
  // The refusal among the thrown failures, if any.
  readonly refusal: Refusal | undefined;
  // Paseo's refusal of the account that asked, if any: the caller's answer.
  readonly denial: AccountDenied | undefined;
  // Called once. The cause is chosen now, so failures met since the catch count.
  conclude(route: Route): void;
};
type AttemptFailures = {
  // Takes a failure of this run's work that no wait of it received, however
  // late: after `end` and after `stop` too.
  readonly late: (error: unknown) => void;
  // What the run threw, given before anything else is awaited.
  caught(error: unknown): Caught;
  // The run is over.
  end(): void;
};
type OperationFailures = {
  // One run of request `id`, from before its first await.
  attempt(id: string): AttemptFailures;
  // The request's final write returned, and a write that failed does not call
  // this: its cause is kept for the next one. `expired` reports the cause the
  // request still carries, if any; `forget` drops it.
  terminalWriteReturned(id: string, disposition: "expired" | "forget"): void;
  // The worker's lifetime has ended.
  stop(): void;
};

// A condition that ends an attempt with nothing sent, and never a fault.
const isRefusal = (failure: unknown): failure is Refusal =>
  failure instanceof Refusal || failure instanceof AccountDenied;

export function createOperationFailures(live: () => boolean,
  reportOperation: (id: string, error: unknown) => void): OperationFailures {
  // The cause each request carries toward its expiry: the fault its last run
  // ended with. The next run's cause replaces it, since only the fault that
  // finally ends a request is reported; a run whose retry is not known to be
  // saved reports its own at once and leaves this one. It is reported once,
  // when the request expires or when this worker stops first and leaves the
  // request to the next instance. Kept across a failed save. `cause` is null
  // when what the run met is already in the log. `provisional` while the last
  // run may still meet a failure that takes its place: nothing is left to
  // report, it only marks a wait's end, or it is an earlier run's, kept because
  // this one only ran out of time.
  type Cause = { error: unknown } | null;
  const causes = new Map<string, { cause: Cause; provisional: boolean }>();
  // From its classification on, a run's cause is its request's. A stopped
  // worker carries nothing to a later expiry, so it reports it at once.
  const handOver = (id: string, cause: Cause) => {
    const earlier = causes.get(id);
    if (cause?.error instanceof WindowEnded && earlier) causes.set(id, { cause: earlier.cause, provisional: true });
    else if (live()) causes.set(id, { cause, provisional: cause === null || waitEnded(cause.error) });
    else if (cause) reportOperation(id, cause.error);
  };
  // A failure the run's work met takes the place of a provisional cause; any
  // other can no longer become the cause, and is reported at once. Local work
  // that did not finish is always reported at once, so it leaves nothing to
  // report in the place it takes, which a later failure can still take.
  const carry = (id: string, error: unknown) => {
    const timedOut = error instanceof LocalTimeout;
    const replaces = causes.get(id)?.provisional === true && !waitEnded(error);
    if (replaces) causes.set(id, timedOut ? { cause: null, provisional: true } : { cause: { error }, provisional: false });
    if (!replaces || timedOut) reportOperation(id, error);
  };
  return {
    attempt(id) {
      // A fault this attempt's work meets after a wait on it ended joins the run
      // while it is going, and its request once the run handed its cause over;
      // after the run ended, it is reported at once. A refusal is a condition the
      // run classifies itself; the reporter keeps the plugin's own stop quiet. A
      // failure of the attempt's cleanup never explains its outcome, so it is
      // reported when it happens.
      let ended = false;
      let handed = false;
      let sawLocal = false;
      const joined: unknown[] = [];
      const reportError = (error: unknown) => reportOperation(id, error);
      // Local work that did not finish is reported as it arrives: a stuck disk can
      // hold every later save of this run too.
      const noteLocal = (failure: LocalTimeout) => {
        reportError(failure);
        sawLocal = true;
      };
      // A group of failures counts as its separate failures.
      const late = (error: unknown) => {
        for (const failure of causesOf(error)) {
          if (isRefusal(failure)) continue;
          if (failure instanceof LocalTimeout) {
            if (ended || !handed) noteLocal(failure);
            else carry(id, failure);
            continue;
          }
          if (ended) reportError(failure);
          else if (handed) carry(id, failure);
          else joined.push(failure);
        }
      };
      return {
        late,
        caught(error) {
          // Local work that did not finish is reported as soon as it is met,
          // before this run's classification can be held by the same work.
          for (const failure of causesOf(error)) {
            if (failure instanceof LocalTimeout) noteLocal(failure);
          }
          // The run's cause: its own fault, or the first failure its work met in
          // place of a wait's own end, which then only marks the wait's end. A
          // refusal is a condition, never a cause. Local work that did not finish
          // is already reported and leaves nothing (null) to hand over. Every
          // other failure the run met can no longer become a cause, so it is
          // reported now, as is the cause of a run that does not hand it to its
          // request: dropping either would hide a defect.
          // A combined read can group a refusal with other failures; the refusal
          // still decides the attempt, and those failures still reach their owner.
          const refusal = causesOf(error).find(isRefusal);
          const settle = (): Cause => {
            const met = [...causesOf(error).filter(failure => !isRefusal(failure) && !(failure instanceof LocalTimeout)),
              ...joined.splice(0)];
            const at = met.findIndex(fault => !waitEnded(fault));
            if (at >= 0) {
              met.forEach((fault, index) => { if (index !== at && !waitEnded(fault)) reportError(fault); });
              return { error: met[at] };
            }
            return !sawLocal && met.length ? { error: met[0] } : null;
          };
          return {
            refusal,
            denial: accountDenial(error),
            conclude(route) {
              if (route === "refused") {
                // A refusal is not a fault, but a fault that joined it still is:
                // with no cause handed over, every other failure is reported as
                // the run ends.
                const settled = settle();
                if (settled && !waitEnded(settled.error)) reportError(settled.error);
              } else if (route === "report") {
                const settled = settle();
                if (settled) reportError(settled.error);
              } else {
                // Handed over before the terminal write, so a failed save keeps
                // it for the expiry written again later. It is reported if the
                // request expires, and never again by this run.
                handOver(id, settle());
                handed = true;
              }
            },
          };
        },
        end() {
          ended = true;
          for (const fault of joined.splice(0)) reportError(fault);
        },
      };
    },
    terminalWriteReturned(id, disposition) {
      // Read once the terminal write has landed, so a fault met during it counts.
      const cause = causes.get(id)?.cause;
      causes.delete(id);
      if (disposition === "expired" && cause) reportOperation(id, cause.error);
    },
    stop() {
      // Requests waiting here go on in the next instance, which never sees the
      // causes they carry, so they are reported now under their operations.
      for (const [id, { cause }] of causes) if (cause) reportOperation(id, cause.error);
      causes.clear();
    },
  };
}
