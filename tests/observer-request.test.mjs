import assert from "node:assert/strict";
import { test } from "node:test";
import { InvalidObserverRequest, parseObserverRequest } from "../shared/observer.ts";
import { anInstanceOf, assertSame } from "./support/same.ts";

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
