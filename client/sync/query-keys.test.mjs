import assert from "node:assert/strict";
import { test } from "node:test";
import { listKey, operationKey, sessionKey } from "./query-keys.ts";

const under = (key, prefix) => assert.deepEqual(key.slice(0, prefix.length), [...prefix]);
const outside = (key, prefix) => assert.notDeepEqual(key.slice(0, prefix.length), [...prefix]);

test("reading a conversation's status again also reads the operation it tracks, and no other conversation's", () => {
  const status = sessionKey("h", "a");
  under(operationKey("h", "a", "op"), status);
  under(operationKey("h", "a", null), status);
  outside(operationKey("h", "b", "op"), status);
  outside(sessionKey("h", "b"), status);
  outside(sessionKey("other", "a"), status);
});

test("every key of a host starts with that host's list key", () => {
  under(sessionKey("h", "a"), listKey("h"));
  under(operationKey("h", "a", "op"), listKey("h"));
  outside(sessionKey("other", "a"), listKey("h"));
});

test("a key tells its operations apart, one not known yet included", () => {
  assert.notDeepEqual(operationKey("h", "a", "one"), operationKey("h", "a", "two"));
  assert.notDeepEqual(operationKey("h", "a", null), operationKey("h", "a", "one"));
});

test("reopening keeps late status and operation answers outside the new registration", () => {
  const current = sessionKey("h", "a", "new");
  under(current, sessionKey("h", "a"));
  under(operationKey("h", "a", "op", "new"), current);
  outside(sessionKey("h", "a", "old"), current);
  outside(operationKey("h", "a", "op", "old"), current);
});
