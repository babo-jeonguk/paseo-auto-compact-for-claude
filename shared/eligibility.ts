// Which conversations the plugin may compact, for the server and the screens.

export type EligibilityAgent = {
  provider: string;
  archivedAt?: string | null;
  internal?: boolean | null;
  background?: boolean | null;
  providerUnavailable?: boolean | null;
  labels: Record<string, string>;
  status: string;
};

export function compactionEligible(agent: EligibilityAgent, providers: Record<string, unknown>): boolean {
  throw new TypeError(`compactionEligible is not written yet (${agent.provider}, ${Object.keys(providers).length})`);
}
