import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import contribute from "../index.server";
import { ClientDefect, clientDefect, logLine } from "./report";
import { cleanupScope } from "../tests/support/scope";
import { paseoHome, pluginHost } from "../tests/support/plugin-host";
import { testReporter } from "../tests/support/report";
import { anInstanceOf, sameAs } from "../tests/support/same";
import { DEFAULT_SETTINGS } from "../shared/settings";
import { CLIENT_DEFECT_LIMITS, clientDefectRpc } from "../shared/rpc";

type Report = (input: unknown, context: { paseo: unknown }) => Promise<unknown>;

const STACK = "TypeError: reconcile failed\n    at reconcile (client/discovery.ts:10:5)";
const defect = {
  subject: "discovery",
  chain: [
    { kind: "error", name: "TypeError", message: "reconcile failed", stack: STACK },
    { kind: "error", name: "RangeError", message: "listing page out of range", code: "E_PAGE" },
    { kind: "value", description: "undefined" },
  ],
};

async function started(t: Parameters<typeof cleanupScope>[0], prefix: string) {
  const scope = cleanupScope(t);
  await paseoHome(scope, prefix);
  const logged = testReporter(scope);
  const { server, handler } = pluginHost(DEFAULT_SETTINGS);
  scope.defer(contribute(server, { log: logged.log }));
  return { logged, report: (input: unknown) => handler<Report>(clientDefectRpc.name)(input, { paseo: {} }) };
}

test("a client defect is logged once under the client and the work it came from, with its stack and causes", async (t) => {
  const { logged, report } = await started(t, "compact-client-defect-");
  assert.deepEqual(await report(defect), {});
  assert.deepEqual(await report(defect), {}, "the same cause reported again");
  logged.assertReports([{
    subject: "client discovery",
    error: anInstanceOf(ClientDefect, {
      name: "TypeError", message: "reconcile failed", code: null, stack: STACK,
      cause: anInstanceOf(ClientDefect, {
        name: "RangeError", message: "listing page out of range", code: "E_PAGE",
        cause: anInstanceOf(ClientDefect, { name: "ClientDefect", message: "undefined", code: null }),
      }),
    }),
  }], "deduplicated as a server failure is: once per cause and subject");
});

test("a client defect that carries a host connection code or the closed-client message is logged at once", async (t) => {
  const { logged, report } = await started(t, "compact-client-defect-host-");
  await report({ subject: "settings save",
    chain: [{ kind: "error", name: "DaemonConnectionError", message: "lost", code: "DAEMON_CONNECTION_LOST" }] });
  await report({ subject: "discovery", chain: [{ kind: "error", name: "Error", message: "Daemon client closed" }] });
  logged.assertReports([
    { subject: "client settings save", error: anInstanceOf(ClientDefect, { code: "DAEMON_CONNECTION_LOST" }) },
    { subject: "client discovery", error: anInstanceOf(ClientDefect, { message: "Daemon client closed" }) },
  ], "a client's error is a defect being reported, not this server's host connection, so no outage grace applies");
});

test("an oversized or malformed client report, its subject included, is refused by the input contract", async (t) => {
  const { report } = await started(t, "compact-client-defect-refused-");
  const entry = defect.chain[0];
  const refused = [
    { ...defect, subject: "" },
    { ...defect, subject: "x".repeat(CLIENT_DEFECT_LIMITS.subject + 1) },
    { ...defect, chain: [] },
    { ...defect, chain: Array.from({ length: CLIENT_DEFECT_LIMITS.causes + 2 }, () => entry) },
    { ...defect, chain: [{ ...entry, name: "n".repeat(CLIENT_DEFECT_LIMITS.name + 1) }] },
    { ...defect, chain: [{ ...entry, message: "m".repeat(CLIENT_DEFECT_LIMITS.message + 1) }] },
    { ...defect, chain: [{ ...entry, code: "c".repeat(CLIENT_DEFECT_LIMITS.code + 1) }] },
    { ...defect, chain: [{ ...entry, stack: "s".repeat(CLIENT_DEFECT_LIMITS.stack + 1) }] },
    { ...defect, chain: [{ kind: "value", description: "d".repeat(CLIENT_DEFECT_LIMITS.message + 1) }] },
    { ...defect, chain: [{ kind: "other", message: "?" }] },
    // A value that is not an error ends the chain: nothing can follow it.
    { ...defect, chain: [{ kind: "value", description: "undefined" }, entry] },
    { subject: "discovery" },
  ];
  for (const input of refused) await assert.rejects(report(input), sameAs(anInstanceOf(z.ZodError)));
  // Nothing refused reached the log; the test reporter fails the test on anything unasserted.
});

test("the log line of a client defect holds every cause it sent", () => {
  const chain = Array.from({ length: CLIENT_DEFECT_LIMITS.causes + 1 },
    (_, depth) => ({ kind: "error" as const, name: "Error", message: `level-${depth}-marker` }));
  const line = logLine("client discovery", clientDefect(chain));
  for (const entry of chain) assert.ok(line.includes(entry.message), `${entry.message} is in the log line`);
});

test("a client stack that lists only frames is logged under the error's name and message", () => {
  // JavaScriptCore and SpiderMonkey leave the "Name: message" line out of a stack.
  const frames = "reconcile@http://localhost/client.js:10:5\nrefresh@http://localhost/client.js:20:3";
  const defect = clientDefect([{ kind: "error", name: "TypeError", message: "frames-only-marker", stack: frames }]);
  assert.equal(defect.stack, `TypeError: frames-only-marker\n${frames}`);
  const sent = `TypeError: v8-marker\n    at reconcile (client/discovery.ts:10:5)`;
  assert.equal(clientDefect([{ kind: "error", name: "TypeError", message: "v8-marker", stack: sent }]).stack, sent,
    "a stack that starts with that line is kept as sent");
  assert.ok(logLine("client discovery", defect).includes("frames-only-marker"));
  // V8 writes the name alone for an empty message, and a longer first line is another error's header.
  const bare = "Error\n    at reconcile (client/discovery.ts:10:5)";
  assert.equal(clientDefect([{ kind: "error", name: "Error", message: "", stack: bare }]).stack, bare);
  const longer = "TypeError: v8-marker and more\n    at reconcile (client/discovery.ts:10:5)";
  assert.equal(clientDefect([{ kind: "error", name: "TypeError", message: "v8-marker", stack: longer }]).stack,
    `TypeError: v8-marker\n${longer}`);
});
