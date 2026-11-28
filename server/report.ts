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

// How long a logged cause stays quiet for the same subject before it is logged again.
export const REPORT_REPEAT_MS = 0;
// How long the host may stay unavailable before it is reported.
export const REPORT_GRACE_MS = 30_000;

// A failure inside a group that belongs to another subject than the group's,
// such as one conversation's read in an observation pass.
export class SubjectFailure extends Error {
  readonly subject: string;
  readonly owner?: string;
  constructor(subject: string, cause: unknown, owner?: string) {
    super(`${subject} failed`, { cause });
    this.subject = subject;
    if (owner !== undefined) this.owner = owner;
  }
}
export const conversationSubject = (agentId: string): string => `conversation ${agentId}`;
export const operationSubject = (operationId: string): string => `operation ${operationId}`;

// The one reporter every component reports to. A failure says what it was
// about (`subject`, the label it is logged under) and which work owns it
// (`owner`, the subject by default). An owner remembers the causes it has
// reported for each label: a cause is logged once until its owner clears, and
// a stop or an outage in between is not a success. `cleared` says an owner
// succeeded, `ended` that a subject and every subject under it are over, and
// `hostAnswered` that a host call answered.
export interface Reporter {
  report(subject: string, error: unknown, owner?: string): void;
  cleared(owner: string): void;
  ended(subject: string): void;
  hostAnswered(): void;
}

// A fire-and-forget work's outcome: a failure is reported under `subject`,
// attributed to `owner`; a fulfilment clears what that owner reported.
export function reportOutcome(reporter: Reporter, subject: string, work: Promise<unknown>,
  owner: string = subject): Promise<void> {
  return work.then(() => reporter.cleared(owner), error => reporter.report(subject, error, owner));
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
  // Per owner, what it has reported: for each label (the subject a cause is
  // logged under), every signature it has reported since the owner last
  // cleared. A cause accumulates, so a repeat is not logged again even after a
  // different cause in between; a stop or an outage is not a success. A cause
  // leaves memory only when its owner clears, or when its subject ends.
  const remembered = new Map<string, Map<string, Set<string>>>();
  // An outage is measured, not timed by a timer: it opens at the first
  // host-unavailable cause and is logged once it has lasted the grace period.
  // A host answer closes it; the next outage is measured and logged afresh.
  let outageOpenedAt: number | null = null;
  let outageLogged = false;
  // An error object is logged at most once, whichever owner hands it over; a
  // primitive has no identity and is judged by its signature alone.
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
      // Taken apart as before shutdown, so a stop inside a subject's failure stays quiet.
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

  const report = (subject: string, error: unknown, owner: string = subject) => {
    if (disposed) {
      // Work already issued still fails after shutdown; it is logged once as
      // itself, under the subject that handed it over.
      record(subject, error);
      return;
    }
    // A failure inside a group may name the work it belongs to; its subject
    // stays the label it is logged under.
    const handle = (label: string, failure: unknown, at: string) => {
      for (const cause of causesOf(failure)) {
        if (cause instanceof SubjectFailure) {
          handle(cause.subject, cause.cause, cause.owner ?? at);
          continue;
        }
        if (cause instanceof Stopped) continue;
        if (hostUnavailable(cause)) {
          outage(label, cause);
          continue;
        }
        const seen = signature(cause);
        let labels = remembered.get(at);
        if (!labels) {
          labels = new Map<string, Set<string>>();
          remembered.set(at, labels);
        }
        let signatures = labels.get(label);
        if (!signatures) {
          signatures = new Set<string>();
          labels.set(label, signatures);
        }
        // A cause this owner already reported under this label is not logged
        // again, including one the same call met earlier.
        if (signatures.has(seen)) continue;
        signatures.add(seen);
        logOnce(label, cause);
      }
    };
    handle(subject, error, owner);
  };

  return {
    report,
    cleared(owner: string) {
      remembered.delete(owner);
    },
    ended(subject: string) {
      const under = `${subject} `;
      for (const [owner, labels] of remembered) {
        if (owner === subject || owner.startsWith(under)) {
          remembered.delete(owner);
          continue;
        }
        for (const label of labels.keys()) {
          if (label === subject || label.startsWith(under)) labels.delete(label);
        }
        if (labels.size === 0) remembered.delete(owner);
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
