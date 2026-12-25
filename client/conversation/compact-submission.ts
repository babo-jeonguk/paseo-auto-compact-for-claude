import type { CompactTarget } from "../../shared/rpc";
import { randomOperationId } from "./operation-id";

export interface CompactSubmission {
  agentId: string;
  revision: string;
  operationId: string;
  target?: CompactTarget;
}

const sameInput = (a: Omit<CompactSubmission, "operationId">, b: Omit<CompactSubmission, "operationId">) =>
  a.revision === b.revision && a.target?.sessionId === b.target?.sessionId &&
  a.target?.activityKey === b.target?.activityKey;

export function createCompactSubmissions(makeId: () => string) {
  const pending = new Map<string, CompactSubmission>();
  const key = (hostId: string, agentId: string) => JSON.stringify([hostId, agentId]);
  return {
    get: (hostId: string, agentId: string) => pending.get(key(hostId, agentId)),
    // The same input retries an unconfirmed submission under its ID; different
    // input is a new intent and gets a new ID. A late copy of the replaced one is
    // refused by the server's revision check, and anything it already started
    // blocks this one, so neither can send twice.
    prepare(hostId: string, input: Omit<CompactSubmission, "operationId">) {
      const scope = key(hostId, input.agentId);
      const existing = pending.get(scope);
      if (existing && sameInput(existing, input)) return existing;
      const submission = { ...input, operationId: makeId() };
      pending.set(scope, submission);
      return submission;
    },
    acknowledge(hostId: string, agentId: string, id: string) {
      const scope = key(hostId, agentId);
      if (pending.get(scope)?.operationId === id) pending.delete(scope);
    },
  };
}

// Survives controls closing/remounting, but not an application restart. Server
// active/latest operation projections recover accepted work after a restart.
export const compactSubmissions = createCompactSubmissions(() => randomOperationId());
