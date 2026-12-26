// The Paseo client's own codes for a lost connection and a request that timed
// out waiting for one (`DaemonConnectionError` in @getpaseo/client).
const HOST_CONNECTION_CODES: readonly unknown[] = ["DAEMON_CONNECTION_LOST", "DAEMON_REQUEST_TIMEOUT"];

export function hostDisconnected(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  // The SDK preserves these fields on a correlated RPC refusal and copies
  // its code from the reply. That code can coincide with a connection code.
  if ("requestId" in error && typeof error.requestId === "string" &&
    "userMessage" in error && typeof error.userMessage === "string") return false;
  if ("code" in error) return HOST_CONNECTION_CODES.includes(error.code);
  // The SDK rejects pending requests on close with this plain, uncoded Error.
  // The app throws one of its own when it has no client for the host, with the
  // host's ID after the colon (packages/app/src/plugins/server-channel.ts in Paseo).
  return Object.getPrototypeOf(error) === Error.prototype &&
    (error.message === "Daemon client closed" || error.message.startsWith("Paseo host is disconnected: "));
}
