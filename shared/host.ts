// The Paseo client's own codes for a lost connection and a request that timed
// out waiting for one (`DaemonConnectionError` in @getpaseo/client).
const HOST_CONNECTION_CODES: readonly unknown[] = ["DAEMON_CONNECTION_LOST", "DAEMON_REQUEST_TIMEOUT"];

// Whether a failure says the host is not answering: the Paseo client reports a
// lost connection or a timed-out request by one of its own codes, and a client
// that has closed by a plain Error carrying only this message, the one message
// the plugin classifies by (CODING_STANDARDS "Errors are classified").
export const hostDisconnected = (error: unknown): boolean =>
  (error instanceof Error && "code" in error && HOST_CONNECTION_CODES.includes(error.code)) ||
  // The Paseo client rejects with a plain Error carrying only this message.
  (error instanceof Error && error.message === "Daemon client closed");
