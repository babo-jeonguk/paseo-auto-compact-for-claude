import assert from "node:assert/strict";
import { test } from "node:test";
import {
  InvalidObserverRequest, MOD_FAULT_LIMIT, MOD_FAULT_MESSAGE_MAX, OBSERVER_FILE_MAX_BYTES, OBSERVER_ID_MAX_LENGTH,
  parseCheckedState, parseModFaults, parseObserverRequest,
} from "../../shared/observer.ts";
import { anInstanceOf, assertSame } from "../support/same.ts";
import { preparedRequest } from "../support/builders.ts";

// A request as the server publishes it, with every field a guard compares.
const prepared = {
  id: "operation-1", preparation: "preparation-1", launchId: "launch-1", generation: "generation-1",
  sessionId: "native-1", revision: 3, preparedAt: 1_000_000, expiresAt: 1_030_000, requireCache: true,
  cacheDeadline: 4_600_000, clockEpoch: 0, status: "prepared",
};
const parse = value => parseObserverRequest(JSON.stringify(value));
const invalid = field => ({ kind: "unreadable", error: anInstanceOf(InvalidObserverRequest, { field }) });
// `record` without the fields `names`.
const without = (record, ...names) => Object.fromEntries(Object.entries(record).filter(([name]) => !names.includes(name)));
const preparedFields = without(prepared, "status");

test("the placeholder session open writes is read as the placeholder", () => {
  assertSame(parse({}), { kind: "placeholder" });
});

test("a prepared request is read with every field a guard compares", () => {
  assertSame(parse(prepared), { kind: "prepared", request: preparedFields });
  assertSame(parse(without(prepared, "preparation")), { kind: "prepared", request: without(preparedFields, "preparation") },
    "a request from an earlier server names no preparation and still reads");
  const addedLater = { by: "a newer release" };
  assertSame(parse({ ...prepared, addedLater }), { kind: "prepared", request: { ...preparedFields, addedLater } },
    "a field this release does not know is kept beside the ones it checks");
  assertSame(parse({ ...prepared, sessionId: null }), { kind: "prepared", request: { ...preparedFields, sessionId: null } });
  for (const cacheDeadline of [null, 4_600_000]) {
    const request = { ...prepared, requireCache: false, cacheDeadline };
    assertSame(parse(request), { kind: "prepared", request: { ...preparedFields, requireCache: false, cacheDeadline } },
      `a request that does not require the cache reads with a cache deadline of ${cacheDeadline}`);
  }
  assertSame(parse({ ...without(prepared, "cacheDeadline"), requireCache: false }),
    { kind: "prepared", request: { ...preparedFields, requireCache: false, cacheDeadline: null } },
    "a request that does not require the cache may name no deadline");
});

test("the tests' prepared request is one the parser reads as prepared, with the same fields", () => {
  const without = (record, field) => Object.fromEntries(Object.entries(record).filter(([name]) => name !== field));
  // The file holds what the server writes: everything but the folder it wrote to.
  const written = without(preparedRequest(), "directory");
  const parsed = parseObserverRequest(JSON.stringify(written));
  assert.equal(parsed.kind, "prepared");
  assert.deepEqual(parsed.request, without(written, "status"));
});

test("a prepared request missing or mistyping any field a guard compares is unreadable, naming that field", () => {
  const wrong = {
    id: ["", 1, null], preparation: ["", 1, null], launchId: ["", 1, null], generation: ["", 1, null],
    sessionId: [1, undefined], revision: [-1, 1.5, "3", null], preparedAt: [Infinity, NaN, "1", null],
    expiresAt: [Infinity, "1", null], clockEpoch: [1.5, "0", null], requireCache: ["true", 1, null],
  };
  for (const [field, values] of Object.entries(wrong)) for (const value of values) {
    const record = value === undefined ? without(prepared, field) : { ...prepared, [field]: value };
    assertSame(parse(record), invalid(field), `${field}: ${JSON.stringify(value)}`);
  }
  for (const field of ["id", "launchId", "generation", "revision", "preparedAt", "expiresAt", "clockEpoch", "requireCache"]) {
    assertSame(parse(without(prepared, field)), invalid(field), `${field} missing`);
  }
  for (const cacheDeadline of [null, Infinity, "4600000", undefined]) {
    const record = cacheDeadline === undefined ? without(prepared, "cacheDeadline") : { ...prepared, cacheDeadline };
    assertSame(parse(record), invalid("cacheDeadline"), `a cache-requiring request with a deadline of ${cacheDeadline}`);
  }
  assertSame(parse({ ...prepared, requireCache: false, cacheDeadline: "4600000" }), invalid("cacheDeadline"));
  // JSON.stringify writes a non-finite number as null, so these are written by hand.
  for (const field of ["preparedAt", "expiresAt", "cacheDeadline"])
    assertSame(parseObserverRequest(JSON.stringify(prepared).replace(`"${field}":${prepared[field]}`, `"${field}":1e400`)),
      invalid(field), `${field} that parses as Infinity`);
});

