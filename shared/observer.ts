// What the server and the Claude observer (the Mod, built from
// server/observer-source.mjs) share. scripts/build-observer.mjs embeds this
// module into the Mod, so it imports nothing.

class NotImplemented extends Error {}

// Sending stops this long before the cache deadline so the compaction can still
// read the cache; the observer applies the same margin when it admits /compact.
export const CACHE_DEADLINE_MARGIN_MS = 30_000;
// A VM host may step the shared wall clock back to correct drift (WSL2:
// observed -1.8 s every few minutes). A step up to this size is not a rollback.
// It stays below CACHE_DEADLINE_MARGIN_MS, which absorbs the error such a step
// leaves behind.
export const CLOCK_STEP_TOLERANCE_MS = 10_000;
// The refusal code a newer generation of the same launch records when Claude's
// query restarted before a prepared /compact ran.
export const QUERY_RESTARTED_REFUSAL = "query_restarted";

// A prepared request as every guard compares it.
export type PreparedObserverRequest = {
  id: string;
  // Absent from requests earlier servers published.
  preparation?: string;
  launchId: string;
  generation: string;
  sessionId: string | null;
  revision: number;
  preparedAt: number;
  expiresAt: number;
  clockEpoch: number;
  requireCache: boolean;
  cacheDeadline: number | null;
};
// A request file read as exactly one state. `settled` and `cancelled` are the
// two retirements; `other` is a well-formed record whose status this release
// does not know; `unreadable` is bad JSON or a record that fails validation.
export type ParsedObserverRequest =
  | { kind: "placeholder" }
  | { kind: "prepared"; request: PreparedObserverRequest }
  | { kind: "settled" | "cancelled"; id: string; preparation?: string }
  | { kind: "other"; status: string | undefined }
  | { kind: "unreadable"; error: SyntaxError | InvalidObserverRequest };

// A request record that fails validation; `field` names the first field that
// does, or `request` when the value is not a record at all.
export class InvalidObserverRequest extends Error {
  override readonly name = "InvalidObserverRequest";
  readonly field: string;
  constructor(field: string) {
    super(`Claude observer request has an invalid ${field}`);
    this.field = field;
  }
}

export function parseObserverRequest(_text: string): ParsedObserverRequest {
  throw new NotImplemented();
}
