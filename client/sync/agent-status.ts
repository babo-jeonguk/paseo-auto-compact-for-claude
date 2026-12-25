import type { QueryClient } from "@tanstack/react-query";
import type { AgentChanges } from "./discovery";
import { sessionKey } from "./query-keys";
import type { ClientReport } from "../common/report";
import { refetchChanged } from "./state-events";

export function bindAgentStatus(
  subscribe: AgentChanges,
  queryClient: QueryClient,
  view: { hostId: string; agentId: string },
  report: ClientReport,
): () => void {
  const mounted = new AbortController();
  const queries = { queryKey: sessionKey(view.hostId, view.agentId) };
  const unsubscribe = subscribe(view.agentId, lifetimes => {
    refetchChanged(queryClient, queries, [mounted.signal, ...lifetimes])
      .catch(error => report("conversation status", error));
  });
  return () => {
    mounted.abort();
    unsubscribe();
  };
}
