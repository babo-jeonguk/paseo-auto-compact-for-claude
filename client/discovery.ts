import type { PluginClientContext } from "@getpaseo/plugin/client";
import type { SessionSignals } from "./cadence";
import type { ClockTimers } from "./clock";
import type { ClientReport } from "./report";

type Paseo = PluginClientContext["paseo"];
export type DiscoveredAgent = NonNullable<ReturnType<ReturnType<Paseo["agents"]["ref"]>["current"]>>;

export interface DiscoveryOptions {
  paseo: { config: Pick<Paseo["config"], "get">; agents: Pick<Paseo["agents"], "list" | "subscribe"> };
  // Adds the controls of an eligible conversation, in the workspace it belongs to.
  register(agent: DiscoveredAgent, workspaceId: string): { remove(): void };
  // `active` is whether the app is visible when discovery is installed.
  surface: { active: boolean; onChange(listener: (active: boolean) => void): () => void };
  signals: Pick<SessionSignals, "hostReconnected" | "onSessionRecovered">;
  timers: Pick<ClockTimers, "setTimeout" | "clearTimeout">;
  report: ClientReport;
}

// Finds the conversations that get controls, and keeps them current; returns its stop.
export function installDiscovery(_options: DiscoveryOptions): () => void {
  throw new Error("not implemented");
}
