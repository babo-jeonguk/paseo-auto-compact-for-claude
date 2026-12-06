import assert from "node:assert/strict";
import test from "node:test";
import { anInstanceOf, sameAs } from "../tests/support/same";
import { BOT_LOGIN, InvalidGhPayload, appendMarker, parseBotIssues, parseGhJson } from "./github-records";

test("gh output that is not JSON fails as a gh payload error naming the command", () => {
  assert.deepEqual(parseGhJson('[{"number":1}]', "issue list"), [{ number: 1 }]);
  assert.throws(
    () => parseGhJson("not json", "issue list"),
    sameAs(anInstanceOf(InvalidGhPayload, { name: "InvalidGhPayload", command: "issue list", field: "json" })),
  );
});

test("only issues the Actions bot opened are automation records; anyone else's are ignored", () => {
  assert.equal(BOT_LOGIN, "app/github-actions", "the author form gh --json prints for the Actions bot");
  const issues = parseBotIssues([
    { number: 1, body: "bot body", author: { login: "app/github-actions", is_bot: true } },
    { number: 2, body: "human body", author: { login: "someone", is_bot: false } },
    { number: 3, body: "another app", author: { login: "app/renovate", is_bot: true } },
    { number: 4, body: "user named like the bot", author: { login: "app/github-actions", is_bot: false } },
  ]);
  assert.deepEqual(issues, [{ number: 1, body: "bot body" }]);
});

test("an issue list of the wrong shape fails as a gh payload error", () => {
  assert.throws(
    () => parseBotIssues({ not: "an array" }),
    sameAs(anInstanceOf(InvalidGhPayload, { name: "InvalidGhPayload", command: "issue list", field: "root" })),
  );
  assert.throws(
    () => parseBotIssues([{ number: 1, body: "b" }]),
    sameAs(anInstanceOf(InvalidGhPayload, { name: "InvalidGhPayload", command: "issue list", field: "root" })),
  );
});

test("a marker is appended to a record body on its own line", () => {
  assert.equal(appendMarker("first\n<!-- m1 -->\n\n", "<!-- m2 -->"), "first\n<!-- m1 -->\n<!-- m2 -->\n");
  assert.equal(appendMarker("", "<!-- m1 -->"), "<!-- m1 -->\n");
});
