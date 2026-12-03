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
type StatusListener = (lifetimes: readonly AbortSignal[]) => void;
export type AgentChanges = (agentId: string, listener: StatusListener) => () => void;

const directoryRequest = (cursor?: string) => ({
  filter: { includeBackground: true },
  page: { limit: 200, ...(cursor === undefined ? {} : { cursor }) },
});

class IncompleteDirectoryPage extends Error {
  override readonly name = "IncompleteDirectoryPage";
  readonly code = "INCOMPLETE_DIRECTORY_PAGE";

  constructor(readonly cursor: string | undefined) {
    super("Paseo returned an incomplete conversation directory page without a continuation cursor");
  }
}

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
  signals: Pick<SessionSignals, "hostFailed" | "hostReconnected" | "onHostReconnected" | "onSessionRecovered">;
  timers: Pick<ClockTimers, "setTimeout" | "clearTimeout">;
  report: ClientReport;
}

export function installDiscovery(options: DiscoveryOptions): { stop(): Promise<void>; subscribe: AgentChanges } {
  const registrations = new Map<string, { workspaceId: string; registration: { remove(): void } }>();
  const listeners = new Map<string, Set<StatusListener>>();
  const lifetime = new AbortController();
  const queue = createQueue();
  let providers: Record<string, unknown> | null = null;
  let stream: Stream | null = null;
  let stopping: Promise<void> | null = null;
  let waitingTrigger: DirectoryTrigger | null = null;
  let timer: unknown = null;
  let active = options.surface.active;
  let refreshFailure: "host" | "page" | null = null;

  const owns = (attempt: Stream | null) => !lifetime.signal.aborted && stream === attempt;
  const current = (attempt: Stream | null) =>
    owns(attempt) && !attempt?.lifetime.signal.aborted;

  const enqueue = (work: () => Promise<void>) => {
    queue.run(work).catch(error => options.report("discovery", error));
  };

  function reportHostError(error: unknown) {
    if (!hostDisconnected(error)) options.report("discovery", error);
  }

  function failed(error: unknown) {
    const disconnected = hostDisconnected(error);
    if (refreshFailure !== "host" || disconnected) {
      options.signals.hostFailed();
    }
    refreshFailure = "host";
    if (!disconnected) options.report("discovery", error);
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
    if (lifetime.signal.aborted) return () => {};
    const own = listeners.get(agentId) ?? new Set();
    own.add(listener);
    listeners.set(agentId, own);
    return () => {
      own.delete(listener);
      if (own.size === 0 && listeners.get(agentId) === own) listeners.delete(agentId);
    };
  };

  function notify(agentId: string, source?: AbortSignal) {
    const own = listeners.get(agentId);
    if (!own) return;
    const lifetimes = source ? [lifetime.signal, source] : [lifetime.signal];
    for (const listener of [...own]) listener(lifetimes);
  }

  async function readProviders(attempt: Stream | null) {
    let answer: Awaited<ReturnType<DiscoveryOptions["paseo"]["config"]["get"]>>;
    try {
      answer = await options.paseo.config.get();
    } catch (error) {
      if (current(attempt)) failed(error);
      return false;
    }
    if (!current(attempt)) return false;
    providers = answer.config.providers;
    return true;
  }

  async function refreshDirectory(attempt: Stream | null, snapshot?: AgentPage, initial = false) {
    const agents = new Map<string, DiscoveredAgent>();
    for (const { agent } of snapshot?.entries ?? []) agents.set(agent.id, agent);
    let page = snapshot;
    let cursor: string | undefined;
    let complete = false;
    try {
      // The first snapshot uses the current config from preflight or a newer plain read.
      if (!initial && !await readProviders(attempt)) return;
      if (!current(attempt)) return;
      do {
        if (!page) {
          try {
            page = await options.paseo.agents.list(directoryRequest(cursor));
          } catch (error) {
            if (current(attempt)) failed(error);
            return;
          }
          if (!current(attempt)) return;
          for (const { agent } of page.entries) agents.set(agent.id, agent);
        }
        const { hasMore, nextCursor } = page.pageInfo;
        if (hasMore && nextCursor === null) {
          refreshFailure ??= "page";
          options.report("discovery", new IncompleteDirectoryPage(cursor));
          return;
        }
        cursor = hasMore ? nextCursor ?? undefined : undefined;
        page = undefined;
      } while (cursor !== undefined);
      complete = true;

      // Updates received while pagination was waiting run next in delivery order.
      // Skip those IDs here so the read cannot temporarily undo their changes.
      for (const agentId of registrations.keys()) {
        if (!agents.has(agentId) && !attempt?.updates.has(agentId)) remove(agentId);
      }
      for (const [agentId, agent] of agents) {
        if (!attempt?.updates.has(agentId)) reconcile(agent);
      }
      refreshFailure = null;
    } finally {
      if (attempt && snapshot && current(attempt)) {
        const source = attempt.lifetime.signal;
        // A partial snapshot can tell us about agents we saw, even when a later
        // failed read prevents us from proving omissions or announcing recovery.
        if (complete) options.signals.hostReconnected(source);
        for (const agentId of [...listeners.keys()]) {
          if ((complete || agents.has(agentId)) && !attempt.updates.has(agentId)) notify(agentId, source);
        }
      }
    }
  }

  function receiveUpdate(attempt: Stream, update: PaseoAgentUpdate) {
    if (!current(attempt)) return;
    const agentId = update.kind === "upsert" ? update.agent.id : update.agentId;
    attempt.updates.set(agentId, update);
    enqueue(async () => {
      if (!current(attempt)) return;
      const source = attempt.lifetime.signal;
      try {
        if (update.kind === "upsert") {
          if (refreshFailure) schedule("reconnect");
          options.signals.hostReconnected(source);
          reconcile(update.agent);
        } else {
          remove(agentId);
        }
      } finally {
        if (attempt.updates.get(agentId) === update) attempt.updates.delete(agentId);
        notify(agentId, source);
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
    if (!current(attempt)) return;
    // Fence in-flight pages and deferred query invalidations while the queue
    // is still waiting. Retirement keeps ownership until release completes.
    attempt.lifetime.abort();
    enqueue(async () => {
      if (!owns(attempt)) return;
      await closeStream(attempt);
      if (!owns(attempt)) return;
      stream = null;
      failed(error);
      if (active) await refreshDirectory(null);
    });
  }

  function openStream() {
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
        let initial = true;
        attempt.detach = subscription.subscribe({
          snapshot(snapshot) {
            const first = initial;
            initial = false;
            enqueue(async () => {
              if (current(attempt)) await refreshDirectory(attempt, snapshot, first);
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
    const alreadyQueued = waitingTrigger !== null;
    waitingTrigger = trigger;
    if (!alreadyQueued) enqueue(runRefresh);
  }

  async function runRefresh() {
    if (lifetime.signal.aborted || waitingTrigger === null) return;
    if (stream?.lifetime.signal.aborted) {
      // The terminal handoff queued retirement behind this refresh.
      enqueue(runRefresh);
      return;
    }
    const trigger = waitingTrigger;
    waitingTrigger = null;
    if (directoryRefreshDelay({ trigger, active }) === false) return;
    schedule("interval");
    if (stream) {
      await refreshDirectory(stream);
      return;
    }
    // The SDK gates this list filter on the connected host's capabilities.
    if (await readProviders(null) && active && current(null)) openStream();
  }

  function schedule(trigger: DirectoryTrigger) {
    if (lifetime.signal.aborted) return;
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
  const stopReconnected = options.signals.onHostReconnected(source => {
    if (!active || lifetime.signal.aborted || source?.aborted) return;
    for (const agentId of [...listeners.keys()]) notify(agentId, source);
  });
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
      lifetime.abort();
      waitingTrigger = null;
      clearTimer();
      listeners.clear();
      stopRecovered();
      stopReconnected();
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
