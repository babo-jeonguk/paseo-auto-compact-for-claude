import { createContext, useContext } from "react";
import { CLIENT_DEFECT_LIMITS, type ClientDefectEntry, type ClientDefectReport } from "../../shared/rpc";
import { causeChain } from "../../shared/causes";
import { describe } from "../../shared/describe";
import { accessDenied, hostDisconnected } from "../../shared/host";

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

// The defect and its causes in order, as the contract sends them: an error is
// described, a value that is not an error is its description, and the chain
// stops at a cycle or the contract's cause limit.
const chainOf = (error: unknown): ClientDefectEntry[] =>
  causeChain(error, CLIENT_DEFECT_LIMITS.causes + 1).map(value =>
    value instanceof Error
      ? errorEntry(value)
      : { kind: "value", description: cut(describe(value), CLIENT_DEFECT_LIMITS.message) });

export function createClientReporter(send: (input: ClientDefectReport) => Promise<unknown>): ClientReport {
  return (subject, error) => {
    // A refused account meets Paseo's answer, which its screen shows, not a
    // defect; this report would be refused as well.
    if (accessDenied(error)) return;
    // Built before the send: a defect in serializing this report is the
    // caller's, not the host's.
    const input: ClientDefectReport = {
      subject: cut(subject, CLIENT_DEFECT_LIMITS.subject),
      chain: chainOf(error),
    };
    // A report the host does not answer is the expected host condition the
    // server's reporter also stays quiet about, so it is not retried, shown or
    // printed, and neither is one the host refuses to take from this account.
    // Any other failure of the send is a defect with no owner in the
    // plugin and reaches the platform as an unhandled rejection.
    (async () => send(input))().catch((error: unknown) => {
      if (!hostDisconnected(error) && !accessDenied(error)) throw error;
    });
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
