// Which conversations the plugin may compact, for the server and the screens.

export type EligibilityAgent = {
  archivedAt?: string | null;
  internal?: boolean | null;
  background?: boolean | null;
  providerUnavailable?: boolean | null;
  labels: Record<string, string>;
  status: string;
};

// True for a live, visible Claude conversation of the user's own. `runsClaude`
// is whether its provider runs Claude, from whoever may tell.
export function compactionEligible(agent: EligibilityAgent, runsClaude: boolean): boolean {
  return runsClaude &&
    !agent.archivedAt &&
    !agent.internal &&
    agent.background !== true &&
    !agent.providerUnavailable &&
    !agent.labels["paseo.parent-agent-id"] &&
    agent.status !== "closed";
}
