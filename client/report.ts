import { createContext, useContext } from "react";
import type { ClientDefectReport } from "../shared/rpc";

// Reports a defect in the client's own background work, naming the work it
// came from, to the plugin server's one log.
export type ClientReport = (subject: string, error: unknown) => void;

export function createClientReporter(_send: (input: ClientDefectReport) => Promise<unknown>): ClientReport {
  throw new Error("not implemented");
}

// The reporter for components, provided where the plugin mounts them.
export const ReporterContext = createContext<ClientReport | null>(null);

export function useReport(): ClientReport {
  const report = useContext(ReporterContext);
  if (!report) throw new Error("not implemented");
  return report;
}
