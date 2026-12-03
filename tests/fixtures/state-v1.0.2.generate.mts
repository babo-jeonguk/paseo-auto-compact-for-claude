// Writes state-v1.0.2.json with the released v1.0.2 scheduler and store, so the
// migration tests read what that release really wrote. From the repository root:
//   git worktree add --detach /tmp/v1.0.2 v1.0.2 && ln -s "$PWD/node_modules" /tmp/v1.0.2/
//   node --import tsx tests/fixtures/state-v1.0.2.generate.mts /tmp/v1.0.2 tests/fixtures/state-v1.0.2.json
// It runs as one node:test test, so the step it holds belongs to a test's
// cleanup scope, as in the unit tests; run as a plain file, the test runs at
// once and the command-line arguments stay the generator's.
import { writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { gate } from "../support/gate";
import { present } from "../support/present";
import { cleanupScope } from "../support/scope";

test("writes the state v1.0.2 saved", async (t) => {
  const root = process.argv[2], out = process.argv[3];
  const { createScheduler } = await import(`${root}/server/scheduler.ts`);
  const { createStore } = await import(`${root}/server/store.ts`);
  const { DEFAULT_SETTINGS } = await import(`${root}/shared/settings.ts`);
  let time = Date.parse("2026-10-01T00:00:00Z");
  const scope = cleanupScope(t);
  // The released store writes to a scratch file in a folder the test owns.
  const path = join(await scope.folder("state-v1.0.2-"), "state.json");
  writeFileSync(path, JSON.stringify({ version: 1, disabled: [], jobs: [] }));
  const agent = (id: string, n: number) => ({ agentId: id, title: id, workspace: "/work", provider: "claude",
    revision: new Date(time - n * 1000).toISOString(), tokens: 250_000, eligible: true, idle: true,
    sessionId: `native-${id}`, activityKey: `launch-${id}:generation-1:${n}` });
  const agents = new Map<string, ReturnType<typeof agent>>();
  const outcomes = new Map<string, { status: "completed" | "failed" | "unknown"; detail: string }>();
  // The interrupted request's compaction waits here until its state is copied.
  const interruption = gate(scope);
  const run = async (id: string) => {
    if (id === "interrupted") {
      await interruption.pass();
      return { status: "unknown" as const, detail: "Compaction result unknown; no automatic retry" };
    }
    return outcomes.get(id) ?? { status: "completed", detail: "Compaction completed in the same Claude session" };
  };
  const gateway = { list: async () => [...agents.values()], refresh: async (id: string) => agents.get(id) ?? null,
    compact: (id: string) => run(id), automatic: (a: { agentId: string }) => run(a.agentId), readiness: async () => null };
  const s = createScheduler({ store: createStore(path), gateway, settings: async () => ({ ...DEFAULT_SETTINGS }), now: () => time });
  // Makes conversation `id` known to the scheduler, its last turn ended a second ago.
  const observe = async (id: string, n: number) => {
    const observed = agent(id, n);
    agents.set(id, observed);
    await s.observedTurn(observed, time - 1000);
  };
  const revision = (id: string) => present(agents.get(id), `conversation ${id}`).revision;
  await s.ready;
  for (const [id, n] of [["off", 2], ["manual", 3], ["automatic", 4], ["skipped", 5], ["failed", 6], ["interrupted", 7]] as const) {
    await observe(id, n);
  }
  await s.toggle("off", false);
  await s.skip("skipped", revision("skipped"));
  outcomes.set("failed", { status: "failed", detail: "Compact turn failed or was cancelled; no automatic retry" });
  console.log("manual", (await s.compactNow("manual", revision("manual"))).status);
  console.log("failed", (await s.compactNow("failed", revision("failed"))).status);
  // The automatic reservation is due after the idle delay; keep the others in the future.
  agents.delete("interrupted");
  time += DEFAULT_SETTINGS.idleMinutes * 60_000;
  await s.tick(true);
  // A reservation that is still in the future.
  await observe("reserved", 1);
  // Leave one manual request running, as a crash would: the released scheduler
  // saves it as running before it compacts, so once its compaction is reached the
  // state is copied. Released afterwards, the request ends on the scratch file.
  const interrupted = agent("interrupted", 7);
  agents.set("interrupted", interrupted);
  const leftRunning = s.compactNow("interrupted", interrupted.revision);
  // It writes to the scratch folder until it ends, so the folder goes only
  // after it, also when the test ends while its compaction is still held.
  scope.defer(() => leftRunning);
  await interruption.reached;
  writeFileSync(out, readFileSync(path, "utf8"));
  interruption.release();
  console.log("interrupted", (await leftRunning).status);
});