test("a retired request is read as settled or cancelled with the identity it retired", () => {
  for (const status of ["settled", "cancelled"]) {
    assertSame(parse({ id: "operation-1", preparation: "preparation-1", status }),
      { kind: status, id: "operation-1", preparation: "preparation-1" });
    assertSame(parse({ id: "operation-1", status }), { kind: status, id: "operation-1" },
      "a retirement of a request from an earlier server names no preparation");
    assertSame(parse({ status }), invalid("id"));
    assertSame(parse({ id: "operation-1", preparation: "", status }), invalid("preparation"));
  }
});

test("a well-formed record whose status this release does not know is other, not a fault", () => {
  assertSame(parse({ id: "operation-1", status: "future-state" }), { kind: "other", status: "future-state" });
  assertSame(parse({ status: "future-state" }), { kind: "other", status: "future-state" });
});

test("bad JSON, a value that is not a record, and a record with no usable status are unreadable", () => {
  const unparsed = parseObserverRequest("{\"id\":");
  assert.equal(unparsed.kind, "unreadable");
  assert.ok(unparsed.error instanceof SyntaxError, "bad JSON keeps the parse error");
  for (const value of [null, [], "prepared", 1, true])
    assertSame(parse(value), invalid("request"), JSON.stringify(value));
  for (const status of ["", 1, null]) assertSame(parse({ id: "operation-1", status }), invalid("status"), JSON.stringify(status));
  assertSame(parse({ preparation: "preparation-1" }), invalid("status"), "a record with neither a status nor an operation");
  // Other is a status this release does not know; a record with none has no
  // state at all, and read as other a prepared request that lost its status
  // would let a manual /compact through unchecked.
  assertSame(parse(preparedFields), invalid("status"), "a prepared request with its status removed");
  assertSame(parse({ id: "operation-1" }), invalid("status"), "a record that names only an operation");
});

test("the observer limits are the agreed values", () => {
  assertSame({ OBSERVER_FILE_MAX_BYTES, OBSERVER_ID_MAX_LENGTH, MOD_FAULT_LIMIT, MOD_FAULT_MESSAGE_MAX },
    { OBSERVER_FILE_MAX_BYTES: 32_768, OBSERVER_ID_MAX_LENGTH: 256, MOD_FAULT_LIMIT: 8, MOD_FAULT_MESSAGE_MAX: 500 });
});

// An identity the observer copies into a receipt path or a ledger must stay
// encodable and within the bound; the server writes UUIDs.
const longest = "x".repeat(OBSERVER_ID_MAX_LENGTH);
const tooLong = "x".repeat(OBSERVER_ID_MAX_LENGTH + 1);
const loneSurrogate = "operation-\ud800";

test("every identity a request names is a well-formed string within the bound, or the request is unreadable", () => {
  for (const field of ["id", "preparation", "launchId", "generation", "sessionId"]) {
    assertSame(parse({ ...prepared, [field]: longest }), { kind: "prepared", request: { ...preparedFields, [field]: longest } },
      `${field} at the bound reads`);
    assertSame(parse({ ...prepared, [field]: tooLong }), invalid(field), `${field} past the bound`);
    assertSame(parse({ ...prepared, [field]: loneSurrogate }), invalid(field), `${field} with a lone surrogate`);
  }
  for (const status of ["settled", "cancelled"]) for (const field of ["id", "preparation"]) {
    const retired = { id: "operation-1", preparation: "preparation-1", status };
    assertSame(parse({ ...retired, [field]: tooLong }), invalid(field), `${status} ${field} past the bound`);
    assertSame(parse({ ...retired, [field]: loneSurrogate }), invalid(field), `${status} ${field} with a lone surrogate`);
  }
});

test("a request's revision and clock epoch are safe integers, so a value copied into a receipt stays readable", () => {
  for (const field of ["revision", "clockEpoch"]) {
    assertSame(parse({ ...prepared, [field]: Number.MAX_SAFE_INTEGER }),
      { kind: "prepared", request: { ...preparedFields, [field]: Number.MAX_SAFE_INTEGER } }, `${field} at the largest safe integer`);
    assertSame(parse({ ...prepared, [field]: 2 ** 53 }), invalid(field), `${field} past the safe integers`);
  }
});

// The checked state as a ledger persists it; the Mod's restore and the
// server's reuse check read it through this one validator.
const invalidField = field => ({ kind: "invalid", field });

