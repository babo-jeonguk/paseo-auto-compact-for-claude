import type { Observation, State } from "./model";

export type ObservedTurn = { agent: Observation; endedAt: number; seq?: number };
export type ObservedReplies = {
  beginPass(): (agents: readonly Observation[]) => readonly ObservedTurn[];
  beginStatus(agentId: string): (agent: Observation | null) => readonly ObservedTurn[];
  apply(state: State, turns: readonly ObservedTurn[]): boolean;
};
class NotImplemented extends Error {}

export function createObservedReplies(): ObservedReplies {
  throw new NotImplemented();
}
