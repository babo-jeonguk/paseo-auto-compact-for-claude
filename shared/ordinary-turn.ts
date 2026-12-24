type Policy = { ttl: "5m" | "1h" | null; source: "settings" | "environment" | "default" };
type TurnLedger = {
  revision: number;
  activeTurns: string[];
  pendingInputs: number;
  ordinaryEndedAt: number | null;
  ordinaryRevision: number | null;
  cacheRequest: { startedAt: number; model: string | null; policy: Policy | null } | null;
  clockEpoch: number;
};
type StepResult = { usage?: { model?: string | null } | null } | null | undefined;

export function createOrdinaryTurn(_ledger: TurnLedger): {
  submitted(e: { text: string; turnId?: string; wait?: boolean; origin?: { kind?: string } }): boolean;
  started(e: { turnId: string; agentId?: string; text: string }): void;
  step(e: { turnId: string; agentId?: string }): {
    requested(startedAt: number | null, policy: Policy | null): void;
    sending(): void;
    returned(result: StepResult): void;
  };
  completed(e: { turnId: string; agentId?: string; isAborted?: boolean; reason?: string }):
    ((endedAt: number | null) => void) | null;
  modelSwitched(): void;
  discardEvidence(): void;
} {
  throw new TypeError("not implemented");
}
