import { operationPending, type CompactOperation } from "../shared/rpc";
import { SECOND_MS } from "../shared/units";
import { sessionPollDelay } from "./cadence";

// Bound for an operation that is never found. Changes arrive through the
// subscription; a surface without one reads at the status safety cadence.
const OPERATION_LOOKUP_MS = 30 * SECOND_MS;

/** The followed operation as last read; absent while it is not found. */
type ReadOperation = Pick<CompactOperation, "state"> | null | undefined;

// Which operation a mounted control follows and how long one that is never
// found is looked for. `follow` is asked at each render; what it gives keeps
// that render's operation but reads the start of the wait live, since Refresh
// starts it over and the poll and the clock ask before the control renders again.
export function createOperationLookup() {
  let wait: { id: string | null; since: number } | null = null;
  return {
    /** Follows the control's own operation, else the row's active one; one that was not followed before starts the wait. */
    follow(explicitId: string | null, activeOperation: Pick<CompactOperation, "id"> | null | undefined, renderedAt: number) {
      const id = explicitId ?? activeOperation?.id ?? null;
      if (wait === null || wait.id !== id) wait = { id, since: renderedAt };
      const givenUpAt = () => (wait?.since ?? renderedAt) + OPERATION_LOOKUP_MS;
      return {
        id,
        /** Whether to say the operation was not found, and when to ask that again. */
        timing(read: ReadOperation, now: number): { expired: boolean; nextAt: number | null } {
          const missing = id !== null && !read;
          return {
            // An active operation in the row says enough by itself.
            expired: missing && !activeOperation && now >= givenUpAt(),
            nextAt: missing && now < givenUpAt() ? givenUpAt() : null,
          };
        },
        pollDelay(read: ReadOperation, active: boolean, failures: number, now: number): number | false {
          if (read ? !operationPending(read) : now >= givenUpAt()) return false;
          return sessionPollDelay({ active, failures });
        },
        /** Refresh: looks for this operation for the whole time again. */
        restart(now: number): void { wait = { id, since: now }; },
      };
    },
  };
}
