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

// How long a logged cause stays quiet for the same subject before it is logged
// again: a recurring failure is logged about 24 times a day at most, and a
// recurrence after recovery shows within the hour.
export const REPORT_REPEAT_MS = 60 * 60_000;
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

// The one reporter every component reports to. A failure says what it was
// about (`subject`, the label it is logged under). A cause is logged at most
// once for a label within REPORT_REPEAT_MS, whether it recurs in a later call
// or twice in one; a stop or an outage in between is not a success.
// `hostAnswered` says a host call answered.
export interface Reporter {
  report(subject: string, error: unknown): void;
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
  // For each label (the subject a cause is logged under), the signature of
  // every cause logged within the repeat window and when it was logged. A
  // cause leaves memory when its window has passed.
  const remembered = new Map<string, Map<string, number>>();
  // An outage is measured, not timed by a timer: it opens at the first
  // host-unavailable cause and is logged once it has lasted the grace period.
  // A host answer closes it; the next outage is measured and logged afresh.
  let outageOpenedAt: number | null = null;
  let outageLogged = false;
  // After shutdown, an error object is logged at most once, whichever subject
  // hands it over; a primitive has no identity and is judged by its signature
  // alone. Work issued before the stop still fails afterwards.
  const logged = new WeakSet<object>();
  let disposed = false;
  const isObject = (cause: unknown): cause is object =>
    (typeof cause === "object" && cause !== null) || typeof cause === "function";
  const logOnce = (subject: string, cause: unknown) => {
    if (isObject(cause)) {
      if (logged.has(cause)) return;
      logged.add(cause);
    }
    log(subject, cause);
  };

  const record = (subject: string, error: unknown) => {
    for (const cause of causesOf(error)) {
      if (cause instanceof SubjectFailure) { record(cause.subject, cause.cause); continue; }
      if (cause instanceof Stopped || hostUnavailable(cause)) continue;
      logOnce(subject, cause);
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

  // One pass over what was logged, dropping every entry whose window has
  // passed, so memory holds about one window of causes per label.
  const forgetOld = (at: number) => {
    for (const [label, signatures] of remembered) {
      for (const [seen, loggedAt] of signatures)
        if (at - loggedAt >= REPORT_REPEAT_MS) signatures.delete(seen);
      if (signatures.size === 0) remembered.delete(label);
    }
  };

  const report = (subject: string, error: unknown) => {
    if (disposed) {
      record(subject, error);
      return;
    }
    const at = now();
    forgetOld(at);
    // A failure inside a group may name the subject it belongs to, which is
    // the label it is logged under.
    const handle = (label: string, failure: unknown) => {
      for (const cause of causesOf(failure)) {
        if (cause instanceof SubjectFailure) {
          handle(cause.subject, cause.cause);
          continue;
        }
        if (cause instanceof Stopped) continue;
        if (hostUnavailable(cause)) {
          outage(label, cause);
          continue;
        }
        const seen = signature(cause);
        let signatures = remembered.get(label);
        if (!signatures) {
          signatures = new Map<string, number>();
          remembered.set(label, signatures);
        }
        // A cause this label logged within the window is not logged again,
        // including one the same call met earlier.
        if (signatures.has(seen)) continue;
        signatures.set(seen, at);
        log(label, cause);
      }
    };
    handle(subject, error);
  };

  return {
    report,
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
