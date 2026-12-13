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
// Ledgers, receipts and requests are small; a larger file is not one of ours.
export const OBSERVER_FILE_MAX_BYTES = 32_768;
// The server writes UUIDs; an identity longer than this is not one of its.
export const OBSERVER_ID_MAX_LENGTH = 256;
// The Mod keeps at most this many faults in its ledger, dropping the oldest.
export const MOD_FAULT_LIMIT = 8;
// A fault's message is one line of at most this many characters.
export const MOD_FAULT_MESSAGE_MAX = 500;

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
  | { kind: "other"; status: string }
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
const safeInteger = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value);
// JSON.parse yields null for `null`, so arrays and null are not records.
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const unreadable = (field: string): ParsedObserverRequest =>
  ({ kind: "unreadable", error: new InvalidObserverRequest(field) });

// Whether `text` has no lone surrogate. An identity is copied into a receipt
// path with encodeURIComponent, which throws on one. Checked by hand because
// the Mod is held to ES2022 and String.prototype.isWellFormed is newer.
function wellFormed(text: string): boolean {
  for (let index = 0; index < text.length; index++) {
    const unit = text.charCodeAt(index);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = text.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      index++;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      return false;
    }
  }
  return true;
}
// A well-formed string at most OBSERVER_ID_MAX_LENGTH characters long, so the
// server reads back whatever the Mod copies into a receipt or ledger. Every
// identity is non-empty except a request's session ID, which earlier releases
// accepted empty (`allowEmpty`).
const boundedIdentity = (value: unknown, { allowEmpty = false }: { allowEmpty?: boolean } = {}): value is string =>
  typeof value === "string" && value.length <= OBSERVER_ID_MAX_LENGTH &&
  (value.length > 0 ? wellFormed(value) : allowEmpty);

// The fields a prepared request carries, checked in the order their first
// failure names them; `preparation` is the only one an earlier server omits.
function parsePrepared(record: Record<string, unknown>): ParsedObserverRequest {
  if (!boundedIdentity(record.id)) return unreadable("id");
  const id = record.id;
  const namesPreparation = hasOwnKey(record, "preparation");
  if (namesPreparation && !boundedIdentity(record.preparation)) return unreadable("preparation");
  const preparation = namesPreparation ? (record.preparation as string) : undefined;
  if (!boundedIdentity(record.launchId)) return unreadable("launchId");
  const launchId = record.launchId;
  if (!boundedIdentity(record.generation)) return unreadable("generation");
  const generation = record.generation;
  const sessionId = record.sessionId;
  if (sessionId !== null && !boundedIdentity(sessionId, { allowEmpty: true })) return unreadable("sessionId");
  const revision = record.revision;
  if (!safeInteger(revision) || revision < 0) return unreadable("revision");
  const preparedAt = record.preparedAt;
  if (!finiteNumber(preparedAt)) return unreadable("preparedAt");
  const expiresAt = record.expiresAt;
  if (!finiteNumber(expiresAt)) return unreadable("expiresAt");
  const clockEpoch = record.clockEpoch;
  if (!safeInteger(clockEpoch)) return unreadable("clockEpoch");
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
  // Other is a status this release does not know, so a record without one
  // has no state: read as other, a prepared request that lost its status
  // would let a manual /compact through unchecked.
  const status = record.status;
  if (!nonEmptyString(status)) return unreadable("status");
  if (status === "prepared") return parsePrepared(record);
  const namesPreparation = hasOwnKey(record, "preparation");
  if (namesPreparation && !boundedIdentity(record.preparation)) return unreadable("preparation");
  const preparation = namesPreparation ? (record.preparation as string) : undefined;
  if (status === "settled" || status === "cancelled") {
    if (!boundedIdentity(record.id)) return unreadable("id");
    return { kind: status, id: record.id, ...(namesPreparation ? { preparation } : {}) };
  }
  return { kind: "other", status };
}

// The checked state a ledger persists: the last preparation key any /compact
// was checked against, and whether a generation could not tell.
export type CheckedState =
  | { kind: "valid"; checkedPreparation: string | null; checkedUnknown: boolean }
  | { kind: "invalid"; field: string };