test("the persisted checked state is a bounded preparation key or null, and a boolean or absent unknown flag", () => {
  assertSame(parseCheckedState({ checkedPreparation: "preparation-1", checkedUnknown: true }),
    { kind: "valid", checkedPreparation: "preparation-1", checkedUnknown: true });
  assertSame(parseCheckedState({ checkedPreparation: null }), { kind: "valid", checkedPreparation: null, checkedUnknown: false },
    "a ledger from the build before this one has no unknown flag");
  assertSame(parseCheckedState({ checkedPreparation: longest, checkedUnknown: false }),
    { kind: "valid", checkedPreparation: longest, checkedUnknown: false });
  for (const checkedPreparation of ["", 1, tooLong, loneSurrogate, undefined])
    assertSame(parseCheckedState(checkedPreparation === undefined ? {} : { checkedPreparation }), invalidField("checkedPreparation"),
      `checkedPreparation ${JSON.stringify(checkedPreparation)}`);
  for (const checkedUnknown of [null, "true", 1])
    assertSame(parseCheckedState({ checkedPreparation: null, checkedUnknown }), invalidField("checkedUnknown"),
      `checkedUnknown ${JSON.stringify(checkedUnknown)}`);
});

// A fault as the Mod persists it, stamped by the save that wrote it.
const fault = {
  id: "fault-1", generation: "generation-1", at: 1_000_000, stage: "request.parse", kind: "unreadable",
  message: "not valid JSON",
};

test("persisted diagnostics read as the faults, the dropped count and the generation that started it", () => {
  const full = { ...fault, operationId: "operation-1", preparation: "preparation-1", called: true };
  assertSame(parseModFaults({ faults: [fault, full], faultsDropped: 2, faultsDroppedSince: "generation-1" }),
    { kind: "valid", faults: [fault, full], faultsDropped: 2, faultsDroppedSince: "generation-1" });
  assertSame(parseModFaults({}), { kind: "valid", faults: [], faultsDropped: 0, faultsDroppedSince: null },
    "a ledger from the build before this one has no diagnostics");
  assertSame(parseModFaults({ faults: [fault], faultsDropped: 0 }),
    { kind: "valid", faults: [fault], faultsDropped: 0, faultsDroppedSince: null }, "nothing dropped needs no origin");
  assertSame(parseModFaults({ faults: [{ ...fault, addedLater: 1 }] }),
    { kind: "valid", faults: [fault], faultsDropped: 0, faultsDroppedSince: null },
    "a field a later build adds to a fault is not part of it here");
  const limit = Array.from({ length: MOD_FAULT_LIMIT }, (_, index) => ({ ...fault, id: `fault-${index}` }));
  assertSame(parseModFaults({ faults: limit }), { kind: "valid", faults: limit, faultsDropped: 0, faultsDroppedSince: null });
  const message = "m".repeat(MOD_FAULT_MESSAGE_MAX);
  assertSame(parseModFaults({ faults: [{ ...fault, message }] }),
    { kind: "valid", faults: [{ ...fault, message }], faultsDropped: 0, faultsDroppedSince: null });
});

test("diagnostics that break their shape are invalid, naming the first field that does", () => {
  const cases = [
    [{ faults: {} }, "faults"],
    [{ faults: Array.from({ length: MOD_FAULT_LIMIT + 1 }, (_, index) => ({ ...fault, id: `fault-${index}` })) }, "faults"],
    [{ faults: [null] }, "faults"],
    [{ faults: [{ ...fault, id: "" }] }, "faults.id"],
    [{ faults: [{ ...fault, id: tooLong }] }, "faults.id"],
    [{ faults: [{ ...fault, generation: loneSurrogate }] }, "faults.generation"],
    [{ faults: [{ ...fault, at: null }] }, "faults.at"],
    [{ faults: [{ ...fault, at: "1" }] }, "faults.at"],
    [{ faults: [{ ...fault, stage: "" }] }, "faults.stage"],
    [{ faults: [{ ...fault, kind: 1 }] }, "faults.kind"],
    [{ faults: [{ ...fault, message: "m".repeat(MOD_FAULT_MESSAGE_MAX + 1) }] }, "faults.message"],
    [{ faults: [{ ...fault, message: "two\nlines" }] }, "faults.message"],
    [{ faults: [{ ...fault, operationId: "" }] }, "faults.operationId"],
    [{ faults: [{ ...fault, preparation: tooLong }] }, "faults.preparation"],
    [{ faults: [{ ...fault, called: "true" }] }, "faults.called"],
    [{ faultsDropped: -1, faultsDroppedSince: "generation-1" }, "faultsDropped"],
    [{ faultsDropped: 2 ** 53, faultsDroppedSince: "generation-1" }, "faultsDropped"],
    [{ faultsDropped: 1.5, faultsDroppedSince: "generation-1" }, "faultsDropped"],
    [{ faultsDropped: 1 }, "faultsDroppedSince"],
    [{ faultsDropped: 1, faultsDroppedSince: "" }, "faultsDroppedSince"],
    [{ faultsDroppedSince: 1 }, "faultsDroppedSince"],
  ];
  for (const [value, field] of cases) assertSame(parseModFaults(value), invalidField(field), JSON.stringify(value));
});
