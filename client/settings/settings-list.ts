import type { UseQueryOptions } from "@tanstack/react-query";
import type { z } from "zod";
import { listRpc } from "../../shared/rpc";
import { refusalSource } from "../../shared/host";
import { isDenied, type Denied } from "../common/access";
import { listPollDelay } from "../common/cadence";
import { listKey } from "../sync/query-keys";

type ListResult = z.output<typeof listRpc.output> | (Denied & { manage: boolean });

// The Settings screen's list query: its subscription refreshes it on every
// change, and it polls itself only while that subscription is not live or its
// last read failed or was refused.
export function settingsListQuery(input: {
  hostId: string;
  read: () => Promise<ListResult>;
  live: boolean;
  active: boolean;
}): UseQueryOptions<ListResult> {
  const answer = async (): Promise<ListResult> => {
    try { return await input.read(); }
    catch (error) {
      // Only a manager reaches listRpc's handler. A refusal there concerns
      // the directory, whereas Paseo itself can refuse entry to the handler.
      const source = refusalSource(error);
      if (!source) throw error;
      return { denied: true, manage: source === "handler" };
    }
  };
  return {
    queryKey: listKey(input.hostId),
    queryFn: answer,
    refetchOnMount: "always",
    refetchInterval: query => listPollDelay({
      live: input.live,
      active: input.active,
      failed: query.state.status === "error" || isDenied(query.state.data),
    }),
  };
}
