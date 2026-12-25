// Keep platform exception observation out of the shared test runner.
import { installDiscovery } from "../../client/sync/discovery.ts";
import { createSessionSignals, DIRECTORY_REFRESH_MS } from "../../client/common/cadence.ts";
import { agent, agentDirectory } from "./agent-directory.mjs";
import { changes } from "./changes.ts";
import { fakeTimers } from "./timers.ts";

const shutdown = [];
const fixture = agentDirectory({ defer: release => shutdown.push(release) });
const changed = changes();
const timers = fakeTimers();
const cadence = createSessionSignals(timers);
const defect = new TypeError("status subscriber failed");
const platform = [];
const reporter = [];
const received = [];
const global = [];
const pills = new Map();
let failed = false;
process.on("uncaughtException", error => { platform.push(error === defect); });
process.on("unhandledRejection", error => { platform.push(error === defect); });

await fixture.connect();
const discovery = installDiscovery({
  paseo: fixture.paseo,
  register(agent, workspaceId) {
    pills.set(agent.id, workspaceId);
    changed.changed();
    return { remove() { pills.delete(agent.id); } };
  },
  surface: { active: true, onChange: () => () => {} },
  signals: { ...cadence, hostFailed() { cadence.hostFailed(); failed = true; changed.changed(); } },
  timers,
  report(_subject, error) { if (error === defect) reporter.push(true); },
});
shutdown.push(discovery.stop);
const original = agent("existing");
const unrelated = agent("unrelated");
fixture.page(await fixture.list(0), [original, unrelated], { subscriptionId: "live" });
await changed.until(() => pills.has(unrelated.id));

// A failed refresh makes the next update publish both scoped and global changes.
await timers.tick(DIRECTORY_REFRESH_MS);
fixture.failList(await fixture.list(1));
await changed.until(() => failed);
shutdown.push(discovery.subscribe(original.id, () => { throw defect; }));
shutdown.push(discovery.subscribe(original.id, () => { received.push(pills.get(original.id)); }));
shutdown.push(discovery.subscribe(unrelated.id, () => { global.push(pills.get(original.id)); }));
const moved = agent(original.id, { workspaceId: "moved" });
fixture.upsert("live", moved);
fixture.page(await fixture.list(2), [moved, unrelated, agent("retried")]);
await changed.until(() => pills.has("retried"));

for (const release of shutdown.reverse()) await release();
process.on("exit", () => { console.log(JSON.stringify({ platform, reporter, received, global })); });
