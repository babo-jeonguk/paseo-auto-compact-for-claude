import type { PluginClientContext } from "@getpaseo/plugin/client";
import { accessDenied, hostDisconnected } from "../../shared/host";
import { claudeProvider } from "../../shared/providers";
import { conversationMode, type ConversationMode } from "../../shared/eligibility";
import { createQueue } from "../../shared/queue";
import { directoryRefreshDelay, type DirectoryTrigger, type SessionSignals } from "../common/cadence";
import type { ClockTimers } from "../common/clock";
import { directoryRead, type DirectoryRead, type DirectorySelection, type DiscoveredAgent } from "./directory-read";
import type { ClientReport } from "../common/report";

type Paseo = PluginClientContext["paseo"];
type AgentPage = Awaited<ReturnType<Paseo["agents"]["list"]>>;
type DirectorySubscription = NonNullable<AgentPage["subscription"]>;
type DirectoryObserver = Parameters<DirectorySubscription["subscribe"]>[0];
type DirectoryMessage = Parameters<DirectoryObserver["update"]>[0];
type PaseoAgentUpdate = Extract<DirectoryMessage, { type: "agent_update" }>["payload"];
type StatusListener = (lifetimes: readonly AbortSignal[]) => void;
type StatusSubscription = { listener: StatusListener };
export type AgentChanges = (agentId: string, listener: StatusListener) => () => void;

type SdkFailure = { kind: "sdk-failure"; error: unknown; disconnected: boolean };
// Paseo answered, and refused this account: neither an outage nor a defect.
type Denied = { kind: "denied"; error: unknown };
type HostFailure = SdkFailure | Denied;
type Failure = HostFailure | { kind: "local-failure"; error: unknown };
type Ready = { kind: "ready" };
type Superseded = { kind: "superseded" };
type RefreshOutcome = { kind: "committed" } | Failure | Superseded;

function hostFailure(error: unknown): HostFailure {
  return accessDenied(error) ? { kind: "denied", error } : { kind: "sdk-failure", error, disconnected: hostDisconnected(error) };
}

async function readSdk<T>(read: () => Promise<T>): Promise<{ kind: "read"; value: T } | HostFailure> {
  try {
    return { kind: "read", value: await read() };
  } catch (error) {
    return hostFailure(error);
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
  // Adds the controls of a conversation in the workspace it belongs to, or only
  // its history where it is closed.
  register(agent: DiscoveredAgent, workspaceId: string, mode: ConversationMode): { remove(): void };
  surface: { active: boolean; onChange(listener: (active: boolean) => void): () => void };
  signals: Pick<SessionSignals, "hostFailed" | "hostReconnected" | "onHostReconnected" | "onSessionRecovered">;
  timers: Pick<ClockTimers, "setTimeout" | "clearTimeout">;
  report: ClientReport;
}

export function installDiscovery(options: DiscoveryOptions): { stop(): Promise<void>; subscribe: AgentChanges } {
  const registrations = new Map<string, { workspaceId: string; mode: ConversationMode; registration: { remove(): void } }>();
  const listeners = new Map<string, Set<StatusSubscription>>();
  const lifetime = new AbortController();
  const queue = createQueue();
  let runsClaude: ((provider: string) => boolean) | null = null;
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
    if (failure.kind !== "sdk-failure" || !failure.disconnected) options.report("discovery", failure.error);
  }

  function recordRefreshFailure(failure: Failure) {
    if (failure.kind === "denied") {
      // No control may stay for what the account cannot read. The next refresh
      // asks again, so access given later brings the controls back.
      retryNeeded = false;
      sdkFailureEpisode = false;
      runsClaude = null;
      removeAll();
      return;
    }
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
      case "denied":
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

  function removeAll() {
    // A pill that could not be removed stays registered, for the next refresh
    // or the stop to remove.
    for (const agentId of registrations.keys()) {
      try {
        remove(agentId);
      } catch (error) {
        options.report("discovery", error);
      }
    }
  }

  function reconcile(agent: DiscoveredAgent) {
    if (!runsClaude) return;
    const workspaceId = agent.workspaceId ?? "";
    // The shared rule, and a workspace for the controls to register under.
    const mode = workspaceId === "" ? null : conversationMode(agent, runsClaude(agent.provider));
    const old = registrations.get(agent.id);
    if (!mode || (old && (old.workspaceId !== workspaceId || old.mode !== mode))) remove(agent.id);
    if (!mode || registrations.has(agent.id)) return;
    const registration = options.register(agent, workspaceId, mode);
    registrations.set(agent.id, { workspaceId, mode, registration });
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

  async function readProviders(attempt: Stream | null): Promise<Ready | HostFailure | Superseded> {
    const answer = await readSdk(() => options.paseo.config.get());
    if (answer.kind === "sdk-failure") return answer;
    if (!current(attempt)) return { kind: "superseded" };
    runsClaude = answer.kind === "denied"
      ? provider => provider === "claude"
      : provider => claudeProvider(answer.value.config.providers, provider);
    return { kind: "ready" };
  }

  async function readDirectory(
    attempt: Stream | null,
    directory: DirectoryRead,
    snapshot: AgentPage | undefined,
    initial: boolean,
  ): Promise<Ready | Failure | Superseded> {
    // The first snapshot uses config from preflight or a newer plain read.
    if (!initial) {
      const config = await readProviders(attempt);
      if (config.kind !== "ready") return config;
    }
    if (!current(attempt)) return { kind: "superseded" };

    let page = snapshot;
    let cursor: string | undefined;
    do {
      if (!page) {
        const answer = await readSdk(() => options.paseo.agents.list(directoryRequest(cursor)));
        if (answer.kind !== "read") return answer;
        if (!current(attempt)) return { kind: "superseded" };
        page = answer.value;
        directory.addPage(page.entries);
      }
      const { hasMore, nextCursor } = page.pageInfo;
      if (hasMore && nextCursor === null)
        return { kind: "local-failure", error: new IncompleteDirectoryPage(cursor) };
      cursor = hasMore ? nextCursor ?? undefined : undefined;
      page = undefined;
    } while (cursor !== undefined);
    return { kind: "ready" };
  }

  function commitDirectory(attempt: Stream | null, selection: DirectorySelection): RefreshOutcome {
    if (!current(attempt)) return { kind: "superseded" };
    try {
      for (const change of selection.pillChanges(registrations.keys())) {
        if (change.kind === "remove") remove(change.agentId);
        else reconcile(change.agent);
      }
      return { kind: "committed" };
    } catch (error) {
      return { kind: "local-failure", error };
    }
  }

  async function refreshDirectory(attempt: Stream | null, snapshot?: AgentPage, initial = false) {
    const read = directoryRead(snapshot?.entries, attempt?.updates);
    const result = await readDirectory(attempt, read, snapshot, initial);
    const selection = read.finish(result.kind === "ready" ? "complete" : "partial");
    const outcome = result.kind === "ready" ? commitDirectory(attempt, selection) : result;
    settleRefresh(attempt, outcome);
    if (!attempt || !current(attempt)) return;

    const source = attempt.lifetime.signal;
    for (const agentId of selection.statusIds(listeners.keys())) notify(agentId, source);
    if (selection.confirmsHost && current(attempt)) options.signals.hostReconnected(source);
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
        reportFailure(hostFailure(error));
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
      if (active && failure.kind !== "denied") await refreshDirectory(null);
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
      if (answer.kind !== "read") {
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
            if (current(attempt)) retireStream(attempt, hostFailure(error));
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
      removeAll();
      return stopping;
    },
  };
}
