import { createHash } from "node:crypto";
import { z } from "zod";
import { operationRowStatus, type CompactOperation, type CompactTarget } from "../../shared/rpc";
import type { StoredOperation } from "./model";

// An operation has two names. Its `id` is its own: the store, the job, the
// message sent, the receipt and the log use it. The conversation's screens know
// it by its public ID, the one its request named. The two are the same unless
// the record keeps a `requestId`. This module alone knows how they relate.
export const identityFields = {
  // The hash of the caller's input; null identifies legacy records with no
  // request token contract.
  inputFingerprint: z.string().nullable(),
  // The ID a manual request named, where the operation has one of its own. This
  // release gives none, but keeps and answers to those a later one gave.
  requestId: z.uuid().optional(),
};

type Identity = Pick<StoredOperation, "id" | "agentId" | "kind" | "requestId">;
const publicId = (operation: Pick<Identity, "id" | "requestId">): string => operation.requestId ?? operation.id;

// Why the records cannot be told apart, or null. Conversations may share a
// public ID; one conversation may not use it twice.
export function identityFault(operations: readonly Identity[]): string | null {
  if (new Set(operations.map(({ id }) => id)).size !== operations.length) return "Duplicate operation identities";
  if (new Set(operations.map(operation => JSON.stringify([operation.agentId, publicId(operation)]))).size !== operations.length)
    return "Duplicate request identities in one conversation";
  return operations.some(({ kind, requestId }) => requestId !== undefined && kind !== "manual")
    ? "Request identity on an operation nobody requested" : null;
}

// What the operation RPC returns of a stored operation: the fields kept only
// for the worker are left out.
export function publicOperation(operation: StoredOperation): CompactOperation {
  const { agentId, revision, target, kind, state, createdAt, updatedAt, result } = operation;
  return { id: publicId(operation), agentId, revision, target, kind, state, createdAt, updatedAt, result };
}
// The answer a repeated request gets for work already accepted.
export function existingResult(operation: StoredOperation) {
  const shown = publicOperation(operation);
  return { status: operationRowStatus(operation), detail: operation.result?.message ?? "Compaction requested",
    operationId: shown.id, operation: shown, code: "existing" as const };
}

// The operation `key` names. In a conversation only its public ID does. Without
// one, as earlier clients ask, either name does, as long as it can mean only
// one operation.
export function lookup<T extends Identity>(operations: readonly T[], key: string, agentId?: string): T | null {
  const found = operations.filter(operation => agentId === undefined
    ? operation.id === key || publicId(operation) === key
    : operation.agentId === agentId && publicId(operation) === key);
  return found.length === 1 ? found[0] : null;
}

// One Compact now request, as the ID and the input its client sent.
export function manualIntent(request: { agentId: string; revision: string; target: CompactTarget | undefined; key: string }) {
  const { agentId, revision, target, key } = request;
  // Preserve omitted legacy target as part of caller intent. Never re-fingerprint
  // using a refreshed session when the caller retries a lost acknowledgement.
  const inputFingerprint = createHash("sha256").update(JSON.stringify([
    "manual", agentId, revision, target ? [target.sessionId, target.activityKey] : null,
  ])).digest("hex");
  return {
    // The operation this very request was accepted as, "conflict" when its ID
    // stands for something else, null when the ID is unused.
    retained(operations: readonly StoredOperation[]): StoredOperation | "conflict" | null {
      const named = lookup(operations, key, agentId);
      const own = operations.find(operation => operation.id === key);
      const prior = named ?? own;
      if (!prior) return null;
      // The ID names one operation here and is another's own.
      if (named && own && own !== named && own.agentId === agentId) return "conflict";
      return prior.inputFingerprint === inputFingerprint ? prior : "conflict";
    },
    // The identity of the operation a new request is accepted as.
    identity: { id: key, inputFingerprint } satisfies Partial<StoredOperation>,
  };
}
