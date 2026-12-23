import type { Refusal } from "./model";

// How a run's caught failures are settled once the worker decided, and saved,
// what happens to the request: `report` when nothing carries them on,
// `refused` when the request ends as refused, `carry` when it is retried or
// expires.
export type Route = "report" | "refused" | "carry";
export type Caught = {
  readonly refusal: Refusal | undefined;
  conclude(route: Route): void;
};
export type AttemptFailures = {
  readonly late: (error: unknown) => void;
  caught(error: unknown): Caught;
  end(): void;
};
export type OperationFailures = {
  attempt(id: string): AttemptFailures;
  terminalWriteReturned(id: string, disposition: "expired" | "forget"): void;
  stop(): void;
};

class NotImplemented extends Error {}

export function createOperationFailures(_live: () => boolean,
  _reportOperation: (id: string, error: unknown) => void): OperationFailures {
  throw new NotImplemented();
}
