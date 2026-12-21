// React Native's global types, which the client's typings load, declare
// AbortSignal and AbortController without the abort reason, and they replace
// Node's. The tests run on Node, which has had the reason since 17.2, so these
// declarations add it back: a signal's `reason`, and `abort(reason)`.
interface AbortSignal {
  readonly reason: unknown;
}
interface AbortController {
  abort(reason?: unknown): void;
}
