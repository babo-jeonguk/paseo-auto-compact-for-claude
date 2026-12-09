// What the server and the Claude observer (the Mod, built from
// server/observer-source.mjs) share. scripts/build-observer.mjs embeds this
// module into the Mod, so it imports nothing.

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

// A prepared request as every guard compares it. Fields this release does not
// know are kept beside these, so a record from another release still reads.
export type PreparedObserverRequest = Record<string, unknown> & {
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

const hasOwnKey = (record: Record<string, unknown>, key: string): boolean =>
  Object.prototype.hasOwnProperty.call(record, key);
const nonEmptyString = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const finiteNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const integer = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value);
// JSON.parse yields null for `null`, so arrays and null are not records.
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const unreadable = (field: string): ParsedObserverRequest =>
  ({ kind: "unreadable", error: new InvalidObserverRequest(field) });

// The fields a prepared request carries, checked in the order their first
// failure names them; `preparation` is the only one an earlier server omits.
function parsePrepared(record: Record<string, unknown>): ParsedObserverRequest {
  if (!nonEmptyString(record.id)) return unreadable("id");
  const id = record.id;
  const namesPreparation = hasOwnKey(record, "preparation");
  if (namesPreparation && !nonEmptyString(record.preparation)) return unreadable("preparation");
  const preparation = namesPreparation ? (record.preparation as string) : undefined;
  if (!nonEmptyString(record.launchId)) return unreadable("launchId");
  const launchId = record.launchId;
  if (!nonEmptyString(record.generation)) return unreadable("generation");
  const generation = record.generation;
  const sessionId = record.sessionId;
  if (sessionId !== null && typeof sessionId !== "string") return unreadable("sessionId");
  const revision = record.revision;
  if (!integer(revision) || revision < 0) return unreadable("revision");
  const preparedAt = record.preparedAt;
  if (!finiteNumber(preparedAt)) return unreadable("preparedAt");
  const expiresAt = record.expiresAt;
  if (!finiteNumber(expiresAt)) return unreadable("expiresAt");
  const clockEpoch = record.clockEpoch;
  if (!integer(clockEpoch)) return unreadable("clockEpoch");
  const requireCache = record.requireCache;
  if (typeof requireCache !== "boolean") return unreadable("requireCache");
  // A request that requires the cache must name a deadline; one that does not
  // may name none, which reads as null.
  const named = hasOwnKey(record, "cacheDeadline") ? record.cacheDeadline : null;
  const cacheDeadline = finiteNumber(named) ? named : null;
  if (cacheDeadline === null && (requireCache || named !== null)) return unreadable("cacheDeadline");
  const fields = Object.fromEntries(Object.entries(record).filter(([name]) => name !== "status"));
  return {
    kind: "prepared",
    request: {
      ...fields,
      id,
      ...(namesPreparation ? { preparation } : {}),
      launchId,
      generation,
      sessionId,
      revision,
      preparedAt,
      expiresAt,
      clockEpoch,
      requireCache,
      cacheDeadline,
    },
  };
}

export function parseObserverRequest(text: string): ParsedObserverRequest {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    // JSON.parse of a string fails only with a SyntaxError; anything else is
    // not this file's content and is not turned into "unreadable".
    if (error instanceof SyntaxError) return { kind: "unreadable", error };
    throw error;
  }
  if (!isRecord(value)) return unreadable("request");
  const record = value;
  // Session open writes `{}` until the observer replaces it.
  if (Object.keys(record).length === 0) return { kind: "placeholder" };
  if (!hasOwnKey(record, "status")) {
    // Without a status, only a named operation is a record from a release this
    // one does not know; anything else has no usable state.
    return nonEmptyString(record.id) ? { kind: "other", status: undefined } : unreadable("status");
  }
  const status = record.status;
  if (!nonEmptyString(status)) return unreadable("status");
  if (status === "prepared") return parsePrepared(record);
  const namesPreparation = hasOwnKey(record, "preparation");
  if (namesPreparation && !nonEmptyString(record.preparation)) return unreadable("preparation");
  const preparation = namesPreparation ? (record.preparation as string) : undefined;
  if (status === "settled" || status === "cancelled") {
    if (!nonEmptyString(record.id)) return unreadable("id");
    return { kind: status, id: record.id, ...(namesPreparation ? { preparation } : {}) };
  }
  return { kind: "other", status };
}
