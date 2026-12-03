import type { QueryClient } from "@tanstack/react-query";
import type { AgentChanges } from "./discovery";
import type { ClientReport } from "./report";

export function bindAgentStatus(
  _subscribe: AgentChanges,
  _queryClient: QueryClient,
  _view: { hostId: string; agentId: string },
  _report: ClientReport,
): () => void {
  throw new Error("not implemented");
}
