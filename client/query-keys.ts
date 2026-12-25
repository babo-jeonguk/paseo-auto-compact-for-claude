// The client's query keys, each under the one before it, so a match on a key's
// prefix covers every key under it.
export const listKey = (hostId: string) => ["auto-compact", hostId] as const;

export const sessionKey = (hostId: string, agentId: string) =>
  [...listKey(hostId), "session", agentId] as const;

// Under the session key, so reading a conversation's status again also reads
// the operation its controls track.
export const operationKey = (hostId: string, agentId: string, operationId: string | null) =>
  [...sessionKey(hostId, agentId), "operation", operationId] as const;
