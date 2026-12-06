import assert from "node:assert/strict";
import test from "node:test";
import { anInstanceOf, sameAs } from "../tests/support/same";
import {
  BOT_LOGIN,
  BOT_TYPE,
  InvalidGhPayload,
  parseCommentPages,
  parseGhJson,
  parseIssuePages,
  parsePullPages,
} from "./github-records";

const BOT = { login: "github-actions[bot]", type: "Bot" };

test("gh output that is not JSON fails as a gh payload error naming the read", () => {
  assert.deepEqual(parseGhJson('[[{"number":1}]]', "issues"), [[{ number: 1 }]]);
  assert.throws(
    () => parseGhJson("not json", "issues"),
    sameAs(anInstanceOf(InvalidGhPayload, { name: "InvalidGhPayload", command: "issues", field: "json" })),
  );
});

test("only issues the Actions bot opened are records; pull requests, anyone else's and authorless issues are not", () => {
  assert.equal(BOT_LOGIN, "github-actions[bot]", "the REST login of the Actions bot");
  assert.equal(BOT_TYPE, "Bot");
  const issues = parseIssuePages([
    [
      { number: 1, body: "bot body", user: BOT },
      { number: 2, body: null, user: BOT },
      { number: 3, body: "bump PR", user: BOT, pull_request: { url: "https://example.test/pulls/3" } },
    ],
    [
      { number: 4, body: "human", user: { login: "someone", type: "User" } },
      { number: 5, body: "named like the bot", user: { login: "github-actions[bot]", type: "User" } },
      { number: 6, body: "another app", user: { login: "renovate[bot]", type: "Bot" } },
      { number: 7, body: "deleted account", user: null },
      { number: 8, user: BOT },
    ],
    [],
  ]);
  assert.deepEqual(issues, [
    { number: 1, body: "bot body" },
    { number: 2, body: "" },
    { number: 8, body: "" },
  ]);
});

test("only comments the Actions bot posted are records, in order across pages", () => {
  const comments = parseCommentPages([
    [
      { body: "first", user: BOT },
      { body: "forged", user: { login: "someone", type: "User" } },
    ],
    [
      { body: null, user: BOT },
      { body: "deleted account", user: null },
      { user: BOT },
      { body: "second", user: BOT },
    ],
  ]);
  assert.deepEqual(comments, ["first", "", "", "second"]);
});

test("pull requests are read across pages with a null body read as empty", () => {
  assert.deepEqual(parsePullPages([[{ number: 90, body: null }], [{ number: 91, body: "b" }]]), [
    { number: 90, body: "" },
    { number: 91, body: "b" },
  ]);
  assert.deepEqual(parsePullPages([[]]), []);
});

test("REST pages of the wrong shape fail as a gh payload error naming the read", () => {
  const cases: Array<[(raw: unknown) => unknown, string, unknown]> = [
    [parseIssuePages, "issues", [{ number: 1, body: "b", user: BOT }]],
    [parseIssuePages, "issues", [[{ number: 1, body: "b" }]]],
    [parseCommentPages, "comments", [[{ body: "b", user: { login: "x" } }]]],
    [parseCommentPages, "comments", [[{ body: 42, user: BOT }]]],
    [parsePullPages, "pulls", { not: "pages" }],
    // The pulls endpoint always sends `body`; a row without it is not a pull request read.
    [parsePullPages, "pulls", [[{ number: 92 }]]],
  ];
  for (const [parse, command, raw] of cases) {
    assert.throws(
      () => parse(raw),
      sameAs(anInstanceOf(InvalidGhPayload, { name: "InvalidGhPayload", command, field: "root" })),
    );
  }
});
