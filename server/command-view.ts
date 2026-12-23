import type { PluginHookEvents } from "@getpaseo/plugin/server";
import type { GatewayTimelineEvent, GatewayTimelinePage } from "./host";

type End = PluginHookEvents["agent.turn.after"];
export type CommandPin = Readonly<{ turnId: string; boundary: boolean }>;
type Reading = Readonly<{ epoch: number; turnId: string | null; boundary: boolean; failed: boolean }>;
export type CommandView = {
  timeline(event: GatewayTimelineEvent["event"], armed: boolean): void;
  ended(event: Pick<End, "turnId" | "outcome">): boolean;
  acceptPage(epochAtStart: number, command: CommandPin | null): boolean;
  read(): Reading;
};
class NotImplemented extends Error {}

export function pinnedCommand(_entries: Readonly<GatewayTimelinePage["entries"]>, _id: string): CommandPin | null {
  throw new NotImplemented();
}
export function createCommandView(_id: string): CommandView {
  throw new NotImplemented();
}
