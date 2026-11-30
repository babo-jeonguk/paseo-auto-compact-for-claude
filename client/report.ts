import { createContext, useContext } from "react";
import { CLIENT_DEFECT_LIMITS, type ClientDefectEntry, type ClientDefectReport } from "../shared/rpc";
import { describe } from "../shared/describe";

// Reports a defect in the client's own background work, naming the work it
// came from, to the plugin server's one log.
export type ClientReport = (subject: string, error: unknown) => void;

type ErrorEntry = Extract<ClientDefectEntry, { kind: "error" }>;

const cut = (value: string, limit: number): string => value.slice(0, limit);

// One error in the report: what the server needs to log it, cut to the input
// contract's limits. A field it does not carry is left out.
const errorEntry = (error: Error): ErrorEntry => {
  const entry: ErrorEntry = {
    kind: "error",
    name: cut(error.name, CLIENT_DEFECT_LIMITS.name),
    message: cut(error.message, CLIENT_DEFECT_LIMITS.message),
  };
  const code: unknown = Reflect.get(error, "code");
  if (typeof code === "string" || typeof code === "number") entry.code = cut(String(code), CLIENT_DEFECT_LIMITS.code);
  if (typeof error.stack === "string") entry.stack = cut(error.stack, CLIENT_DEFECT_LIMITS.stack);
  return entry;
};

// The defect and its causes in order: an error is described, a value that is
// not an error ends the chain as its description, a cycle stops it, and so does
// the contract's cause limit.
const chainOf = (error: unknown): ClientDefectEntry[] => {
  const chain: ClientDefectEntry[] = [];
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current instanceof Error) {
    chain.push(errorEntry(current));
    seen.add(current);
    if (chain.length > CLIENT_DEFECT_LIMITS.causes) return chain;
    const cause: unknown = current.cause;
    if (cause === null || cause === undefined || seen.has(cause)) return chain;
    current = cause;
  }
  chain.push({ kind: "value", description: cut(describe(current), CLIENT_DEFECT_LIMITS.message) });
  return chain;
};

export function createClientReporter(send: (input: ClientDefectReport) => Promise<unknown>): ClientReport {
  return (subject, error) => {
    // Built before the send: a defect in serializing this report is the
    // caller's, not the host's.
    const input: ClientDefectReport = {
      subject: cut(subject, CLIENT_DEFECT_LIMITS.subject),
      chain: chainOf(error),
    };
    // A report the host does not answer is the expected host condition the
    // server's reporter also stays quiet about: it is not retried, rejected,
    // shown or printed. This is the client's one place where a host failure
    // ends with no owner.
    (async () => send(input))().catch(() => undefined);
  };
}

// The reporter for components, provided where the plugin mounts them.
export const ReporterContext = createContext<ClientReport | null>(null);

// A component used the reporter where the plugin did not mount one.
export class ReporterMissing extends Error {
  override readonly name = "ReporterMissing";
  constructor() {
    super("The client reporter is not provided here");
  }
}

export function useReport(): ClientReport {
  const report = useContext(ReporterContext);
  if (!report) throw new ReporterMissing();
  return report;
}
