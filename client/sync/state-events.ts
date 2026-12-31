import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useSubscription } from "@getpaseo/plugin/client";
import { conversationChangedSubscription, stateChangedSubscription } from "../../shared/rpc";
import { waitAll } from "../../shared/wait-all";
import { listKey, sessionKey } from "./query-keys";
import { useReport, type ClientReport } from "../common/report";

export interface StateChangeEvent {
  agentId: string | null;
  revision: number;
}

export interface StateChangeView {
  hostId: string;
  agentId?: string;
}

export function changedQueries(event: StateChangeEvent, view: StateChangeView) {
  if (view.agentId)
    // A null event means "read everything again", which includes this
    // conversation; another conversation's change is not this surface's.
    return event.agentId === null || event.agentId === view.agentId
      ? { queryKey: sessionKey(view.hostId, view.agentId) }
      : null;
  // Every key on this host starts with the list key, so only the list itself
  // reads again; `exact` keeps the conversations on their own polls.
  return { queryKey: listKey(view.hostId), exact: true };
}

// TanStack Query reuses a first read that is still in flight, so a change heard
// during it would be lost when that read captured the state from before the
// change. A plugin RPC request cannot be stopped once sent, so instead of
// cancelling a read, each query the change touches waits for its own read in
// flight to end and then reads again; a slow read of one query does not hold up
// another. Every change that waited on the same read shares one new read
// (`cancelRefetch: false`).
export async function refetchChanged(
  queryClient: QueryClient,
  queries: NonNullable<ReturnType<typeof changedQueries>>,
  lifetimes: readonly AbortSignal[] = [],
): Promise<void> {
  const cache = queryClient.getQueryCache();
  const stopped = () => lifetimes.some(signal => signal.aborted);
  if (stopped()) return;
  await waitAll(cache.findAll(queries).map(async query => {
    const own = { queryKey: query.queryKey, exact: true };
    const waiting = queryClient.isFetching(own) > 0
      ? new Promise<void>(resolve => {
        const finish = () => {
          unsubscribe();
          for (const signal of lifetimes) signal.removeEventListener("abort", finish);
          resolve();
        };
        const unsubscribe = cache.subscribe(() => {
          if (queryClient.isFetching(own) === 0) finish();
        });
        for (const signal of lifetimes) signal.addEventListener("abort", finish);
      })
      : undefined;
    // Views told by the same delivery see the same in-flight state before any
    // of them starts the next read.
    await waiting;
    if (!stopped()) await queryClient.invalidateQueries(own, { cancelRefetch: false });
  }));
}

// The subscription's handler for `view`: each change reads again what it
// touches, and a rejection of that work goes to `report`. A query whose own
// read fails does not reject it: the query holds that failure and its screen
// shows it.
export function stateChangeHandler(queryClient: QueryClient, view: StateChangeView, report: ClientReport) {
  return (event: StateChangeEvent) => {
    const queries = changedQueries(event, view);
    if (queries) refetchChanged(queryClient, queries).catch(error => report("state changes", error));
  };
}

// Both subscriptions start with an event that has their surface read again,
// including one the app makes again after a reconnect without replaying what
// was missed, so the first event covers becoming live. While one is not live,
// the surface's safety poll covers what it would have heard.

// Every change, for a surface about the whole host.
export function useStateChanges({ hostId }: { hostId: string }): boolean {
  const queryClient = useQueryClient();
  const report = useReport();
  return useSubscription(stateChangedSubscription, {},
    stateChangeHandler(queryClient, { hostId }, report)).status === "live";
}

// One conversation's changes.
export function useConversationChanges({ hostId, agentId }: { hostId: string; agentId: string }): void {
  const queryClient = useQueryClient();
  const report = useReport();
  useSubscription(conversationChangedSubscription, { agentId },
    stateChangeHandler(queryClient, { hostId, agentId }, report));
}
