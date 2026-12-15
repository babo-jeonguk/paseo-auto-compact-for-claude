// Where the client's operation IDs get their randomness.

// The part of Web Crypto an ID is made from; a device may lack either or both.
export type IdRandomness = { randomUUID?: () => string; getRandomValues?: (bytes: Uint8Array) => Uint8Array };

// These are correlation IDs, not authentication tokens. Native hosts without
// Web Crypto still need stable IDs; collision resistance also uses random bytes.
export function randomOperationId(crypto: IdRandomness | undefined = globalThis.crypto): string {
  if (crypto?.randomUUID) return crypto.randomUUID();
  const bytes = new Uint8Array(16);
  if (crypto?.getRandomValues) crypto.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
