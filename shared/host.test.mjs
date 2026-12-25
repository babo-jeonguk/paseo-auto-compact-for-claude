import assert from "node:assert/strict";
import { test } from "node:test";
import { hostDisconnected } from "./host.ts";
import { agentDirectory } from "../tests/support/agent-directory.mjs";
import { cleanupScope } from "../tests/support/scope.ts";

for (const { reason, error, code } of [
  { reason: "the SDK close wording", error: "Daemon client closed" },
  { reason: "the connection-loss code", error: "Directory refused", code: "DAEMON_CONNECTION_LOST" },
  { reason: "the request-timeout code", error: "Directory refused", code: "DAEMON_REQUEST_TIMEOUT" },
  { reason: "an ordinary refusal code", error: "Directory refused", code: "access_denied" },
]) {
  test(`an RPC refusal with ${reason} is reportable`, async t => {
    const daemon = agentDirectory(cleanupScope(t));
    await daemon.connect();
    const read = daemon.paseo.agents.list({});
    const request = await daemon.list(0);
    const rejected = assert.rejects(read, failure => {
      assert.ok(failure instanceof Error);
      assert.equal(failure.requestId, request.requestId);
      assert.equal(failure.code, code);
      assert.equal(hostDisconnected(failure), false);
      return true;
    });
    request.emit("rpc_error", { requestId: request.requestId, error, code });
    await rejected;
  });
}

test("an outstanding SDK request sees a host condition after close", async t => {
  const daemon = agentDirectory(cleanupScope(t));
  await daemon.connect();
  const read = daemon.paseo.agents.list({});
  await daemon.list(0);
  const rejected = assert.rejects(read, failure => {
    assert.equal(Object.getPrototypeOf(failure), Error.prototype);
    assert.equal("code" in failure, false);
    return hostDisconnected(failure);
  });
  await daemon.close();
  await rejected;
});

test("an outstanding SDK request sees a host condition after disconnect", async t => {
  const daemon = agentDirectory(cleanupScope(t));
  await daemon.connect();
  const read = daemon.paseo.agents.list({});
  await daemon.list(0);
  const rejected = assert.rejects(read, failure => {
    assert.equal(failure.code, "DAEMON_CONNECTION_LOST");
    return hostDisconnected(failure);
  });
  daemon.disconnect();
  await rejected;
});

test("an unanswered SDK request sees a host condition at its own deadline", async t => {
  const daemon = agentDirectory(cleanupScope(t));
  await daemon.connect();
  // This is the SDK operation's deadline. The transport leaves the request unanswered.
  const expiry = assert.rejects(daemon.paseo.agents.list({ timeout: 1 }), failure => {
    assert.equal(failure.code, "DAEMON_REQUEST_TIMEOUT");
    return hostDisconnected(failure);
  });
  await daemon.list(0);
  await expiry;
});

test("the SDK close wording requires a plain uncoded Error", () => {
  const wording = "Daemon client closed";
  assert.equal(hostDisconnected(new RangeError(wording)), false);
  assert.equal(hostDisconnected(Object.assign(new Error(wording), { code: "invalid_response" })), false);
  assert.equal(hostDisconnected(new Error("Client closed unexpectedly")), false);
  assert.equal(hostDisconnected(wording), false);
});
