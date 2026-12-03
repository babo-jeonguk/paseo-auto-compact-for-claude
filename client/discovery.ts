import type { PaseoAgentUpdate } from "@getpaseo/client";
import type { PluginClientContext } from "@getpaseo/plugin/client";
import { hostDisconnected } from "../shared/host";
import { claudeProvider } from "../shared/providers";
import { createQueue } from "../shared/queue";
import { directoryRefreshDelay, type DirectoryTrigger, type SessionSignals } from "./cadence";
import type { ClockTimers } from "./clock";
import type { ClientReport } from "./report";

type Paseo = PluginClientContext["paseo"];
type AgentPage = Awaited<ReturnType<Paseo["agents"]["list"]>>;
type DirectorySubscription = NonNullable<AgentPage["subscription"]>;
export type DiscoveredAgent = NonNullable<ReturnType<ReturnType<Paseo["agents"]["ref"]>["current"]>>;
export type AgentChanges = (agentId: string, listener: (signal: AbortSignal) => void) => () => void;

const directoryRequest = (cursor?: string) => ({
  filter: { includeBackground: true },
  page: { limit: 200, ...(cursor === undefined ? {} : { cursor }) },
});

interface Stream {
  lifetime: AbortController;
  updates: Map<string, PaseoAgentUpdate>;
  opening?: Promise<void>;
  closing?: Promise<void>;
  subscription?: DirectorySubscription;
  detach?: () => void;
}

export interface DiscoveryOptions {
  paseo: { config: Pick<Paseo["config"], "get">; agents: Pick<Paseo["agents"], "list"> };
  // Adds the controls of an eligible conversation, in the workspace it belongs to.
  register(agent: DiscoveredAgent, workspaceId: string): { remove(): void };
  surface: { active: boolean; onChange(listener: (active: boolean) => void): () => void };
  signals: Pick<SessionSignals, "hostFailed" | "hostReconnected" | "onSessionRecovered">;
  timers: Pick<ClockTimers, "setTimeout" | "clearTimeout">;
  report: ClientReport;
}

