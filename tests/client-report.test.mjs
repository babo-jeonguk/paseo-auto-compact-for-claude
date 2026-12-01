import assert from "node:assert/strict";
import { test } from "node:test";
import { createClientReporter } from "../client/report.ts";
import { CLIENT_DEFECT_LIMITS, clientDefectRpc } from "../shared/rpc.ts";
import { drainer } from "./support/drained.ts";

// A send that records each report the client hands the plugin server.
const recording = () => {
  const sent = [];
  return { sent, send: async input => { sent.push(input); return {}; } };
};

test("a defect's name, message, code, stack and causes reach the plugin server as one report", async () => {
  const { sent, send } = recording();
  const report = createClientReporter(send);
  const root = Object.assign(new RangeError("listing page out of range"), { code: "E_PAGE" });
  const middle = Object.assign(new Error("page failed", { cause: root }), { code: 7 });
  const error = new TypeError("reconcile failed", { cause: middle });
  report("discovery", error);
  assert.deepEqual(sent, [{ subject: "discovery", chain: [
    { kind: "error", name: "TypeError", message: "reconcile failed", stack: error.stack },
    { kind: "error", name: "Error", message: "page failed", code: "7", stack: middle.stack },
    { kind: "error", name: "RangeError", message: "listing page out of range", code: "E_PAGE", stack: root.stack },
  ] }]);
  assert.equal(clientDefectRpc.input.safeParse(sent[0]).success, true, "the report meets the server's input contract");
});

test("a thrown value that is not an error reaches the server as its description", async () => {
  const { sent, send } = recording();
  const report = createClientReporter(send);
  report("reduce motion", "not supported");
  report("reduce motion", undefined);
  report("reduce motion", { reason: "busy" });
  // A cause that is not an error ends the chain as its description; a missing one ends it there.
  report("discovery", new Error("read failed", { cause: 42 }));
  report("discovery", new Error("read failed", { cause: undefined }));
  assert.deepEqual(sent.map(({ chain }) => chain.map(entry => entry.kind === "value" ? entry.description : entry.message)),
    [["not supported"], ["undefined"], ["[object Object]"], ["read failed", "42"], ["read failed"]]);
  assert.deepEqual(sent.slice(0, 3).map(({ chain }) => chain[0].kind), ["value", "value", "value"]);
});

test("a report is bounded: long text is cut to the server's limits and the cause chain to a fixed depth", async () => {
  const { sent, send } = recording();
  const report = createClientReporter(send);
  let error = new Error("innermost");
  for (let depth = 0; depth < 20; depth++) error = new Error(`level ${depth}`, { cause: error });
  const long = new Error("m".repeat(CLIENT_DEFECT_LIMITS.message * 2));
  long.name = "N".repeat(CLIENT_DEFECT_LIMITS.name * 2);
  long.stack = "s".repeat(CLIENT_DEFECT_LIMITS.stack * 2);
  Object.assign(long, { code: "c".repeat(CLIENT_DEFECT_LIMITS.code * 2) });
  report("discovery", error);
  report("x".repeat(CLIENT_DEFECT_LIMITS.subject * 2), long);
  report("reduce motion", "d".repeat(CLIENT_DEFECT_LIMITS.message * 2));
  assert.equal(sent[0].chain.length, CLIENT_DEFECT_LIMITS.causes + 1, "the defect and its first causes");
  assert.deepEqual(sent[1].subject.length, CLIENT_DEFECT_LIMITS.subject);
  const [entry] = sent[1].chain;
  assert.deepEqual([entry.name.length, entry.message.length, entry.code.length, entry.stack.length],
    [CLIENT_DEFECT_LIMITS.name, CLIENT_DEFECT_LIMITS.message, CLIENT_DEFECT_LIMITS.code, CLIENT_DEFECT_LIMITS.stack]);
  assert.equal(sent[2].chain[0].description.length, CLIENT_DEFECT_LIMITS.message);
  for (const input of sent) assert.equal(clientDefectRpc.input.safeParse(input).success, true);
});

test("a cause chain that loops is sent once around", async () => {
  const { sent, send } = recording();
  const report = createClientReporter(send);
  const first = new Error("first"), second = new Error("second", { cause: first });
  Object.assign(first, { cause: second });
  report("discovery", first);
  assert.deepEqual(sent[0].chain.map(entry => entry.message), ["first", "second"]);
});

test("a report the host does not answer goes nowhere: it is not retried and does not reject", async () => {
  const drained = drainer();
  let calls = 0;
  const unreachable = new Error("Daemon client closed");
  const rejecting = createClientReporter(async () => { calls++; throw unreachable; });
  // A send that throws before it returns a promise ends the same way.
  const throwing = createClientReporter(() => { calls++; throw unreachable; });
  assert.equal(rejecting("discovery", new Error("reconcile failed")), undefined);
  assert.equal(throwing("discovery", new Error("reconcile failed")), undefined);
  // An unhandled rejection would fail this test file.
  await drained();
  assert.equal(calls, 2, "each report is sent once");
});
