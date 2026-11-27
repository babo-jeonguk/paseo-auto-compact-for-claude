import { DeadlineExceeded } from "./deadline";

// The host not answering: a read that timed out, or Paseo's client closing.
// Work that meets it is retried from durable state, so it is a condition.
export const hostUnavailable = (error: unknown) => error instanceof DeadlineExceeded ||
  // The Paseo client rejects with a plain Error carrying only this message.
  (error instanceof Error && error.message === "Daemon client closed");

// Every cause of a group, recursively; anything else is its own single cause.
// The one rule for taking a group apart, for the reporter and the worker.
export const causesOf = (error: unknown): unknown[] =>
  error instanceof AggregateError ? error.errors.flatMap(causesOf) : [error];

// How long the host may stay unavailable before it is reported.
export const REPORT_GRACE_MS = 30_000;

// A failure inside a group that belongs to another subject than the group's,
// such as one conversation's read in an observation pass.
export class SubjectFailure extends Error {
  readonly subject: string;
  constructor(subject: string, cause: unknown) {
    super(`${subject} failed`, { cause });
    this.subject = subject;
    throw new Error("not implemented");
  }
}
export const conversationSubject = (agentId: string): string => { throw new Error(`not implemented: ${agentId}`); };
export const operationSubject = (operationId: string): string => { throw new Error(`not implemented: ${operationId}`); };

// The owner every component reports to: what failed (`subject`) and why.
// `cleared` says the subject succeeded, `ended` that it and every subject
// under it are over, and `hostAnswered` that a host call answered.
export interface Reporter {
  report(subject: string, error: unknown): void;
  cleared(subject: string): void;
  ended(subject: string): void;
  hostAnswered(): void;
}

export function createReporter(log: (subject: string, error: unknown) => void,
  options: { now?: () => number; graceMs?: number } = {}): Reporter & { teardown(error: unknown): void; dispose(): void } {
  throw new Error(`not implemented: ${typeof log} ${JSON.stringify(options)}`);
}
