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

const ordinaryTurnIsCompact = (text: string): boolean => /^\/compact(?:\s|$)/.test(text.trim());
const ordinaryTurnClearEvidence = (ledger: TurnLedger): void => {
  ledger.cacheRequest = null;
  ledger.ordinaryEndedAt = null;
  ledger.ordinaryRevision = null;
};

// An ordinary turn's accounting on one ledger: its ID, its last main model
// request, and the follow-ups waiting in it and taken by a later step. The
// hooks order the clock, the policy, the saves and the request itself: a step
// is `requested` once its time and policy are read, `sending` after the save
// that follows, and `returned` only with an answer. What `completed` gives is
// called once the end time is read, or with null when it could not be.
export function createOrdinaryTurn(ledger: TurnLedger): {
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
  let ordinaryTurnId: string | null = null;
  let requestStartedAt: number | null = null;
  // A later main step proves that an SDK follow-up was folded into this turn.
  // Keep that evidence ephemeral until a successful completion commits it.
  let pendingCurrentTurnInputs = 0;
  let absorbedCurrentTurnInputs = 0;
  const activate = (turnId: string) => {
    if (!ledger.activeTurns.includes(turnId)) ledger.activeTurns.push(turnId);
  };

  return {
    submitted(e) {
      if (ordinaryTurnIsCompact(e.text)) return false;
      ledger.revision++;
      // These engine deliveries already enter the running main turn. A user's
      // prompt can carry the same turnId while still waiting for its next turn.
      const activeOrdinaryTurn = ordinaryTurnId !== null && e.turnId !== undefined &&
        e.turnId === ordinaryTurnId && ledger.activeTurns.includes(e.turnId);
      const delivered = activeOrdinaryTurn && e.wait !== true &&
        ['task-notification', 'peer', 'peer-send-message'].includes(e.origin?.kind ?? '');
      if (!e.text.trim().startsWith('/') && !delivered) {
        ledger.pendingInputs++;
        if (activeOrdinaryTurn && e.origin?.kind === 'sdk')
          pendingCurrentTurnInputs++;
      }
      ordinaryTurnClearEvidence(ledger);
      return true;
    },
    started(e) {
      if (e.agentId === undefined && !ordinaryTurnIsCompact(e.text)) {
        ordinaryTurnId = e.turnId;
        requestStartedAt = null;
        pendingCurrentTurnInputs = 0;
        absorbedCurrentTurnInputs = 0;
        if (ledger.pendingInputs === 0) ledger.revision++;
        // Claude can batch several submitted inputs (including task notifications)
        // into one main turn. Child turns and /compact do not consume that batch.
        ledger.pendingInputs = 0;
      }
      activate(e.turnId);
    },
    step(e) {
      const main = e.agentId === undefined;
      activate(e.turnId);
      if (main && e.turnId === ordinaryTurnId) {
        absorbedCurrentTurnInputs += pendingCurrentTurnInputs;
        pendingCurrentTurnInputs = 0;
      }
      let requestedStartedAt: number | null = null;
      let policy: Policy | null = null;
      let epoch: number | undefined;
      return {
        requested(startedAt, requestPolicy) {
          if (!main) return;
          requestStartedAt = startedAt;
          requestedStartedAt = startedAt;
          policy = requestPolicy;
          ledger.cacheRequest = null;
        },
        // The save before the request may correct the clock itself; only a
        // correction after it makes this request's time wrong.
        sending() {
          epoch = ledger.clockEpoch;
        },
        returned(result) {
          if (!main || requestedStartedAt === null || epoch !== ledger.clockEpoch) return;
          ledger.cacheRequest = { startedAt: requestedStartedAt, model: result?.usage?.model ?? null, policy };
        },
      };
    },
    completed(e) {
      ledger.activeTurns = ledger.activeTurns.filter(id => id !== e.turnId);
      if (e.agentId !== undefined) return null;
      const ordinaryCompletion = e.turnId === ordinaryTurnId;
      if (e.isAborted || e.reason !== 'answer') ledger.cacheRequest = null;
      // Without a model-request observation, completion is not a cache clock.
      if (requestStartedAt === null) ledger.cacheRequest = null;
      if (ordinaryCompletion && !e.isAborted && e.reason === 'answer') {
        ledger.pendingInputs = Math.max(0, ledger.pendingInputs - absorbedCurrentTurnInputs);
        return (endedAt: number | null) => {
          ledger.ordinaryEndedAt = endedAt;
          ledger.ordinaryRevision = endedAt === null ? null : ledger.revision;
          ordinaryTurnId = null;
          pendingCurrentTurnInputs = 0;
          absorbedCurrentTurnInputs = 0;
        };
      }
      if (ordinaryCompletion) {
        pendingCurrentTurnInputs = 0;
        absorbedCurrentTurnInputs = 0;
      }
      return null;
    },
    modelSwitched() {
      ledger.revision++;
      ordinaryTurnClearEvidence(ledger);
    },
    discardEvidence() {
      ordinaryTurnClearEvidence(ledger);
    },
  };
}
