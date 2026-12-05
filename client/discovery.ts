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
type DirectoryObserver = Parameters<DirectorySubscription["subscribe"]>[0];
type DirectoryMessage = Parameters<DirectoryObserver["update"]>[0];
type PaseoAgentUpdate = Extract<DirectoryMessage, { type: "agent_update" }>["payload"];
export type DiscoveredAgent = NonNullable<ReturnType<ReturnType<Paseo["agents"]["ref"]>["current"]>>;
type StatusListener = (lifetimes: readonly AbortSignal[]) => void;
type StatusSubscription = { listener: StatusListener };
export type AgentChanges = (agentId: string, listener: StatusListener) => () => void;

type SdkFailure = { kind: "sdk-failure"; error: unknown; disconnected: boolean };
type Failure = SdkFailure | { kind: "local-failure"; error: unknown };
type Ready = { kind: "ready" };
type Superseded = { kind: "superseded" };
type RefreshOutcome = { kind: "committed" } | Failure | Superseded;

interface DirectoryEvidence {
  agents: Map<string, DiscoveredAgent>;
  complete: boolean;
}

function sdkFailure(error: unknown): SdkFailure {
  return { kind: "sdk-failure", error, disconnected: hostDisconnected(error) };
}

async function readSdk<T>(read: () => Promise<T>): Promise<{ kind: "read"; value: T } | SdkFailure> {
  try {
    return { kind: "read", value: await read() };
  } catch (error) {
    return sdkFailure(error);
  }
}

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
  const listeners = new Map<string, Set<StatusSubscription>>();
  const lifetime = new AbortController();
  const queue = createQueue();
  let providers: Record<string, unknown> | null = null;
  let stream: Stream | null = null;
  let stopping: Promise<void> | null = null;
  let waitingTrigger: DirectoryTrigger | null = null;
  let timer: unknown = null;
  let active = options.surface.active;
  let retryNeeded = false;
  let sdkFailureEpisode = false;

  const owns = (attempt: Stream | null) => !lifetime.signal.aborted && stream === attempt;
  const current = (attempt: Stream | null) =>
    owns(attempt) && !attempt?.lifetime.signal.aborted;

  const enqueue = (work: () => Promise<void>) => {
    queue.run(work).catch(error => options.report("discovery", error));
  };

  function reportFailure(failure: Failure) {
    if (failure.kind === "local-failure" || !failure.disconnected) options.report("discovery", failure.error);
  }

  function recordRefreshFailure(failure: Failure) {
    retryNeeded = true;
    if (failure.kind === "sdk-failure") {
      // A plain commit starts a new episode without consuming the pending
      // recovery signal. Connection loss can also start an outage again.
      if (!sdkFailureEpisode || failure.disconnected) options.signals.hostFailed();
      sdkFailureEpisode = true;
    }
  }

  function settleRefresh(attempt: Stream | null, outcome: RefreshOutcome): void {
    switch (outcome.kind) {
      case "committed":
        if (current(attempt)) {
          retryNeeded = false;
          sdkFailureEpisode = false;
        }
        return;
      case "sdk-failure":
      case "local-failure":
        if (current(attempt)) recordRefreshFailure(outcome);
        reportFailure(outcome);
        return;
      case "superseded":
        return;
    }
    return outcome satisfies never;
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
    const subscription = { listener };
    own.add(subscription);
    listeners.set(agentId, own);
    return () => {
      own.delete(subscription);
      if (own.size === 0 && listeners.get(agentId) === own) listeners.delete(agentId);
    };
  };

  function notify(agentId: string, source?: AbortSignal, visibility: "visible" | "any" = "any") {
    const own = listeners.get(agentId);
    if (!own) return;
    const lifetimes = source ? [lifetime.signal, source] : [lifetime.signal];
    // Schedule both scoped and recovery deliveries before any listener runs.
    // Each throw belongs to the platform, outside Discovery's serial work.
    for (const subscription of own) {
      queueMicrotask(() => {
        if (lifetime.signal.aborted || source?.aborted || !own.has(subscription)) return;
        if (visibility === "visible" && !active) return;
        subscription.listener(lifetimes);
      });
    }
  }

  async function readProviders(attempt: Stream | null): Promise<Ready | SdkFailure | Superseded> {
    let answer: Awaited<ReturnType<Paseo["config"]["get"]>>;
    try {
      answer = await options.paseo.config.get();
    } catch (error) {
      return sdkFailure(error);
    }
    if (!current(attempt)) return { kind: "superseded" };
    providers = answer.config.providers;
    return { kind: "ready" };
  }

  async function readDirectory(
    attempt: Stream | null,
    directory: DirectoryEvidence,
    snapshot: AgentPage | undefined,
    initial: boolean,
  ): Promise<Ready | Failure | Superseded> {
    // The first snapshot uses config from preflight or a newer plain read.
    if (!initial) {
      const config = await readProviders(attempt);
      if (config.kind !== "ready") return config;
    }
    if (!current(attempt)) return { kind: "superseded" };

    const { agents } = directory;
    let page = snapshot;
    let cursor: string | undefined;
    do {
      if (!page) {
        const answer = await readSdk(() => options.paseo.agents.list(directoryRequest(cursor)));
        if (answer.kind === "sdk-failure") return answer;
        if (!current(attempt)) return { kind: "superseded" };
        page = answer.value;
        for (const { agent } of page.entries) agents.set(agent.id, agent);
      }
      const { hasMore, nextCursor } = page.pageInfo;
      if (hasMore && nextCursor === null)
        return { kind: "local-failure", error: new IncompleteDirectoryPage(cursor) };
      cursor = hasMore ? nextCursor ?? undefined : undefined;
      page = undefined;
    } while (cursor !== undefined);
    directory.complete = true;
    return { kind: "ready" };
  }

  function commitDirectory(attempt: Stream | null, agents: ReadonlyMap<string, DiscoveredAgent>): RefreshOutcome {
    if (!current(attempt)) return { kind: "superseded" };
    try {
      // Updates received while pagination was waiting run next in delivery order.
      // Skip those IDs here so the read cannot temporarily undo their changes.
      for (const agentId of registrations.keys()) {
        if (!agents.has(agentId) && !attempt?.updates.has(agentId)) remove(agentId);
      }
      for (const [agentId, agent] of agents) {
        if (!attempt?.updates.has(agentId)) reconcile(agent);
      }
      return { kind: "committed" };
    } catch (error) {
      return { kind: "local-failure", error };
    }
  }

  async function refreshDirectory(attempt: Stream | null, snapshot?: AgentPage, initial = false) {
    const directory: DirectoryEvidence = { agents: new Map(), complete: false };
    for (const { agent } of snapshot?.entries ?? []) directory.agents.set(agent.id, agent);
    const read = await readDirectory(attempt, directory, snapshot, initial);
    const outcome = read.kind === "ready" ? commitDirectory(attempt, directory.agents) : read;
    settleRefresh(attempt, outcome);
    if (!attempt || !snapshot || !current(attempt)) return;

    const source = attempt.lifetime.signal;
    // A partial snapshot can tell us about agents we saw, even when a later
    // failed read prevents us from proving omissions or announcing recovery.
    for (const agentId of [...listeners.keys()]) {
      if ((directory.complete || directory.agents.has(agentId)) && !attempt.updates.has(agentId)) notify(agentId, source);
    }
    if (directory.complete && current(attempt)) options.signals.hostReconnected(source);
  }

  function receiveUpdate(attempt: Stream, update: PaseoAgentUpdate) {
    if (!current(attempt)) return;
    const agentId = update.kind === "upsert" ? update.agent.id : update.agentId;
    attempt.updates.set(agentId, update);
    enqueue(async () => {
      if (!current(attempt)) return;
      const source = attempt.lifetime.signal;
      if (update.kind === "upsert" && retryNeeded) schedule("reconnect");
      let failure: Failure | undefined;
      try {
        if (update.kind === "upsert") {
          reconcile(update.agent);
        } else {
          remove(agentId);
        }
      } catch (error) {
        failure = { kind: "local-failure", error };
      } finally {
        if (attempt.updates.get(agentId) === update) attempt.updates.delete(agentId);
      }
      if (failure) reportFailure(failure);
      if (!current(attempt)) return;
      notify(agentId, source);
      if (update.kind === "upsert" && current(attempt)) options.signals.hostReconnected(source);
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
        reportFailure(sdkFailure(error));
      }
    })();
    return attempt.closing;
  }

  function retireStream(attempt: Stream, failure: Failure) {
    // Reporting accepted errors does not depend on the stream or its queue.
    queueMicrotask(() => reportFailure(failure));
    if (!current(attempt)) return;
    // Record the outage before a newer status read can recover it, even
    // when retirement must wait behind a held directory read.
    recordRefreshFailure(failure);
    attempt.lifetime.abort();
    enqueue(async () => {
      if (!owns(attempt)) return;
      await closeStream(attempt);
      if (!owns(attempt)) return;
      stream = null;
      if (active) await refreshDirectory(null);
    });
  }

  function openStream() {
    const attempt: Stream = { lifetime: new AbortController(), updates: new Map() };
    stream = attempt;
    attempt.opening = (async () => {
      const answer = await readSdk(() => options.paseo.agents.list({
        ...directoryRequest(),
        subscribe: {},
        signal: attempt.lifetime.signal,
      }));
      if (answer.kind === "sdk-failure") {
        const { error } = answer;
        // The SDK's ready teardown supplies only this plain, uncoded error.
        // A different settled rejection still belongs to the request.
        if (attempt.lifetime.signal.aborted && error instanceof Error
          && Object.getPrototypeOf(error) === Error.prototype && !("code" in error)
          && error.message === "Subscription released") return;
        retireStream(attempt, answer);
        return;
      }
      const { subscription } = answer.value;
      attempt.subscription = subscription;
      if (!current(attempt)) return;
      try {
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
            if (current(attempt)) retireStream(attempt, sdkFailure(error));
          },
        });
      } catch (error) {
        retireStream(attempt, { kind: "local-failure", error });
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
    const config = await readProviders(null);
    if (config.kind !== "ready") settleRefresh(null, config);
    else if (active && current(null)) openStream();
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
    for (const agentId of [...listeners.keys()]) notify(agentId, source, "visible");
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
