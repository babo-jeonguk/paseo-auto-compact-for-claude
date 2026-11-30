import { DeadlineExceeded, Stopped } from "./deadline";
import type { ClientDefectEntry } from "../shared/rpc";

// The Paseo client's own codes for a lost connection and a request that timed
// out waiting for one (`DaemonConnectionError` in @getpaseo/client).
const HOST_CONNECTION_CODES: readonly unknown[] = ["DAEMON_CONNECTION_LOST", "DAEMON_REQUEST_TIMEOUT"];
// The host not answering: a read that timed out, the Paseo client losing its
// connection, or the client closing. Work that meets it is retried from
// durable state, so it is a condition.
export const hostUnavailable = (error: unknown) => error instanceof DeadlineExceeded ||
  (error instanceof Error && "code" in error && HOST_CONNECTION_CODES.includes(error.code)) ||
  // The Paseo client rejects with a plain Error carrying only this message.
  (error instanceof Error && error.message === "Daemon client closed");

// A defect in the plugin's client, rebuilt from the report it sent: its name,
// message, code and stack, with each cause it sent as its own ClientDefect.
export class ClientDefect extends Error {
  readonly code: string | null = null;
}
export const clientDefect = (_chain: readonly ClientDefectEntry[]): ClientDefect => {
  throw new NotImplemented();
};
// The subject a client defect is logged under: the client and the work it came from.
export const clientSubject = (_work: string): string => {
  throw new NotImplemented();
};
class NotImplemented extends Error {}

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
// Every cause of a failure with the subject it belongs to, in order: a group
// counts as its separate causes, and a cause handed over as a SubjectFailure
// belongs to that failure's subject. The one rule for attributing a failure,
// for the reporter, the test reporter and tests.
export function attributedCauses<S>(subject: S, error: unknown): [S | string, unknown][] {
  const found: [S | string, unknown][] = [];
  const take = (label: S | string, failure: unknown) => {
    for (const cause of causesOf(failure)) {
      if (cause instanceof SubjectFailure) take(cause.subject, cause.cause);
      else found.push([label, cause]);
    }
  };
  take(subject, error);
  return found;
}
export const conversationSubject = (agentId: string): string => `conversation ${agentId}`;
export const operationSubject = (operationId: string): string => `operation ${operationId}`;

// The one reporter every component reports to. A failure says what it was
// about (`subject`, the label it is logged under). A cause is logged at most
// once for a label within REPORT_REPEAT_MS, whether it recurs in a later call
// or twice in one, and one error object once whichever subject hands it over;
// a stop or an outage in between is not a success. `hostAnswered` says a call
// to the host answered; nothing the plugin reads locally says so.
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
    case "object": return value === null ? "null" : Object.prototype.toString.call(value);
  }
}

// A field a failure carries beside its message, such as a file system error's
// `code` or the `path` of the file it concerns.
const fieldOf = (error: Error, field: "code" | "path"): string => field in error ? text(Reflect.get(error, field)) : "";

// One cause is judged by what it says, including its cause chain: its name,
// message, code and the path it concerns. A new object for the same trouble
// with the same file is not logged again for the same subject, and the same
// trouble with another file is another cause.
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
    parts.push([current.name, current.message, fieldOf(current, "code"), fieldOf(current, "path")].join("\u0000"));
    current = current.cause;
  }
  return parts.join("\u0001");
}

export function createReporter(log: (subject: string, error: unknown) => void,
  options: { now: () => number; graceMs?: number }): Reporter & { teardown(error: unknown): void; dispose(): void } {
  const { now } = options;
  const graceMs = options.graceMs ?? REPORT_GRACE_MS;
  // For each label (the subject a cause is logged under), the signature of
  // every cause logged within the repeat window and when it was logged; and for
  // each error object logged within it, when. A cause leaves memory when its
  // window has passed.
  const remembered = new Map<string, Map<string, number>>();
  const objects = new WeakMap<object, number>();
  // An outage is measured, not timed by a timer: it opens at the first
  // host-unavailable cause and is logged once it has lasted the grace period.
  // A host answer closes it; the next outage is measured and logged afresh.
  let outageOpenedAt: number | null = null;
  let outageLogged = false;
  let disposed = false;
  const isObject = (cause: unknown): cause is object =>
    (typeof cause === "object" && cause !== null) || typeof cause === "function";

  const outage = (subject: string, cause: unknown, at: number) => {
    if (outageOpenedAt === null) {
      outageOpenedAt = at;
      outageLogged = false;
    }
    if (!outageLogged && at - outageOpenedAt >= graceMs) {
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
  const recent = (loggedAt: number | undefined, at: number) => loggedAt !== undefined && at - loggedAt < REPORT_REPEAT_MS;
  // Whether the label logged this cause's signature within the window; if not,
  // it is remembered as logged now.
  const repeated = (label: string, cause: unknown, at: number) => {
    const seen = signature(cause);
    let signatures = remembered.get(label);
    if (!signatures) {
      signatures = new Map<string, number>();
      remembered.set(label, signatures);
    }
    if (recent(signatures.get(seen), at)) return true;
    signatures.set(seen, at);
    return false;
  };

  // The one way a failure is logged, before and after shutdown. A group is
  // taken apart cause by cause, and a failure inside it may name the subject it
  // belongs to, which is the label it is logged under. A stop is never logged.
  // Once shutdown has begun, the host closing is expected; before, the host not
  // answering goes to the outage. Any other cause is logged unless, within the
  // repeat window, any label logged the same error object, so one failure
  // handed to several callers is logged once, or, before shutdown, the same
  // label logged the same signature, including twice in one call.
  const handle = (subject: string, failure: unknown, shuttingDown: boolean, at: number) => {
    for (const [label, cause] of attributedCauses(subject, failure)) {
      if (cause instanceof Stopped) continue;
      if (hostUnavailable(cause)) {
        if (!shuttingDown) outage(label, cause, at);
        continue;
      }
      if (isObject(cause) && recent(objects.get(cause), at)) continue;
      // Work issued before the stop fails on its own, so after shutdown began
      // only the same object is the same failure.
      if (!shuttingDown && repeated(label, cause, at)) continue;
      if (isObject(cause)) objects.set(cause, at);
      log(label, cause);
    }
  };
  const record = (subject: string, error: unknown, shuttingDown: boolean) => {
    const at = now();
    forgetOld(at);
    handle(subject, error, shuttingDown, at);
  };

  return {
    // Work issued before the stop can still fail after it.
    report: (subject, error) => record(subject, error, disposed),
    hostAnswered() {
      outageOpenedAt = null;
      outageLogged = false;
    },
    teardown(error: unknown) {
      record("shutdown", error, true);
    },
    dispose() {
      disposed = true;
    },
  };
}
