// Which conversations the plugin may compact, for the server and the screens.
import { claudeProvider } from "./providers";

export type EligibilityAgent = {
  provider: string;
  archivedAt?: string | null;
  internal?: boolean | null;
  background?: boolean | null;
  providerUnavailable?: boolean | null;
  labels: Record<string, string>;
  status: string;
};

// True for a live, visible Claude conversation of the user's own.
export function compactionEligible(agent: EligibilityAgent, providers: Record<string, unknown>): boolean {
  return claudeProvider(providers, agent.provider) &&
    !agent.archivedAt &&
    !agent.internal &&
    agent.background !== true &&
    !agent.providerUnavailable &&
    !agent.labels["paseo.parent-agent-id"] &&
    agent.status !== "closed";
}