// The one validator of a ledger's checked state, for the Mod's restore and the
// server's reuse check.
export function parseCheckedState(ledger: Record<string, unknown>): CheckedState {
  const checkedPreparation = ledger.checkedPreparation;
  if (checkedPreparation !== null && !boundedIdentity(checkedPreparation))
    return { kind: "invalid", field: "checkedPreparation" };
  // A ledger from the build before the per-preparation check has no flag; the
  // older build never reached this state, so it reads as not unknown.
  const checkedUnknown = hasOwnKey(ledger, "checkedUnknown") ? ledger.checkedUnknown : false;
  if (typeof checkedUnknown !== "boolean") return { kind: "invalid", field: "checkedUnknown" };
  return { kind: "valid", checkedPreparation, checkedUnknown };
}

// A fault as the Mod persists it, stamped (`at`) by the save that wrote it.
export type ModFault = {
  id: string;
  generation: string;
  at: number;
  stage: string;
  kind: string;
  message: string;
  operationId?: string;
  preparation?: string;
  called?: boolean;
};
// A ledger's diagnostics: its faults, how many were dropped past the limit,
// and the generation that started that count.
export type ModDiagnostics =
  | { kind: "valid"; faults: ModFault[]; faultsDropped: number; faultsDroppedSince: string | null }
  | { kind: "invalid"; field: string };

// One entry of a diagnostics list, valid or the field that broke it.
type ParsedFault = { kind: "valid"; fault: ModFault } | { kind: "invalid"; field: string };

// One entry of the fault list. It returns only the fields this release knows,
// so a fault a later build extends still reads and its order is kept.
function parseFault(value: unknown): ParsedFault {
  if (!isRecord(value)) return { kind: "invalid", field: "faults" };
  const { id, generation, stage, kind, at, message } = value;
  if (!boundedIdentity(id)) return { kind: "invalid", field: "faults.id" };
  if (!boundedIdentity(generation)) return { kind: "invalid", field: "faults.generation" };
  if (!boundedIdentity(stage)) return { kind: "invalid", field: "faults.stage" };
  if (!boundedIdentity(kind)) return { kind: "invalid", field: "faults.kind" };
  if (!finiteNumber(at)) return { kind: "invalid", field: "faults.at" };
  // One line, so the reporter's signature and the ledger stay readable.
  if (typeof message !== "string" || message.length > MOD_FAULT_MESSAGE_MAX ||
    message.includes("\n") || message.includes("\r"))
    return { kind: "invalid", field: "faults.message" };
  let operationId: string | undefined;
  if (value.operationId !== undefined) {
    if (!boundedIdentity(value.operationId)) return { kind: "invalid", field: "faults.operationId" };
    operationId = value.operationId;
  }
  let preparation: string | undefined;
  if (value.preparation !== undefined) {
    if (!boundedIdentity(value.preparation)) return { kind: "invalid", field: "faults.preparation" };
    preparation = value.preparation;
  }
  let called: boolean | undefined;
  if (value.called !== undefined) {
    if (typeof value.called !== "boolean") return { kind: "invalid", field: "faults.called" };
    called = value.called;
  }
  return { kind: "valid", fault: {
    id, generation, at, stage, kind, message,
    ...(operationId !== undefined ? { operationId } : {}),
    ...(preparation !== undefined ? { preparation } : {}),
    ...(called !== undefined ? { called } : {}),
  } };
}

// The one validator of a ledger's diagnostics, for the Mod's restore and the
// server's decoder.
export function parseModFaults(ledger: Record<string, unknown>): ModDiagnostics {
  const named = hasOwnKey(ledger, "faults") ? ledger.faults : [];
  if (!Array.isArray(named) || named.length > MOD_FAULT_LIMIT)
    return { kind: "invalid", field: "faults" };
  const faults: ModFault[] = [];
  for (const entry of named) {
    const parsed = parseFault(entry);
    if (parsed.kind === "invalid") return parsed;
    faults.push(parsed.fault);
  }
  const dropped = hasOwnKey(ledger, "faultsDropped") ? ledger.faultsDropped : 0;
  if (!safeInteger(dropped) || dropped < 0)
    return { kind: "invalid", field: "faultsDropped" };
  const since = hasOwnKey(ledger, "faultsDroppedSince") ? ledger.faultsDroppedSince : null;
  if (since !== null && !boundedIdentity(since)) return { kind: "invalid", field: "faultsDroppedSince" };
  // A count without its origin cannot continue across generations.
  if (dropped > 0 && since === null) return { kind: "invalid", field: "faultsDroppedSince" };
  return { kind: "valid", faults, faultsDropped: dropped, faultsDroppedSince: since };
}
