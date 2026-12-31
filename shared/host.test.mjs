import assert from "node:assert/strict";
import { test } from "node:test";
import { accessDenied, hostDisconnected } from "./host.ts";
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

// The app throws the second wording itself, before a request reaches the SDK,
// when it has no client for the host: packages/app/src/plugins/server-channel.ts
// in Paseo 0.21.6 and 0.22.4. What follows the colon is the host's own ID.
for (const wording of ["Daemon client closed", "Paseo host is disconnected: station/east:2"]) {
  test(`"${wording}" is a host condition only as a plain uncoded Error`, () => {
    assert.equal(hostDisconnected(new Error(wording)), true);
    assert.equal(hostDisconnected(new RangeError(wording)), false);
    assert.equal(hostDisconnected(Object.assign(new Error(wording), { code: "invalid_response" })), false);
    assert.equal(hostDisconnected(new Error(`Listing failed: ${wording}`)), false);
    assert.equal(hostDisconnected(wording), false);
  });
}

// The same app module throws these after a disposal or a plugin stop. They say
// nothing about the host, so a use after either stays visible.
test("the app's other plain errors are not host conditions", () => {
  for (const wording of ["Paseo client is released: srv_x", "Subscription released", "Plugin has stopped"])
    assert.equal(hostDisconnected(new Error(wording)), false, wording);
});

// How a refusal for lack of access reaches the plugin: Paseo's own reply, and
// the plugin server's, of which Paseo keeps the message behind its own words.
for (const { reason, error, code, denied } of [
  { reason: "Paseo's access refusal", error: "Directory refused", code: "access_denied", denied: true },
  { reason: "the plugin server's access refusal", error: "Request failed: AUTO_COMPACT_ACCESS_DENIED", code: "handler_error", denied: true },
  { reason: "another handler failure", error: "Request failed: Directory refused", code: "handler_error", denied: false },
  { reason: "a handler failure that only ends with the refusal", error: "Request failed: ENOENT AUTO_COMPACT_ACCESS_DENIED", code: "handler_error", denied: false },
  { reason: "the refusal's words under another code", error: "AUTO_COMPACT_ACCESS_DENIED", code: "invalid_input", denied: false },
]) {
  test(`${reason} ${denied ? "says" : "does not say"} the account has no access`, async t => {
    const daemon = agentDirectory(cleanupScope(t));
    await daemon.connect();
    const read = daemon.paseo.agents.list({});
    const request = await daemon.list(0);
    const rejected = assert.rejects(read, failure => {
      assert.equal(accessDenied(failure), denied);
      assert.equal(accessDenied(Object.assign(new Error("Subscription refused", { cause: failure }), { code: "forbidden" })), denied);
      return true;
    });
    request.emit("rpc_error", { requestId: request.requestId, error, code });
    await rejected;
  });
}

test("an error that is no reply to a request does not say the account has no access", () => {
  assert.equal(accessDenied(Object.assign(new Error("AUTO_COMPACT_ACCESS_DENIED"), { code: "access_denied" })), false);
  assert.equal(accessDenied(Object.assign(new Error("refused"), { code: "forbidden" })), false);
  assert.equal(accessDenied("AUTO_COMPACT_ACCESS_DENIED"), false);
});
