// A test file the cleanup-scope tests run under `node --test`. Each of its
// tests starts a child whose tree end fails, injected without ending it: one
// meets the failure at run()'s time limit, the other when the test ends. The
// children stay on the outer test's tether (COMPACT_TETHER_PORT,
// tests/support/tether.ts), so only the scope letting go of them lets this run
// exit, and the outer test still ends them afterwards. Each test prints
// `kept {"temp":…,"pid":…}` for its child.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { ChildCleanupFailed, cleanupScope, tree } from "./scope";

const program = fileURLToPath(new URL("./child.mjs", import.meta.url));
const port = process.env.COMPACT_TETHER_PORT ?? assert.fail("COMPACT_TETHER_PORT names the outer test's tether");
// The time limit the first test lets pass: short, since nothing is waited for
// but the child's start.
const LIMIT_MS = 2_000;
// The second child's limit: longer than this run, so the test's end, not the
// limit, starts its cleanup.
const CHILD_MS = 30_000;

// A tree end that fails, with a code the outer test finds in this run's report.
const refused = (code: string) => () => { throw Object.assign(new Error(`tree end refused (${code})`), { code }); };

test("a run whose tree cannot be ended at its limit", async (t) => {
  t.mock.method(tree, "end", refused("E_REFUSED_AT_LIMIT"));
  const failed: unknown = await cleanupScope(t).run(process.execPath, [program, "held", port], { timeout: LIMIT_MS })
    .then(() => assert.fail("the run must fail at its limit"), (error: unknown) => error);
  const cause = failed instanceof Error ? failed.cause : undefined;
  assert.ok(cause instanceof ChildCleanupFailed, `the run failed with the cleanup failure as its cause: ${String(failed)}`);
  console.log(`kept ${JSON.stringify({ temp: cause.temp, pid: cause.pid })}`);
});

test("a test whose child's tree cannot be ended when it ends", async (t) => {
  // The release, not the child's time limit, must start the cleanup: a tree
  // end the limit started fails this check instead, so the run does not
  // report the refusal's code.
  t.mock.method(tree, "end", () => {
    assert.equal(child.timedOut, false, "the release, not the time limit, ends the tree");
    return refused("E_REFUSED_AT_END")();
  });
  const child = await cleanupScope(t).spawn(process.execPath, [program, "held", port], { timeout: CHILD_MS });
  const { stdout } = child;
  if (stdout === null) assert.fail("the child's output is a pipe, by default");
  let held = false;
  for await (const line of createInterface({ input: stdout })) if ((held = line.startsWith("held "))) break;
  // A child that ended first would leave the release nothing to fail to end.
  if (!held) assert.fail("the child ended before it was held");
  console.log(`kept ${JSON.stringify({ temp: child.temp, pid: child.pid })}`);
});