export function installDiscovery(options: DiscoveryOptions): { stop(): Promise<void>; subscribe: AgentChanges } {
  const registrations = new Map<string, { workspaceId: string; registration: { remove(): void } }>();
  const listeners = new Map<string, Set<(signal: AbortSignal) => void>>();
  const queue = createQueue();
  let providers: Record<string, unknown> | null = null;
  let stream: Stream | null = null;
  let stopping: Promise<void> | null = null;
  let stopped = false;
  let waitingTrigger: DirectoryTrigger | null = null;
  let timer: unknown = null;
  let active = options.surface.active;
  let refreshFailed = false;

  const current = (attempt: Stream | null) =>
    !stopped && stream === attempt && !attempt?.lifetime.signal.aborted;

  const enqueue = (work: () => Promise<void>) => {
    queue.run(work).catch(error => options.report("discovery", error));
  };

  function reportHostError(error: unknown) {
    if (!hostDisconnected(error)) options.report("discovery", error);
  }

  function failed(error: unknown) {
    if (!refreshFailed) {
      refreshFailed = true;
      options.signals.hostFailed();
    }
    reportHostError(error);
  }

  function clearTimer() {
    if (timer === null) return;
    options.timers.clearTimeout(timer);
    timer = null;
  }

  function remove(agentId: string) {
    const entry = registrations.get(agentId);
    if (!entry) return;
    entry.registration.remove();
    registrations.delete(agentId);
  }

  function reconcile(agent: DiscoveredAgent) {
    if (!providers) return;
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
    if (!eligible || (old && old.workspaceId !== workspaceId)) remove(agent.id);
    if (!eligible || registrations.has(agent.id)) return;
    const registration = options.register(agent, workspaceId);
    registrations.set(agent.id, { workspaceId, registration });
  }

  const subscribe: AgentChanges = (agentId, listener) => {
    if (stopped) return () => {};
    const own = listeners.get(agentId) ?? new Set();
    own.add(listener);
    listeners.set(agentId, own);
    return () => {
      own.delete(listener);
      if (own.size === 0 && listeners.get(agentId) === own) listeners.delete(agentId);
    };
  };

  function notify(agentId: string, attempt: Stream) {
    const own = listeners.get(agentId);
    if (!own) return;
    for (const listener of [...own]) listener(attempt.lifetime.signal);
  }

  async function readProviders(attempt: Stream | null) {
    let answer: Awaited<ReturnType<DiscoveryOptions["paseo"]["config"]["get"]>>;
    try {
      answer = await options.paseo.config.get();
    } catch (error) {
      if (current(attempt)) failed(error);
      return null;
    }
    return current(attempt) ? answer.config.providers : null;
  }

  async function refreshDirectory(attempt: Stream | null, snapshot?: AgentPage, initialProviders?: Record<string, unknown>) {
    const configured = initialProviders ?? await readProviders(attempt);
    if (!configured || !current(attempt)) return;
    providers = configured;
    const agents = new Map<string, DiscoveredAgent>();
    let page = snapshot;
    let cursor: string | undefined;
    do {
      if (!page) {
        try {
          page = await options.paseo.agents.list(directoryRequest(cursor));
        } catch (error) {
          if (current(attempt)) failed(error);
          return;
        }
        if (!current(attempt)) return;
      }
      for (const { agent } of page.entries) agents.set(agent.id, agent);
      const { hasMore, nextCursor } = page.pageInfo;
      if (hasMore && nextCursor === null) {
        failed(new Error("Paseo returned an incomplete conversation directory page without a continuation cursor"));
        return;
      }
      cursor = hasMore ? nextCursor ?? undefined : undefined;
      page = undefined;
    } while (cursor !== undefined);

    // Updates received while pagination was waiting run next in delivery order.
    // Skip those IDs here so the read cannot temporarily undo their changes.
    for (const agentId of registrations.keys()) {
      if (!agents.has(agentId) && !attempt?.updates.has(agentId)) remove(agentId);
    }
    for (const [agentId, agent] of agents) {
      if (!attempt?.updates.has(agentId)) reconcile(agent);
    }
    const recovered = refreshFailed;
    refreshFailed = false;
    if (attempt && snapshot) {
      if (recovered) options.signals.hostReconnected();
      for (const agentId of [...listeners.keys()]) {
        if (!attempt.updates.has(agentId)) notify(agentId, attempt);
      }
    }
  }

  function receiveUpdate(attempt: Stream, update: PaseoAgentUpdate) {
    if (!current(attempt)) return;
    const agentId = update.kind === "upsert" ? update.agent.id : update.agentId;
    attempt.updates.set(agentId, update);
    enqueue(async () => {
      if (!current(attempt)) return;
      try {
        if (update.kind === "upsert") {
          reconcile(update.agent);
          if (refreshFailed) {
            schedule("reconnect");
            options.signals.hostReconnected();
          }
        } else {
          remove(agentId);
        }
        notify(agentId, attempt);
      } finally {
        if (attempt.updates.get(agentId) === update) attempt.updates.delete(agentId);
      }
    });
  }

  function closeStream(attempt: Stream): Promise<void> {
    if (attempt.closing) return attempt.closing;
    attempt.detach?.();
    attempt.lifetime.abort();
    attempt.updates.clear();
    attempt.closing = (async () => {
      await attempt.opening;
      try {
        await attempt.subscription?.release();
      } catch (error) {
        reportHostError(error);
      }
    })();
    return attempt.closing;
  }

  function receiveError(attempt: Stream, error: unknown) {
    enqueue(async () => {
      if (!current(attempt)) return;
      await closeStream(attempt);
      if (stopped) return;
      stream = null;
      failed(error);
      if (active) await refreshDirectory(null);
    });
  }

  function openStream(configured: Record<string, unknown>) {
    const attempt: Stream = { lifetime: new AbortController(), updates: new Map() };
    stream = attempt;
    attempt.opening = (async () => {
      try {
        const { subscription } = await options.paseo.agents.list({
          ...directoryRequest(),
          subscribe: {},
          signal: attempt.lifetime.signal,
        });
        attempt.subscription = subscription;
        if (!current(attempt)) return;
        let initialProviders: Record<string, unknown> | undefined = configured;
        attempt.detach = subscription.subscribe({
          snapshot(snapshot) {
            const initial = initialProviders;
            initialProviders = undefined;
            enqueue(async () => {
              if (current(attempt)) await refreshDirectory(attempt, snapshot, initial);
            });
          },
          update(message) {
            if (message.type === "agent_update") receiveUpdate(attempt, message.payload);
          },
          error(error) {
            receiveError(attempt, error);
          },
        });
      } catch (error) {
        if (current(attempt)) receiveError(attempt, error);
      }
    })();
  }

  // Triggers during a running refresh share one queued refresh. Opening a stream
  // hands page one to its observer, so the queue can run while SDK ready waits.
  function start(trigger: DirectoryTrigger) {
    if (waitingTrigger !== null) {
      waitingTrigger = trigger;
      return;
    }
    waitingTrigger = trigger;
    enqueue(async () => {
      const queued = waitingTrigger;
      waitingTrigger = null;
      if (stopped || queued === null || directoryRefreshDelay({ trigger: queued, active }) === false) return;
      schedule("interval");
      if (stream) {
        await refreshDirectory(stream);
        return;
      }
      // The SDK gates this list filter on the connected host's capabilities.
      const configured = await readProviders(null);
      if (configured && current(null)) openStream(configured);
    });
  }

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

  schedule("mount");
  const stopRecovered = options.signals.onSessionRecovered(() => schedule("reconnect"));
  const stopSurface = options.surface.onChange(next => {
    const was = active;
    active = next;
    if (next && !was) schedule("visible");
    else if (!next) clearTimer();
  });

  return {
    subscribe,
    stop() {
      if (stopping) return stopping;
      stopped = true;
      waitingTrigger = null;
      clearTimer();
      listeners.clear();
      stopRecovered();
      stopSurface();
      stopping = stream ? closeStream(stream) : Promise.resolve();
      stream = null;
      for (const agentId of registrations.keys()) {
        try {
          remove(agentId);
        } catch (error) {
          options.report("discovery", error);
        }
      }
      registrations.clear();
      return stopping;
    },
  };
}
