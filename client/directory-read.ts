import type { DiscoveredAgent } from "./discovery";

type Entries = Iterable<{ readonly agent: DiscoveredAgent }>;

type PillChange =
  | { kind: "remove"; agentId: string }
  | { kind: "reconcile"; agent: DiscoveredAgent };

export interface DirectorySelection {
  pillChanges(registeredIds: Iterable<string>): Iterable<PillChange>;
  statusIds(listenerIds: Iterable<string>): Iterable<string>;
  readonly confirmsHost: boolean;
}

export interface DirectoryRead {
  addPage(entries: Entries): void;
  finish(coverage: "complete" | "partial"): DirectorySelection;
}

class NotImplemented extends Error {}

export function directoryRead(firstSnapshotEntries: Entries | undefined,
  pendingLive: ReadonlyMap<string, unknown> | undefined): DirectoryRead {
  throw new NotImplemented(`${firstSnapshotEntries === undefined} ${pendingLive?.size}`);
}
