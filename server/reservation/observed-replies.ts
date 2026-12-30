import { staleActivity } from "../state/activity-key";
import type { Observation, State } from "../state/model";

// Which finished replies become reservations, when reads overlap and the same
// reply is seen more than once.

// A finished turn to record. `seq` orders the read that saw it; a turn reported
// without a read has none and is not ordered against reads.
export type ObservedTurn = { agent: Observation; endedAt: number; seq?: number };
type ObservedReplies = {
  // Called before a pass reads anything. The function it returns takes the
  // conversations the pass could read, once its wait on each read has ended,
  // before they are saved. A pass whose listing failed never calls it.
  beginPass(): (agents: readonly Observation[]) => readonly ObservedTurn[];
  // The same for a status read of one conversation, once all its reads
  // succeeded; null when the conversation was not found.
  beginStatus(agentId: string): (agent: Observation | null) => readonly ObservedTurn[];
  // Whether any of the turns, unless a newer read has followed the one that saw
  // it, is missing from `state`. Records nothing.
  missing(state: State, turns: readonly ObservedTurn[]): boolean;
  // Records the turns in `state`, which the caller read in the transaction that
  // saves it. Returns whether it changed.
  apply(state: State, turns: readonly ObservedTurn[]): boolean;
};

// Whether a finished native turn is one the state does not hold yet.
function isNew(state: State, agent: Observation, endedAt: number): agent is Observation & { revision: string } {
  const prior = state.jobs.find((job) => job.agentId === agent.agentId);
  return !(
    !agent.eligible ||
    !agent.idle ||
    !agent.revision ||
    Date.parse(agent.revision) > endedAt ||
    // Background notifications start native turns without a new host
    // message, so native activity identifies work when it is available.
    (agent.activityKey
      ? prior?.activityKey === agent.activityKey ||
        staleActivity(prior?.activityKey, agent.activityKey)
      : prior?.revision === agent.revision)
  );
}

// Apply one finished native turn to the state in memory. Returns whether the
// state changed; the caller decides when to persist it.
function applyObservation(state: State, agent: Observation, endedAt: number) {
  if (!isNew(state, agent, endedAt)) return false;
  state.jobs = state.jobs.filter((job) => job.agentId !== agent.agentId);
  state.jobs.push({
    agentId: agent.agentId,
    revision: agent.revision,
    endedAt,
    ...(agent.activityKey ? { activityKey: agent.activityKey } : {}),
    ...(agent.sessionId ? { sessionId: agent.sessionId } : {}),
    status: "scheduled",
    detail:
      "Idle delay measured from observed Claude turn end",
  });
  return true;
}

// The finished native replies in a successful read, in the order read.
const turnsFor = (agents: readonly Observation[], seq: number): readonly ObservedTurn[] =>
  agents.flatMap(agent =>
    agent.activityKey && agent.observedEndedAt != null
      ? [{ agent, endedAt: agent.observedEndedAt, seq }] : []);

export function createObservedReplies(): ObservedReplies {
  // Reads run outside the state transaction, so order observations by when they
  // were read: the newest read wins per conversation. A restart clears this
  // because no read survives one.
  let reads = 0;
  const latestRead = new Map<string, number>();
  const superseded = (agentId: string, seq?: number) => seq !== undefined && seq < (latestRead.get(agentId) ?? 0);
  // A successful read fences older reads of the same conversation even when it
  // saw no finished reply.
  const fence = (agentId: string, seq: number) => {
    if (seq > (latestRead.get(agentId) ?? 0)) latestRead.set(agentId, seq);
  };
  return {
    beginPass() {
      const seq = ++reads;
      return (agents: readonly Observation[]) => {
        for (const agent of agents) fence(agent.agentId, seq);
        return turnsFor(agents, seq);
      };
    },
    beginStatus(agentId: string) {
      const seq = ++reads;
      return (agent: Observation | null) => {
        if (!agent) return [];
        fence(agentId, seq);
        return turnsFor([agent], seq);
      };
    },
    missing: (state, turns) => turns.some(({ agent, endedAt, seq }) =>
      !superseded(agent.agentId, seq) && isNew(state, agent, endedAt)),
    apply(state: State, turns: readonly ObservedTurn[]): boolean {
      let changed = false;
      for (const { agent, endedAt, seq } of turns) {
        if (superseded(agent.agentId, seq)) continue;
        if (seq !== undefined) fence(agent.agentId, seq);
        if (applyObservation(state, agent, endedAt)) changed = true;
      }
      return changed;
    },
  };
}
