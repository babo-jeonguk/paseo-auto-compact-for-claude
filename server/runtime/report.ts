import { formatWithOptions } from "node:util";
import { HostTimeout, Stopped, WindowEnded } from "./deadline";
import { CLIENT_DEFECT_LIMITS, type ClientDefectEntry } from "../../shared/rpc";
import { causeChain } from "../../shared/causes";
import { describe } from "../../shared/describe";
import { hostDisconnected } from "../../shared/host";
import { HOUR_MS, SECOND_MS } from "../../shared/units";

// How deep a logged error and its causes are printed: deep enough for every
// cause a client report carries.
export const LOGGED_CAUSE_DEPTH = CLIENT_DEFECT_LIMITS.causes;
// The one line a failure is logged as: the error object itself, printed deep
// enough that a client defect keeps every cause it sent whole.
export function logLine(subject: string, error: unknown): string {
  return formatWithOptions({ depth: LOGGED_CAUSE_DEPTH }, "[auto-compact-for-claude]", subject, error);
}
// A defect in the plugin's client, rebuilt from the report it sent: its name,
// message, code and stack, with each cause it sent as its own ClientDefect.
export class ClientDefect extends Error {
  readonly code: string | null;
  constructor(entry: ClientDefectEntry, cause?: ClientDefect) {
    super(entry.kind === "error" ? entry.message : entry.description,
      cause === undefined ? undefined : { cause });
    // The name is the client error's own, so the log line and the reporter's
    // deduplication (name, message, code over the cause chain) read as the
    // client's error; the type marks it as a client defect.
    if (entry.kind === "error") {
      this.name = entry.name;
      this.code = entry.code ?? null;
      // V8 and Hermes start a stack with the "name: message" line that
      // Error.prototype.toString builds; JavaScriptCore and SpiderMonkey list
      // frames only, so the line is put back at this read boundary.
      const header = Error.prototype.toString.call(this);
      const stack = entry.stack;
      if (stack === undefined) this.stack = header;
      else if (stack === header || stack.startsWith(`${header}\n`)) this.stack = stack;
      else if (header === "") this.stack = stack;
      else this.stack = `${header}\n${stack}`;
    } else {
      this.name = "ClientDefect";
      this.code = null;
      this.stack = `ClientDefect: ${entry.description}`;
    }
  }
}
// The client's defect, rebuilt innermost first: each cause is built before the
// entry it belongs to, as the cause of the one before it. The contract sends at
// least the defect itself.
export const clientDefect = (chain: readonly ClientDefectEntry[]): ClientDefect => {
  let built = new ClientDefect(chain[chain.length - 1]);
  for (let index = chain.length - 2; index >= 0; index--) built = new ClientDefect(chain[index], built);
  return built;
};
// The subject a client defect is logged under: the client and the work it came from.
export const clientSubject = (work: string): string => `client ${work}`;

// The host not answering: a host call that timed out, the Paseo client losing
// its connection, or the client closing. Work that meets it is retried from
// durable state, so it is a condition.
export const hostUnavailable = (error: unknown) =>
  // A client error that carries a host connection code or the closed-client
  // message is a client defect being reported, not this server's host
  // connection, so it is logged at once and opens no outage.
  error instanceof ClientDefect ? false :
  error instanceof HostTimeout || hostDisconnected(error);

// Every cause of a group, recursively; anything else is its own single cause.
// The one rule for taking a group apart, for the reporter and the worker.
export const causesOf = (error: unknown): unknown[] =>
  error instanceof AggregateError ? error.errors.flatMap(causesOf) : [error];
// Paseo refused the account a request came from. That is the request's answer
// and never a fault, so nothing logs it. Only the connection the account made
// the request on raises it (server/paseo/gateway.ts); `cause` is Paseo's own
// refusal, where it gave one. Its code is a refusal's, so an attempt it ends is
// classified as one.
export class AccountDenied extends Error {
  override readonly name = "AccountDenied";
  readonly code = "access_denied";
  constructor(cause?: unknown) {
    super("Paseo refused the account that requested this", cause === undefined ? undefined : { cause });
  }
}

// How long a logged cause stays quiet for the same subject before it is logged
// again: a recurring failure is logged about 24 times a day at most, and a
// recurrence after recovery shows within the hour.
export const REPORT_REPEAT_MS = HOUR_MS;
// How long the host may stay unavailable before it is reported.
export const REPORT_GRACE_MS = 30 * SECOND_MS;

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
// The refusal of the account among a failure's causes, if any.
export const accountDenial = (error: unknown): AccountDenied | undefined =>
  attributedCauses(null, error).map(([, cause]) => cause).find(cause => cause instanceof AccountDenied);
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

// A field a failure carries beside its message, such as a file system error's
// `code` or the `path` of the file it concerns.
const fieldOf = (error: Error, field: "code" | "path"): string => field in error ? describe(Reflect.get(error, field)) : "";

// One cause is judged by what it says, including its cause chain: its name,
// message, code and the path it concerns, with a value that is not an error
// judged by its own text. A new object for the same trouble with the same file
// is not logged again for the same subject, and the same trouble with another
// file is another cause.
function signature(cause: unknown): string {
  return causeChain(cause).map(current => current instanceof Error
    ? [current.name, current.message, fieldOf(current, "code"), fieldOf(current, "path")].join("\u0000")
    : describe(current)).join("\u0001");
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
  // belongs to, which is the label it is logged under. A stop, an ended wait or
  // a refused account is never logged: none is a failure.
  // Once shutdown has begun, the host closing is expected; before, the host not
  // answering goes to the outage. Any other cause is logged unless, within the
  // repeat window, any label logged the same error object, so one failure
  // handed to several callers is logged once, or, before shutdown, the same
  // label logged the same signature, including twice in one call.
  const handle = (subject: string, failure: unknown, shuttingDown: boolean, at: number) => {
    for (const [label, cause] of attributedCauses(subject, failure)) {
      if (cause instanceof Stopped || cause instanceof WindowEnded || cause instanceof AccountDenied) continue;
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
