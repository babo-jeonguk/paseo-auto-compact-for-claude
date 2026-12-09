import assert from "node:assert/strict";
import { test } from "node:test";
import { filesystemErrorCode, missing } from "./model";

// A file system error as Node makes it: an Error carrying its code.
const failed = (code: unknown) => Object.assign(new Error("failed"), { code });

test("the file system codes the server acts on are told apart from every other error", () => {
  for (const code of ["ENOENT", "ENOTDIR", "EEXIST"] as const) assert.equal(filesystemErrorCode(failed(code)), code);
  for (const error of [failed("EACCES"), failed("EISDIR"), failed(2), new Error("no code"), null, undefined, "ENOENT"])
    assert.equal(filesystemErrorCode(error), null, String(error));
  assert.equal(missing(failed("ENOENT")), true, "a missing path is still the one absence");
  assert.equal(missing(failed("ENOTDIR")), false);
});
