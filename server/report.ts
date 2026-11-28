import { DeadlineExceeded, Stopped } from "./deadline";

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
  }
}
export const conversationSubject = (agentId: string): string => `conversation ${agentId}`;
export const operationSubject = (operationId: string): string => `operation ${operationId}`;

// The owner every component reports to: what failed (`subject`) and why.
// `cleared` says the subject succeeded, `ended` that it and every subject
// under it are over, and `hostAnswered` that a host call answered.
export interface Reporter {
  report(subject: string, error: unknown, owner?: string): void;
  cleared(subject: string): void;
  ended(subject: string): void;
  hostAnswered(): void;
}

// A cause's text for its signature. A value that is not an error is
// represented without relying on Object's default stringification.
function text(value: unknown): string {
  switch (typeof value) {
    case "string": return value;
    case "number":
    case "boolean":
    case "bigint":
    case "undefined": return String(value);
    case "symbol": return value.toString();
    case "function": return value.name;
    default: return value === null ? "null" : Object.prototype.toString.call(value);
  }
}

// An error's `code`, when a failure carries one (a file system error does).
const codeOf = (error: Error): unknown => "code" in error ? error.code : undefined;

// One cause is judged by what it says, including its cause chain, so a new
// object for the same trouble is not logged again for the same subject.
function signature(cause: unknown): string {
  const parts: string[] = [];
  const seen = new Set<unknown>();
  let current: unknown = cause;
  while (current !== null && current !== undefined && !seen.has(current)) {
    seen.add(current);
    if (!(current instanceof Error)) {
      parts.push(text(current));
      break;
    }
    const code = codeOf(current);
    parts.push([current.name, current.message, code === undefined ? "" : text(code)].join("\u0000"));
    current = current.cause;
  }
  return parts.join("\u0001");
}

export function createReporter(log: (subject: string, error: unknown) => void,
  options: { now?: () => number; graceMs?: number } = {}): Reporter & { teardown(error: unknown): void; dispose(): void } {
  const now = options.now ?? Date.now;
  const graceMs = options.graceMs ?? REPORT_GRACE_MS;
  // Per subject, the signatures of its last report: the same trouble recurring
  // (a read failing every tick) is logged once until it changes or the subject
  // succeeds. The map only holds subjects this instance has reported on.
  const remembered = new Map<string, Set<string>>();
  // An outage is measured, not timed by a timer: it opens at the first
  // host-unavailable cause and is logged once it has lasted the grace period.
  // A host answer closes it; the next outage is measured and logged afresh.
  let outageOpenedAt: number | null = null;
  let outageLogged = false;
  // Teardown hands the same failure over from several owners; log each object once.
  const logged = new Set<unknown>();
  let disposed = false;

  const record = (subject: string, error: unknown) => {
    for (const cause of causesOf(error)) {
      // Taken apart as before shutdown, so a stop inside a subject's failure stays quiet.
      if (cause instanceof SubjectFailure) { record(cause.subject, cause.cause); continue; }
      if (cause instanceof Stopped || hostUnavailable(cause) || logged.has(cause)) continue;
      logged.add(cause);
      log(subject, cause);
    }
  };

  const outage = (subject: string, cause: unknown) => {
    if (outageOpenedAt === null) {
      outageOpenedAt = now();
      outageLogged = false;
    }
    if (!outageLogged && now() - outageOpenedAt >= graceMs) {
      outageLogged = true;
      log(subject, cause);
    }
  };

  const report = (subject: string, error: unknown) => {
    if (disposed) {
      // Work already issued still fails after shutdown; it is logged once as
      // itself, under the subject that handed it over.
      record(subject, error);
      return;
    }
    const touched = new Map<string, Set<string>>();
    const handle = (owner: string, failure: unknown) => {
      // Every subject the call mentions remembers exactly what this call had
      // for it, so a quiet call (only a stop or an outage) clears old entries.
      let signatures = touched.get(owner);
      if (!signatures) {
        signatures = new Set<string>();
        touched.set(owner, signatures);
      }
      for (const cause of causesOf(failure)) {
        // A failure that names its own subject belongs there, not to the group.
        if (cause instanceof SubjectFailure) {
          handle(cause.subject, cause.cause);
          continue;
        }
        if (cause instanceof Stopped) continue;
        if (hostUnavailable(cause)) {
          outage(owner, cause);
          continue;
        }
        const seen = signature(cause);
        const repeated = signatures.has(seen) || remembered.get(owner)?.has(seen) === true;
        signatures.add(seen);
        if (!repeated) log(owner, cause);
      }
    };
    handle(subject, error);
    // The last report decides what recurs: a cause logged by this call, or one
    // held back because the previous call had it, is remembered for next time.
    for (const [owner, signatures] of touched) remembered.set(owner, signatures);
  };

  return {
    report,
    cleared(subject: string) {
      remembered.delete(subject);
    },
    ended(subject: string) {
      remembered.delete(subject);
      const under = `${subject} `;
      for (const owner of remembered.keys()) {
        if (owner.startsWith(under)) remembered.delete(owner);
      }
    },
    hostAnswered() {
      outageOpenedAt = null;
      outageLogged = false;
    },
    teardown(error: unknown) {
      record("shutdown", error);
    },
    dispose() {
      disposed = true;
    },
  };
}
