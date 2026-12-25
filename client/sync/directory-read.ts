import type { PluginClientContext } from "@getpaseo/plugin/client";

type Paseo = PluginClientContext["paseo"];
export type DiscoveredAgent = NonNullable<ReturnType<ReturnType<Paseo["agents"]["ref"]>["current"]>>;

type Entries = Iterable<{ readonly agent: DiscoveredAgent }>;

type PillChange =
  | { kind: "remove"; agentId: string }
  | { kind: "reconcile"; agent: DiscoveredAgent };

export interface DirectorySelection {
  // Decides the control changes a complete read applies: removes for registered
  // IDs no page listed, then reconciles for each listed agent. Updates received
  // while pagination was waiting run next in delivery order, so each step skips
  // IDs that are pending at that moment and the read cannot temporarily undo them.
  pillChanges(registeredIds: Iterable<string>): Iterable<PillChange>;
  // Decides which conversations' views to tell after a snapshot, leaving those
  // with a pending update to that update; a plain list tells none. A partial
  // snapshot can tell us about agents we saw, even when a later failed read
  // prevents us from proving omissions or announcing recovery.
  statusIds(listenerIds: Iterable<string>): Iterable<string>;
  // Whether the read proves the host is connected: only a complete
  // snapshot does, even an empty one.
  readonly confirmsHost: boolean;
}

export interface DirectoryRead {
  addPage(entries: Entries): void;
  finish(coverage: "complete" | "partial"): DirectorySelection;
}

// Decides which controls a directory read adds or removes, which views it
// tells, and whether it confirms the host is connected.
export function directoryRead(firstSnapshotEntries: Entries | undefined,
  pendingLive: ReadonlyMap<string, unknown> | undefined): DirectoryRead {
  const snapshot = firstSnapshotEntries !== undefined;
  const agents = new Map<string, DiscoveredAgent>();
  const addPage = (entries: Entries) => {
    for (const { agent } of entries) agents.set(agent.id, agent);
  };
  if (firstSnapshotEntries) addPage(firstSnapshotEntries);
  const isPending = (agentId: string) => pendingLive?.has(agentId) ?? false;

  return {
    addPage,
    finish(coverage) {
      const complete = coverage === "complete";
      return {
        *pillChanges(registeredIds) {
          if (!complete) return;
          for (const agentId of registeredIds) {
            if (!agents.has(agentId) && !isPending(agentId)) yield { kind: "remove", agentId };
          }
          for (const [agentId, agent] of agents) {
            if (!isPending(agentId)) yield { kind: "reconcile", agent };
          }
        },
        *statusIds(listenerIds) {
          if (!snapshot) return;
          for (const agentId of [...listenerIds]) {
            if (isPending(agentId)) continue;
            if (complete || agents.has(agentId)) yield agentId;
          }
        },
        confirmsHost: snapshot && complete,
      };
    },
  };
}
