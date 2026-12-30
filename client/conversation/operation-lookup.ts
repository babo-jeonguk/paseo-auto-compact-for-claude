import type { QueryClient } from "@tanstack/react-query";
import { operationPending, type CompactOperation } from "../../shared/rpc";
import { SECOND_MS } from "../../shared/units";
import { isDenied, readOrDenied, type Denied } from "../common/access";
import { sessionPollDelay } from "../common/cadence";

// Bound for an operation that is never found. Changes arrive through the
// subscription; a surface without one reads at the status safety cadence.
const OPERATION_LOOKUP_MS = 30 * SECOND_MS;

type ReadOperation = Pick<CompactOperation, "state"> | null | undefined;

// One read of the followed operation. A refusal is the conversation's, so it
// also takes the place of the status read earlier, with every result in it.
// Which of two overlapping reads Paseo decided last is not known: a status read
// under way is dropped and a new one decides.
export async function readFollowed<T extends object>(queryClient: QueryClient, statusKey: readonly unknown[],
  read: () => Promise<T>): Promise<T | { operation: null }> {
  const answer = await readOrDenied(read);
  if (!isDenied(answer)) return answer;
  await queryClient.cancelQueries({ queryKey: statusKey });
  queryClient.setQueryData<Denied>(statusKey, answer);
  await queryClient.invalidateQueries({ queryKey: statusKey });
  return { operation: null };
}

// What `follow` gives a render reads the start of the wait live: Refresh starts
// it over, and the poll and the clock ask before the control renders again.
export function createOperationLookup() {
  let wait: { id: string | null; since: number } | null = null;
  return {
    follow(explicitId: string | null, activeOperation: Pick<CompactOperation, "id"> | null | undefined, renderedAt: number) {
      const id = explicitId ?? activeOperation?.id ?? null;
      if (wait === null || wait.id !== id) wait = { id, since: renderedAt };
      const givenUpAt = () => (wait?.since ?? renderedAt) + OPERATION_LOOKUP_MS;
      return {
        id,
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
        restart(now: number): void { wait = { id, since: now }; },
      };
    },
  };
}
