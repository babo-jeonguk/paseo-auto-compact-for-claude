// A test file the cleanup-scope tests run under `node --test` with a short
// --test-timeout. Its one test acquires what unit tests do (an observer's
// folder, a store's folder and the scheduler writing to it, a child process
// with a grandchild), prints the PIDs of that process tree, and then waits
// until the runner's bound stops it. Only the scope's release can then let the
// run exit and leave its temp directory empty.
import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { createObserver } from "../../server/observer";
import { createModFaultIntake } from "../../server/mod-faults";
import { createScheduler } from "../../server/scheduler";
import { createStore } from "../../server/store";
import { DEFAULT_SETTINGS } from "../../shared/settings";
import { cleanupScope } from "./scope";
import { testReporter } from "./report";
import { fakeTimers } from "./timers";
import { present } from "./present";

// Longer than the runner's bound, so the bound, not the child's own limit,
// is what stops the test; shorter than the run the cleanup-scope test gives
// this file, so even a scope that releases nothing ends this tree by its limit.
const CHILD_MS = 20_000;

test("holds what a unit test acquires until the runner's bound stops it", async (t) => {
  const scope = cleanupScope(t);
  const home = await scope.folder("compact-bound-observer-");
  // Nothing here compares times, so the clocks never move.
  const now = () => 1_000_000;
  const reporter = testReporter(scope);
  const observer = createObserver({ home, now, intake: createModFaultIntake({ reporter }) });
  const opened = await observer.prepareSession({
    agentId: "a", workspaceId: "w", provider: "claude", purpose: "interactive", reason: "create",
    cwd: home, title: "Conversation", labels: {}, metadata: {}, background: false, tools: [], mcpServers: {}, env: {},
  }, true, observer.beginOpen("a"));
  // The launch was set up before anything is cleaned up.
  assert.equal(opened.kind, "opened");
  const store = createStore(join(await scope.folder("compact-bound-store-"), "state.json"));
  const scheduler = createScheduler({
    store, now, timers: fakeTimers(), settings: async () => ({ ...DEFAULT_SETTINGS, enabled: false }),
    gateway: { list: async () => {}, refresh: async () => null, compact: async () => ({ status: "completed", detail: "" }) },
    reporter,
  });
  scope.defer(() => scheduler.stop());
  await scheduler.ready;
  const child = await scope.spawn(process.execPath, [fileURLToPath(new URL("./child.mjs", import.meta.url)), "tree"],
    { timeout: CHILD_MS });
  const pids: string[] = [];
  for await (const line of createInterface({ input: present(child.stdout, "the child's output") })) {
    const [name, value] = line.split(" ");
    if (name === "child" || name === "grandchild") pids.push(value);
    if (pids.length === 2) break;
  }
  console.log(`holding ${pids.join(" ")}`);
  await new Promise(() => {});
});
