// The client's query keys, each under the one before it, so a match on a key's
// prefix covers every key under it.
export const listKey = (hostId: string) => ["auto-compact", hostId] as const;

// Each registration of a conversation's controls keeps its own reads, under
// its ID; without one, the key matches those of every registration.
export const sessionKey = (hostId: string, agentId: string, registrationId?: string) =>
  [...listKey(hostId), "session", agentId, ...registrationId === undefined ? [] : [registrationId]] as const;

// Under the session key, so reading a conversation's status again also reads
// the operation its controls track.
export const operationKey = (hostId: string, agentId: string, operationId: string | null, registrationId?: string) =>
  [...sessionKey(hostId, agentId, registrationId), "operation", operationId] as const;
