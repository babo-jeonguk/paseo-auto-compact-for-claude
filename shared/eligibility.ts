// Which conversations the plugin shows and which it may compact, for the server and the screens.

export type EligibilityAgent = {
  archivedAt?: string | null;
  internal?: boolean | null;
  background?: boolean | null;
  providerUnavailable?: boolean | null;
  labels: Record<string, string>;
  status: string;
};

// A "live" conversation may be compacted. A "closed" one, whose session Paseo has
// ended, only shows how its last compaction ended.
export type ConversationMode = "live" | "closed";

// Null for a conversation that is not a visible Claude one of the user's own.
// `runsClaude` is whether its provider runs Claude, from whoever may tell.
export function conversationMode(agent: EligibilityAgent, runsClaude: boolean): ConversationMode | null {
  if (!runsClaude ||
    agent.archivedAt ||
    agent.internal ||
    agent.background === true ||
    agent.providerUnavailable ||
    agent.labels["paseo.parent-agent-id"]) return null;
  return agent.status === "closed" ? "closed" : "live";
}
