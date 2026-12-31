import assert from "node:assert/strict";
import { test } from "node:test";
import { createClientReporter } from "./report.ts";
import { CLIENT_DEFECT_LIMITS, clientDefectRpc } from "../../shared/rpc.ts";
import { drainer } from "../../tests/support/drained.ts";
import { cleanupScope } from "../../tests/support/scope.ts";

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
  // What the Paseo client rejects with when the host is gone: its connection
  // codes on DaemonConnectionError, or a plain error once it has closed. The
  // app itself rejects with the last one while it has no client for the host.
  const unreachable = [
    Object.assign(new Error("connection lost"), { code: "DAEMON_CONNECTION_LOST" }),
    Object.assign(new Error("request timed out"), { code: "DAEMON_REQUEST_TIMEOUT" }),
    new Error("Daemon client closed"),
    new Error("Paseo host is disconnected: srv_x"),
  ];
  for (const failure of unreachable) {
    const rejecting = createClientReporter(async () => { calls++; throw failure; });
    // A send that throws before it returns a promise ends the same way.
    const throwing = createClientReporter(() => { calls++; throw failure; });
    assert.equal(rejecting("discovery", new Error("reconcile failed")), undefined);
    assert.equal(throwing("discovery", new Error("reconcile failed")), undefined);
  }
  // An unhandled rejection would fail this test file.
  await drained();
  assert.equal(calls, 2 * unreachable.length, "each report is sent once");
});

// How long the child below may take: far more than starting Node with the
// TypeScript loader takes on a slow CI runner.
const CHILD_MS = 15_000;

test("any other failure of a report's send reaches the platform as an unhandled rejection", async (t) => {
  const scope = cleanupScope(t);
  const module = new URL("./report.ts", import.meta.url).href;
  const loader = new URL("../../tests/support/loader.mjs", import.meta.url).href;
  // Each failure is told apart by identity in the child: a report Paseo
  // refuses with its own code, a response that fails the contract's
  // validation, and a defect in the send, rejected or thrown.
  const program = `import { createClientReporter } from ${JSON.stringify(module)};\n` +
    `class ZodError extends Error {}\n` +
    `const failures = { refused: Object.assign(new Error("refused"), { code: "PLUGIN_RPC_ERROR" }),\n` +
    `  invalid: new ZodError("invalid response"), defect: new TypeError("send failed"), thrown: new RangeError("thrown") };\n` +
    `const seen = [];\n` +
    `process.on("unhandledRejection", reason => {\n` +
    `  seen.push(Object.keys(failures).find(name => failures[name] === reason) ?? "other");\n` +
    `});\n` +
    `process.on("exit", () => { console.log(JSON.stringify(seen)); });\n` +
    `for (const name of ["refused", "invalid", "defect"])\n` +
    `  createClientReporter(async () => { throw failures[name]; })("discovery", new Error("reconcile failed"));\n` +
    `createClientReporter(() => { throw failures.thrown; })("discovery", new Error("reconcile failed"));\n`;
  const { stdout } = await scope.run(process.execPath, ["--import", loader, "--input-type=module", "--eval", program],
    { timeout: CHILD_MS });
  assert.deepEqual(JSON.parse(stdout).sort(), ["defect", "invalid", "refused", "thrown"],
    "each failure reaches the platform once, as itself");
});

test("a refusal for lack of access is neither reported nor, as the report's own answer, a defect", async t => {
  const denied = Object.assign(new Error("denied"), { requestId: "request", userMessage: "denied", code: "access_denied" });
  const { sent, send } = recording();
  createClientReporter(send)("discovery", denied);
  assert.deepEqual(sent, []);
  const unhandled = [];
  const seen = error => { unhandled.push(error); };
  process.on("unhandledRejection", seen);
  cleanupScope(t).defer(() => process.off("unhandledRejection", seen));
  createClientReporter(async () => { throw denied; })("discovery", new Error("a defect"));
  await drainer()();
  assert.deepEqual(unhandled, []);
});
