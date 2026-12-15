// Where the client's operation IDs get their randomness.

// The part of Web Crypto an ID is made from; a device may lack either or both.
export type IdRandomness = { randomUUID?: () => string; getRandomValues?: (bytes: Uint8Array) => Uint8Array };

export function randomOperationId(crypto: IdRandomness | undefined = globalThis.crypto): string {
  throw new TypeError(`randomOperationId is not written yet (${typeof crypto})`);
}
