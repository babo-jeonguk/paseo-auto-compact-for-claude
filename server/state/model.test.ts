import assert from "node:assert/strict";
import { test } from "node:test";
import { deadlineOf, filesystemErrorCode, missing, sendByOf } from "./model";
import { existingResult, publicOperation } from "./operation-identity";
import { OBSERVATION_MS } from "../runtime/deadline";
import { storedOperation } from "../../tests/support/builders";

// A file system error as Node makes it: an Error carrying its code.
const failed = (code: unknown) => Object.assign(new Error("failed"), { code });

test("the file system codes the server acts on are told apart from every other error", () => {
  for (const code of ["ENOENT", "ENOTDIR", "EEXIST"] as const) assert.equal(filesystemErrorCode(failed(code)), code);
  for (const error of [failed("EACCES"), failed("EISDIR"), failed(2), new Error("no code"), null, undefined, "ENOENT"])
    assert.equal(filesystemErrorCode(error), null, String(error));
  assert.equal(missing(failed("ENOENT")), true, "a missing path is still the one absence");
  assert.equal(missing(failed("ENOTDIR")), false);
});

test("an operation without a send deadline has passed it, and zero is a time like any other", () => {
  assert.equal(sendByOf({}), 0);
  assert.equal(sendByOf({ sendBy: 0 }), 0);
  assert.equal(sendByOf({ sendBy: 5_000 }), 5_000);
});

test("the send deadline applies until the dispatch marker, and the observation deadline from it", () => {
  assert.equal(deadlineOf({ sendBy: 5_000 }), 5_000);
  assert.equal(deadlineOf({ sendBy: 5_000, evidence: {} }), 5_000);
  assert.equal(deadlineOf({}), 0);
  // A marker at zero is a marker, and the send deadline no longer counts.
  assert.equal(deadlineOf({ sendBy: 5_000, evidence: { dispatchStartedAt: 0 } }), OBSERVATION_MS);
  assert.equal(deadlineOf({ sendBy: Infinity, evidence: { dispatchStartedAt: 1_000 } }), 1_000 + OBSERVATION_MS);
});

test("a stored operation is shown without the fields kept for the worker", () => {
  const stored = storedOperation({ state: "observing", inputFingerprint: "fingerprint", owner: "worker", sendBy: 5_000,
    evidence: { dispatchStartedAt: 1_000 }, target: { sessionId: "session", activityKey: "activity" } });
  const shown = publicOperation(stored);
  assert.deepEqual(shown, { id: "operation", agentId: "a", revision: "revision",
    target: { sessionId: "session", activityKey: "activity" }, kind: "manual", state: "observing",
    createdAt: 0, updatedAt: 0, result: null });
  const answer = existingResult(stored);
  assert.deepEqual({ status: answer.status, operationId: answer.operationId, operation: answer.operation, code: answer.code },
    { status: "running", operationId: "operation", operation: shown, code: "existing" });
});
