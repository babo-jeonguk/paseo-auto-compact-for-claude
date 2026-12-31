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

// How the plugin's server passes a refusal on: Paseo keeps only the message of
// an error a request handler throws, behind words of its own. The app and the
// server can be of different releases, so this never changes, and no screen
// shows it.
export const ACCESS_DENIED = "AUTO_COMPACT_ACCESS_DENIED";
const DENIED_BY_HANDLER = `Request failed: ${ACCESS_DENIED}`;

// Whether Paseo refused a request for lack of permission. Only a correlated
// reply says so: the refused request itself, or this plugin's server repeating
// the refusal it met for the same account. A subscription's own error wraps
// that reply as its cause.
export function accessDenied(error: unknown): boolean {
  return refusalSource(error) !== null;
}

export function refusalSource(error: unknown): "host" | "handler" | null {
  if (!(error instanceof Error)) return null;
  if (!("requestId" in error) || typeof error.requestId !== "string" ||
    !("userMessage" in error) || typeof error.userMessage !== "string")
    return "code" in error && error.code === "forbidden" ? refusalSource(error.cause) : null;
  if (!("code" in error)) return null;
  if (error.code === "access_denied") return "host";
  return error.code === "handler_error" && error.userMessage === DENIED_BY_HANDLER ? "handler" : null;
}
