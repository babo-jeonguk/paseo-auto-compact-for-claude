import type { PluginClientContext } from "@getpaseo/plugin/client";
import { claudeProvider } from "../shared/providers";
import { createQueue } from "../shared/queue";
import { directoryRefreshDelay, type DirectoryTrigger, type SessionSignals } from "./cadence";
import type { ClockTimers } from "./clock";
import type { ClientReport } from "./report";

type Paseo = PluginClientContext["paseo"];
export type DiscoveredAgent = NonNullable<ReturnType<ReturnType<Paseo["agents"]["ref"]>["current"]>>;

export interface DiscoveryOptions {
  paseo: { config: Pick<Paseo["config"], "get">; agents: Pick<Paseo["agents"], "list" | "subscribe"> };
  // Adds the controls of an eligible conversation, in the workspace it belongs to.
  register(agent: DiscoveredAgent, workspaceId: string): { remove(): void };
  // `active` is whether the app is visible when discovery is installed.
  surface: { active: boolean; onChange(listener: (active: boolean) => void): () => void };
  signals: Pick<SessionSignals, "hostFailed" | "hostReconnected" | "onSessionRecovered">;
  timers: Pick<ClockTimers, "setTimeout" | "clearTimeout">;
  report: ClientReport;
}

// Finds the conversations that get controls and keeps them current; returns its
// stop. It refreshes on mount, reconnect (a failed refresh or a recovered status
// poll), visibility and directory events, with a five-minute safety refresh.
function installLegacyDiscovery(options: DiscoveryOptions): () => void {
  const registrations = new Map<string, { workspaceId: string; registration: { remove(): void } }>();
  const observed = new Map<string, { agent: DiscoveredAgent; version: number }>();
  const queue = createQueue();
  let providers: Record<string, unknown> | null = null;
  let version = 0;
  let stopped = false;
  let waiting = false; // a refresh is queued and has not started
  let waitingTrigger: DirectoryTrigger = "mount"; // the latest trigger the waiting refresh serves
  let timer: unknown = null; // the one cadence timer, when a trigger's delay is not zero
  let active = options.surface.active;
  // The host failure the last refresh ended with: the next host event means the
  // host is reachable again.
  let hostFailure: { error: unknown } | null = null;

  // The host not answering is state, not a defect: it is not reported, and the
  // next host event retries discovery without destroying an already open
  // control. A stopped discovery changes nothing, as every other path after an
  // await checks `stopped`.
  const hostFailed = (error: unknown) => {
    if (stopped) return;
    hostFailure = { error };
    options.signals.hostFailed();
  };

  const clearTimer = () => {
    if (timer === null) return;
    options.timers.clearTimeout(timer);
    timer = null;
  };

  function reconcile(agent: DiscoveredAgent) {
    if (stopped || !providers) return;
    const workspaceId = agent.workspaceId ?? "";
    const eligible =
      claudeProvider(providers, agent.provider) &&
      workspaceId !== "" &&
      !agent.archivedAt &&
      !agent.internal &&
      agent.background !== true &&
      !agent.providerUnavailable &&
      !agent.labels["paseo.parent-agent-id"] &&
      agent.status !== "closed";
    const old = registrations.get(agent.id);
    if (!eligible || (old && old.workspaceId !== workspaceId)) {
      old?.registration.remove();
      registrations.delete(agent.id);
    }
    if (!eligible || registrations.has(agent.id)) return;

    const registration = options.register(agent, workspaceId);
    registrations.set(agent.id, { workspaceId, registration });
  }

  async function refreshDirectory() {
    if (stopped) return;
    const started = version;
    let answer: Awaited<ReturnType<DiscoveryOptions["paseo"]["config"]["get"]>>;
    try {
      answer = await options.paseo.config.get();
    } catch (error) {
      hostFailed(error);
      return;
    }
    if (stopped) return;
    providers = answer.config.providers;
    const seen = new Set<string>();
    let cursor: string | undefined;
    do {
      const request = {
        filter: { includeBackground: true },
        page: { limit: 200, ...(cursor ? { cursor } : {}) },
      };
      let page: Awaited<ReturnType<DiscoveryOptions["paseo"]["agents"]["list"]>>;
      try {
        page = await options.paseo.agents.list(request);
      } catch (error) {
        hostFailed(error);
        return;
      }
      if (stopped) return;
      for (const { agent } of page.entries) {
        seen.add(agent.id);
        if ((observed.get(agent.id)?.version ?? -1) <= started)
          observed.set(agent.id, { agent, version: started });
      }
      cursor = page.pageInfo.hasMore
        ? page.pageInfo.nextCursor ?? undefined
        : undefined;
    } while (cursor);
    // Our own work, after the host answered: a defect here rejects the run.
    for (const [id, entry] of observed) {
      if (!seen.has(id) && entry.version <= started) {
        registrations.get(id)?.registration.remove();
        registrations.delete(id);
        observed.delete(id);
      } else reconcile(entry.agent);
    }
    hostFailure = null;
  }

  // At most one refresh waits in the queue: a trigger while one runs queues
  // exactly one more, and further triggers share it under the latest trigger.
  function start(trigger: DirectoryTrigger) {
    if (stopped) return;
    if (waiting) {
      waitingTrigger = trigger;
      return;
    }
    waiting = true;
    waitingTrigger = trigger;
    queue.run(async () => {
      const queued = waitingTrigger;
      waiting = false;
      if (stopped) return;
      // The surface may have hidden while this run waited: the trigger that
      // queued it decides whether it still reads.
      if (directoryRefreshDelay({ trigger: queued, active }) === false) return;
      // The safety refresh is armed through the cadence before the read, so a
      // defect in the read cannot leave discovery without one.
      schedule("interval");
      await refreshDirectory();
    }).catch(error => options.report("discovery", error));
  }

  // The one consumer of the cadence's delay: no delay does nothing, no wait
  // starts a run, and a wait arms the one timer to start one later.
  function schedule(trigger: DirectoryTrigger) {
    if (stopped) return;
    const delay = directoryRefreshDelay({ trigger, active });
    if (delay === false) return;
    if (delay === 0) {
      start(trigger);
      return;
    }
    clearTimer();
    timer = options.timers.setTimeout(() => {
      timer = null;
      start(trigger);
    }, delay);
  }

  const unsubscribe = options.paseo.agents.subscribe((update) => {
    if (update.kind !== "upsert") {
      schedule("agents-changed");
      return;
    }
    const { agent } = update;
    observed.set(agent.id, { agent, version: ++version });
    reconcile(agent);
    // Upserts arrive repeatedly during a turn; the cadence announces a
    // reconnect once per outage, so no later upsert in the same outage tells a
    // control again.
    if (hostFailure) {
      schedule("reconnect");
      options.signals.hostReconnected();
    }
  });
  schedule("mount");
  // The cadence tells the status controls about a recovery itself, right
  // after this listener; discovery only refreshes the conversation list.
  const stopRecovered = options.signals.onSessionRecovered(() => schedule("reconnect"));
  const stopSurface = options.surface.onChange(next => {
    const was = active;
    active = next;
    if (next && !was) schedule("visible");
    else if (!next) clearTimer();
  });
  return () => {
    stopped = true;
    clearTimer();
    stopRecovered();
    stopSurface();
    unsubscribe();
    for (const { registration } of registrations.values()) registration.remove();
    registrations.clear();
    observed.clear();
  };
}

export type AgentChanges = (agentId: string, listener: (signal: AbortSignal) => void) => () => void;

export function installDiscovery(options: DiscoveryOptions): { stop(): Promise<void>; subscribe: AgentChanges } {
  const stop = installLegacyDiscovery(options);
  return {
    async stop() { stop(); },
    subscribe() { throw new Error("not implemented"); },
  };
}
