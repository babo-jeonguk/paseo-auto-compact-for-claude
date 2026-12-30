import type { PluginHookEvents } from "@getpaseo/plugin/server";
import { WRITE_PERMISSION, type GatewayPaseo, type HandlerContext } from "./host";
import { createCommandView, pinnedCommand } from "./command-view";
import { readRecentHistory, type RecentHistory } from "./recent-history";
import { deadlineOf, Refusal, readable, targetOf, unchanged, unusableObserver, type AttemptEvidence, type CallerGateway, type CompactOutcome, type Conversations, type Gateway, type Observation, type ObserverReading, type Reached, type DispatchGuard,
  type ExecutionContext, type LeftoverDecision, type StoredOperation } from "../state/model";
import type { createObserver } from "../observer/observer";
import { elapsedEnd, joinUntil, runUntil, WindowEnded, CLEANUP_TIMEOUT_MS, host, INSPECT_TIMEOUT_MS, LIVE_OBSERVATION_MS, local, LocalTimeout,
  mapped, MARKER_SAVE_TIMEOUT_MS, observationEndBy, pauseUntil, pending, readUntil, SEND_TIMEOUT_MS, staged, Stopped,
  waitEnded, waitUntil, type Pending, type Step, type Timers } from "../runtime/deadline";
import { AccountDenied } from "../runtime/report";
import { conversationMode } from "../../shared/eligibility";
import { accessDenied } from "../../shared/host";
import { claudeProvider } from "../../shared/providers";
import { SESSION_RESUME_REQUIRED } from "../../shared/rpc";
import { createKeyedQueue } from "../../shared/queue";
import { SECOND_MS } from "../../shared/units";
import { waitAll } from "../runtime/group";

type Api = GatewayPaseo;
type Agent = NonNullable<Awaited<ReturnType<ReturnType<Api["agents"]["ref"]>["refresh"]>>>["agent"];
type End = PluginHookEvents["agent.turn.after"];
type Observer = ReturnType<typeof createObserver>;
type Connection = { readonly api: Api; readonly account: boolean; call<T>(work: (api: Api) => Promise<T>): Promise<T> };
const RECOVERED = "Recovered matching native completion and command boundary";
const SESSION_CHANGED: CompactOutcome = { status: "failed", reason: "session_changed", detail: "Claude session changed during compaction" };
const TURN_FAILED: CompactOutcome = { status: "failed", reason: "compaction_failed", detail: "Compact turn failed or was cancelled; no automatic retry" };
const UNCONFIRMED: CompactOutcome = { status: "unknown", reason: "unconfirmed", detail: "Compaction completion unconfirmed; no automatic retry" };
type SessionState = "same" | "changed" | "unknown";
const sessionOf = (current: string | null | undefined, prepared: string | null): SessionState =>
  current && prepared ? (current === prepared ? "same" : "changed") : "unknown";
// A native record counts only when it is dated by the observation deadline.
const inTime = (record: CompactOutcome | null, at: number, deadline: number) => at <= deadline ? record : null;
// How live observation and recovery both read the evidence. What fails an
// attempt, in this order: Claude's own failure, the command turn's, and a
// changed session. An unknown native record settles nothing here.
const failureOf = (native: CompactOutcome | null, turnFailed: boolean, session: SessionState): CompactOutcome | null =>
  native?.status === "failed" ? native : turnFailed ? TURN_FAILED : session === "changed" ? SESSION_CHANGED : null;
// What completes it: Claude's completion, the command's own boundary and the
// same session, all three.
const completes = (native: CompactOutcome | null, boundary: boolean, session: SessionState) =>
  native?.status === "completed" && boundary && session === "same";
// Unchanged evidence is still checkpointed this often, as a sign of progress.
export const CHECKPOINT_INTERVAL_MS = 5 * SECOND_MS;
// After a lost live view, one history read per second is enough to check for
// failure or completion without loading the host on every observer poll.
const HISTORY_REFETCH_INTERVAL_MS = SECOND_MS;
// Between checks for completion evidence after sending. A check reads the
// observer's local files and remembered live events, so polling often costs
// little and notices completion soon after Claude reports it.
export const EVIDENCE_POLL_MS = 50;
// The host gives no connection at startup, and no lifecycle event or plugin
// request has handed the gateway one yet.
export class HostNotAttached extends Error {
  override readonly name = "HostNotAttached";
  constructor() { super("Waiting for a conversation lifecycle event or plugin request"); }
}
// The window in which `operationId` may start sending passed before the send:
// a fault the worker retries until the send deadline.
export class SendWindowPassed extends Error {
  override readonly name = "SendWindowPassed";
  readonly operationId: string;
  constructor(operationId: string) {
    super("Send deadline passed before send");
    this.operationId = operationId;
  }
}
// Paseo refused the plugin's own connection: a fault of the host's setup, never
// the answer to the account a request came from.
export class PluginDenied extends Error {
  override readonly name = "PluginDenied";
  constructor(cause: unknown) {
    super("Paseo refused the plugin's own connection", { cause });
  }
}
// Paseo reported that the live timeline subscription of `agentId` failed
// while `operationId` was being observed; `hostMessage` is Paseo's own text.
export class TimelineViewFailed extends Error {
  override readonly name = "TimelineViewFailed";
  readonly agentId: string;
  readonly operationId: string;
  readonly hostMessage: string;
  constructor(agentId: string, operationId: string, hostMessage: string) {
    super(`Paseo's live timeline failed during compaction: ${hostMessage}`);
    this.agentId = agentId;
    this.operationId = operationId;
    this.hostMessage = hostMessage;
  }
}
export function createGateway(options: {
  observer: Observer; now: () => number; timers: Timers; timeoutMs?: number; pollMs?: number; dispatchTimeoutMs?: number;
  cleanupTimeoutMs?: number;
  // Called whenever a host call answers, so the reporter can measure how long
  // the host has been unavailable.
  answered: () => void;
  // The plugin's own connection, where the host gives one at startup.
  service?: Api;
}) {
  const { observer, timers } = options;
  const now = options.now;
  const busy = new Set<string>();
  // One writer of a conversation's native request at a time: a turn ends with
  // its last write, not with the wait on it. The observer's own file work runs
  // inside a turn.
  const turns = createKeyedQueue<string>();
  // Stopping the gateway aborts this signal, which ends every wait on it at
  // once, cleanup waits included, and clears their timers.
  const stopping = new AbortController();
  // COMPAT(serverPaseo): added in Paseo v0.23.0; remove once the minimum is 0.23.0 or later.
  // Earlier hosts hand every hook and request the one connection the plugin
  // keeps. Later ones close a request's connection once it is answered.
  let attached: Api | null = null;
  const service = () => options.service ?? attached;
  let stopped = false;
  // Every call to Paseo is made through a connection, which knows whose it is:
  // what Paseo refuses means one thing for the plugin and another for an
  // account, and here alone is that told apart, call by call. A call that
  // answers tells the reporter, which ends an outage it is measuring. A
  // rejection is not an answer.
  const connected = (api: Api, account: boolean, denied: (refusal: unknown) => Error): Connection => ({ api, account,
    async call(work) {
      try {
        const value = await work(api);
        options.answered();
        return value;
      } catch (error) { throw accessDenied(error) ? denied(error) : error; }
    } });
  const asPlugin = (api: Api) => connected(api, false, refusal => new PluginDenied(refusal));
  const asAccount = (api: Api) => connected(api, true, refusal => new AccountDenied(refusal));
  const requireService = () => {
    const api = service();
    if (!api) throw new HostNotAttached();
    return asPlugin(api);
  };
  // A launch this instance did not last open the session with may be reopened
  // at the next prompt: always on Paseo 0.16.2, and after an observer update on
  // any version. A /compact sent there would meet that reopen: refused as a
  // restarted query in the same launch, or run in a new launch without its
  // request ID, splitting native completion from the durable operation.
  const staleLaunch = (agentId: string, launchId: string) =>
    !observer.startedHere(agentId, launchId);
  // How the plugin treats the agent, reading the configuration unless the caller
  // already did.
  async function modeOf(connection: Connection, agent: Agent, providers: Record<string, unknown> | undefined,
    at: (step: Step) => void) {
    if (providers === undefined) {
      at(host("config"));
      // Which providers run Claude is the plugin's to know: an account needs no
      // access to the host's configuration for it.
      const own = options.service ? requireService() : connection;
      providers = (await own.call(api => api.config.get())).config.providers;
    }
    return conversationMode(agent, claudeProvider(providers, agent.provider));
  }
  // What Paseo's answer alone says of the agent.
  function hostFacts(agent: Agent) {
    const permission = agent.pendingPermissions.length > 0 || agent.attentionReason === 'permission';
    return { closed: agent.status === "closed", permission,
      idle: agent.status === 'idle' && !agent.activeTurn && !permission };
  }
  // The parts a conversation's observation reads: which providers run Claude,
  // then the observer's files when the agent is eligible. That it is closed is
  // Paseo's word alone, so no failing read can hide it.
  async function observation(connection: Connection, agent: Agent, providers: Record<string, unknown> | undefined,
    at: (step: Step) => void): Promise<Observation> {
    const { closed, permission, idle: hostIdle } = hostFacts(agent);
    const eligible = !closed && await modeOf(connection, agent, providers, at) === "live";
    at(local("observer"));
    const tokens = agent.lastUsage?.contextWindowUsedTokens;
    // What reading the observer found; a read that fails travels on the
    // observation as that fault, with its error, for its consumer to own.
    let reading: ObserverReading | undefined;
    if (eligible) {
      try { reading = await observer.read(agent.id); }
      catch (error) { reading = { kind: "fault", error }; }
    }
    const live = reading?.kind === "live" ? reading.facts : undefined;
    // Only facts of the session the host names describe this conversation.
    const matched = live?.session === agent.persistence?.sessionId ? live : undefined;
    const inputIdleSince = hostIdle ? matched?.inputOnlySince ?? null : null;
    return {
      agentId: agent.id, title: agent.title, workspace: agent.cwd, provider: agent.provider,
      revision: agent.lastUserMessageAt,
      tokens: typeof tokens === "number" && Number.isFinite(tokens) && tokens >= 0 ? tokens : null,
      eligible,
      ...(closed ? { closed: { shown: () => staged(host("config"), async at =>
        await modeOf(connection, agent, providers, at) === "closed") } } : {}),
      idle: hostIdle && !matched?.working,
      busyReason: permission ? 'permission' : matched?.hasInput ? 'input' : 'reply',
      inputIdleSince,
      sessionId: agent.persistence?.sessionId ?? null,
      activityKey: matched?.activityKey ?? null,
      observedEndedAt: matched?.endedAt ?? null,
      cache: matched?.cache ?? null,
      ...(live && staleLaunch(agent.id, live.launch) ? { resumeRequired: true } : {}),
      ...(reading ? { observer: reading } : {}),
    };
  }
  // Paseo can resolve a prefix. On an account connection require an exact
  // match before looking up any configuration, observer or queue for it.
  async function agentOf(connection: Connection, id: string) {
    const found = await connection.call(api => api.agents.ref(id).refresh());
    if (connection.account && found?.agent.id !== id) throw new AccountDenied();
    return found?.agent;
  }
  async function observed(connection: Connection, agentId: string, at: (step: Step) => void): Promise<Observation | null> {
    const agent = await agentOf(connection, agentId);
    return agent ? observation(connection, agent, undefined, at) : null;
  }
  // An agent's observation for a request, with the messages waiting in its queue.
  async function withQueue(connection: Connection, agent: Agent, at: (step: Step) => void): Promise<Observation> {
    const current = await observation(connection, agent, undefined, at);
    if (!current.eligible || !current.idle || unusableObserver(current.observer)) return current;
    // COMPAT(agentQueue): added in Paseo v0.19.0; remove once the minimum is 0.19.0 or later.
    // Also require GatewayAgentHandle.queue; retire the messageQueue simulation skip and its
    // version-policy expectation; update the Input overlap guidance and its README link.
    const { queue } = connection.api.agents.ref(agent.id);
    if (!queue) return current;
    at(host("queue"));
    const { items } = await connection.call(() => queue.list());
    return items.some(item => !item.held) ? { ...current, idle: false, busyReason: "input" } : current;
  }
  const reached = (connection: Connection, agent: Agent): Reached => {
    const { closed, permission, idle } = hostFacts(agent);
    return {
      closed,
      // Whatever an observation takes from the agent, but for its title and
      // size, which decide nothing and change while a reply runs.
      version: JSON.stringify([agent.status, idle, permission, agent.provider, agent.cwd, agent.lastUserMessageAt,
        agent.persistence?.sessionId, agent.archivedAt, agent.internal, agent.background, agent.providerUnavailable,
        agent.labels["paseo.parent-agent-id"]]),
      observe: () => staged(host("config"), at => withQueue(connection, agent, at)),
    };
  };
  // The conversation reads on one connection, asked for as each read starts.
  const conversations = (connect: () => Connection, { exact }: { exact: boolean }): Conversations => ({
    list: observe => staged(host("config"), async at => {
      const connection = connect();
      const { config } = await connection.call(api => api.config.get());
      let cursor: string | undefined;
      do {
        at(host("list"));
        const page = await connection.call(api => api.agents.list({ filter: { includeBackground: true },
          page: { limit: 200, ...(cursor ? { cursor } : {}) } }));
        // Observations run while later pages are listed. The caller handles
        // each one from the moment it is handed over (the Gateway.list contract).
        // The listing read the configuration, so each row starts at the observer.
        // Listing can record a countdown, not authorize a send. Reading each queue
        // here would make one unavailable queue fail the whole Settings list.
        for (const { agent } of page.entries) {
          at(host("list"));
          observe(agent.id, () => staged(local("observer"), async at =>
            observation(connection, agent, config.providers, at)));
        }
        cursor = page.pageInfo.hasMore ? page.pageInfo.nextCursor ?? undefined : undefined;
      } while (cursor);
    }),
    refresh: id => staged(host("agent"), async at => {
      const connection = connect();
      const agent = await agentOf(connection, id);
      // An earlier host can answer an ID's prefix with another conversation. A
      // request asked about this one, so nothing more is read of the other.
      return agent && (!exact || agent.id === id) ? withQueue(connection, agent, at) : null;
    }),
  });
  const gateway: Required<Gateway> = {
    ...conversations(requireService, { exact: false }),
    automatic: (expected: Observation, guard: DispatchGuard | undefined, execution: ExecutionContext) =>
      compact(requireService(), expected.agentId, expected, true, guard, execution),
    readiness: (expected: Observation, dueAt?: number) => observer.readiness(expected, dueAt),
    async release(operation: StoredOperation) {
      const native = operation.evidence?.native;
      if (!native) return;
      await turns.run(operation.agentId, () => observer.release(operation.agentId, native,
        operation.evidence?.dispatchStartedAt !== undefined));
    },
    // Startup retires what an earlier instance left prepared, as the
    // scheduler's leftover decision says; each conversation's failure is the
    // scheduler's to report.
    recover: async (decide: LeftoverDecision) => observer.recoverPrepared(decide),
    async inspect(operation, read) {
      const evidence = operation.evidence;
      // Set when the observer changed at the dispatch boundary, and by releases
      // that still treated later input as a change; neither can complete now.
      if (evidence?.invalidated) return { status: "unknown", reason: "unconfirmed", detail: "Compaction evidence no longer attributable; no automatic retry" };
      if (!evidence?.native) return null;
      const prepared = evidence.native;
      const receiptRead = read(() => pending(local("receipt"), observer.receipt(operation.agentId, prepared)));
      // A slow or unreadable receipt cannot hide a session change from the host.
      const readTimeline = () => read(() => history(operation.agentId, operation.id, prepared.sessionId));
      const timelineRead = service() ? readTimeline() : null;
      const receipt = await receiptRead;
      const native = receipt && inTime(receipt, receipt.observedAt, deadlineOf(operation));
      const refused = failureOf(native, false, "unknown");
      if (refused) return refused;
      const completed = native?.status === "completed";
      // The host can attach while the receipt is being read. A success also
      // needs a refetch now, since a rewind may have retired an earlier boundary.
      const latestRead = service() && (!timelineRead || completed) ? readTimeline() : null;
      if ((await timelineRead)?.session === "changed") return SESSION_CHANGED;
      const recent = await latestRead;
      if (recent?.session === "changed") return SESSION_CHANGED;
      if (!completed || !recent) return null;
      // Older hosts can lose message and turn IDs on restart. Hosts that
      // expose retirements persist those IDs, so recovery requires fresh proof.
      const boundary = !!recent.command?.boundary || (!recent.rewinds && !!evidence.boundary && !!evidence.turnId);
      if (!boundary) return null;
      // History that names no session does not show it is the prepared one; the
      // conversation itself does.
      let session: SessionState = recent.session;
      if (session === "unknown") {
        const current = await read(() => pending(host("agent"),
          requireService().call(api => api.agents.ref(operation.agentId).refresh())));
        session = sessionOf(current?.agent.persistence?.sessionId, prepared.sessionId);
      }
      return failureOf(native, false, session) ??
        (completes(native, boundary, session) ? { status: "completed", reason: "completed", detail: RECOVERED } : null);
    },
  };
  // What the recent history says of one command, each page a part of its own.
  // Null proves nothing. A changed session ends the read: it decides the
  // attempt whatever the older entries hold.
  const history = (agentId: string, operationId: string, preparedSession: string | null) => staged(host("history"), async at => {
    const service = requireService(), { timeline } = service.api.agents.ref(agentId);
    const evidenceIn = ({ entries, agent, rewinds }: RecentHistory) => ({
      command: pinnedCommand(entries, operationId),
      session: sessionOf(agent?.persistence?.sessionId, preparedSession),
      rewinds,
    });
    const recent = await readRecentHistory(options => {
      at(host("history"));
      return service.call(() => timeline.refetch(options));
    }, read => {
      const { command, session } = evidenceIn(read);
      return session === "changed" || !!command?.boundary;
    });
    return recent && evidenceIn(recent);
  });
  // One attempt. It checks and sends on `sender`; everything that has to last
  // until the outcome is known runs on the plugin's own connection.
  async function compact(sender: Connection, agentId: string, expected: Observation | undefined, automatic: boolean,
    guard: DispatchGuard | undefined, execution: ExecutionContext): Promise<CompactOutcome> {
    if (stopped) throw new Stopped();
    // A concurrent dispatch of this conversation is a condition, not a fault.
    if (busy.has(agentId)) throw new Refusal("Compaction already running for this conversation", "compaction_running");
    // `timeoutMs` is the live-observation budget only. Until the dispatch marker
    // the send deadline applies; after it a fresh observation budget, so a late
    // send is still observed in full. Until the marker the time left is wall
    // time (sendBy is stored); after it, elapsed time, so a wall step moves
    // neither the budget nor the polls.
    const live = options.timeoutMs ?? LIVE_OBSERVATION_MS;
    const sendBy = execution.sendBy;
    let liveUntil: number | null = null;
    // The observation deadline of the marked record, as the worker's own
    // transaction computed it.
    let observeBy: number;
    const phaseEnd = () => liveUntil ?? Math.min(elapsedEnd(sendBy, now, timers), execution.sendUntil());
    const read = <T>(work: () => Pending<T>, cap?: number) => readUntil(work, phaseEnd(), timers, execution.fault, stopping.signal, cap);
    // Capture the bound before acquiring a resource. Keep the handle for
    // cleanup even when acquisition itself outlasts the wait for readiness.
    const readiness = () => {
      const end = phaseEnd(), at = timers.now();
      if (stopped) throw new Stopped();
      if (at >= end) throw new WindowEnded();
      return <T>(work: Pending<T>, late = execution.fault) =>
        joinUntil(work, end, at + INSPECT_TIMEOUT_MS, timers, late, stopping.signal);
    };
    const currentWorker = () => {
      const at = now();
      return !stopped && execution.current(at) && (liveUntil === null ? at < sendBy : timers.now() < liveUntil);
    };
    // The attempt's last fault from a report it could not read. It proves nothing
    // about the outcome, but the attempt's owner hears it once at the end. A
    // wait's own end is not a fault; local work that did not finish is reported
    // at once instead.
    let lastFault: { error: unknown } | undefined;
    const keep = (error: unknown) => {
      if (waitEnded(error)) return;
      if (error instanceof LocalTimeout) { execution.fault(error); return; }
      lastFault = { error };
    };
    // A failed evidence read other than a stop is not decisive; its fault is kept and the
    // next check reads again.
    const observe = async <T>(work: () => Pending<T>) => {
      try { return await read(work); }
      catch (error) {
        if (error instanceof Stopped) throw error;
        keep(error);
        return null;
      }
    };
    const own = requireService(), { timeline } = own.api.agents.ref(agentId);
    const { refresh } = conversations(() => sender, { exact: false });
    busy.add(agentId);
    const id = execution.id;
    let preparation: ReturnType<Observer['prepare']> | undefined;
    let turn: ReturnType<typeof turns.hold> | undefined;
    let sent = false, armed = false, ownershipLost = false, releasing = false;
    let lastRefetch = -Infinity;
    const view = createCommandView(id);
    const evidence: AttemptEvidence = {};
    let subscription: ReturnType<typeof timeline.subscribe> | undefined;
    // A live view that fails before it is ready also rejects its readiness, and
    // that rejection carries the failure; `failedEarly` is only reported if the
    // view becomes ready all the same.
    let viewReady = false;
    let failedEarly: TimelineViewFailed | undefined;
    // This attempt's answer to a turn's end, registered while it runs: whether
    // the turn is the command's, and a failed one is remembered.
    const completion = (event: End) => {
      return armed && view.ended(event);
    };
    let boundaryCheckpointIssued = false;
    let saved = "", lastCheckpoint = -Infinity;
    // The evidence both saves carry: what this attempt has found so far, with
    // any invalidation. A lost live view revokes boundary proof and leaves
    // reconciliation open until the observation deadline.
    const attemptEvidence = (): AttemptEvidence => {
      const { turnId, boundary } = view.read();
      return { ...evidence, ...(turnId ? { turnId } : {}), boundary, invalidated: ownershipLost };
    };
    // One record of what a save carried, on the elapsed clock the interval
    // uses, whichever save it was.
    const recordSaved = (value: AttemptEvidence) => {
      saved = JSON.stringify(value); lastCheckpoint = timers.now();
    };
    async function checkpoint(force = false) {
      const value = attemptEvidence();
      if (!force && JSON.stringify(value) === saved && timers.now() - lastCheckpoint < CHECKPOINT_INTERVAL_MS) return;
      // A write can still land after its wait ends.
      if (value.boundary) boundaryCheckpointIssued = true;
      await read(() => pending(local("state"), execution.checkpoint(value)), Infinity);
      if (!value.boundary) boundaryCheckpointIssued = false;
      recordSaved(value);
    }
    try {
      const turnReady = readiness();
      turn = turns.hold(agentId);
      await turnReady(pending(local("turn"), turn.ready));
      const before = await read(() => mapped(refresh(agentId), readable));
      // Each condition is its own refusal code; the message is one log text for all.
      const unusable = "Claude session unavailable, busy or changed";
      if (!before) throw new Refusal(unusable, "session_unavailable");
      if (!before.sessionId) throw new Refusal(unusable, "session_unidentified");
      if (!before.idle) throw new Refusal(unusable, "session_busy");
      if (!before.eligible) throw new Refusal(unusable, "session_ineligible");
      if (expected && !unchanged({ revision: expected.revision, target: targetOf(expected) }, before))
        throw new Refusal(unusable, "session_changed");
      if (before.resumeRequired) throw new Refusal(SESSION_RESUME_REQUIRED, "resume_required");
      // Both bound only when sending may start. Claude admits the compaction
      // for as long as it can still be observed.
      const startBy = Math.min(guard?.expiresAt ?? Infinity, sendBy);
      const prepared = readiness();
      preparation = observer.prepare(before, automatic, observationEndBy(sendBy), id);
      const operation = await prepared(pending(local("preparation"), preparation.ready));
      const { launchId, generation, sessionId, revision } = operation;
      // The preparation names this exact request, so a receipt from another
      // preparation of the same operation cannot settle it.
      const nativeEvidence = { id, launchId, generation, sessionId, revision,
        ...(operation.preparation ? { preparation: operation.preparation } : {}) };
      evidence.native = nativeEvidence;
      await checkpoint(true);
      completions.set(agentId, completion);
      const subscribed = readiness();
      subscription = timeline.subscribe(({ event }) => {
        if (releasing) return;
        view.timeline(event, armed);
        if (event.type === "error") {
          const failed = new TimelineViewFailed(agentId, id, event.error ?? "");
          if (viewReady) execution.fault(failed);
          else failedEarly = failed;
        }
      });
      // The Paseo client also rejects readiness it never reached when this
      // attempt's cleanup releases the subscription: a rejection that arrives
      // then is that release's result, not another fault.
      const { ready } = subscription;
      await subscribed(pending(host("subscription"), own.call(() => ready)),
        error => { if (!releasing) execution.fault(error); });
      viewReady = true;
      if (failedEarly) execution.fault(failedEarly);
      const current = await read(() => mapped(refresh(agentId), readable));
      // Running out of time is a fault the worker retries until the send
      // deadline; before then, a worker that is no longer current has stopped.
      const at = now();
      if (at > startBy || at >= sendBy) throw new SendWindowPassed(id);
      if (stopped || !execution.current(at) || timers.now() >= execution.sendUntil()) throw new Stopped();
      const beforeSend = "Reservation cancelled or session changed before send";
      if (!current) throw new Refusal(beforeSend, "session_unavailable");
      if (!current.idle) throw new Refusal(beforeSend, "session_busy");
      if (!current.eligible) throw new Refusal(beforeSend, "session_ineligible");
      if (!unchanged({ revision: before.revision, target: targetOf(before) }, current))
        throw new Refusal(beforeSend, "session_changed");
      if (guard && !await readUntil(() => pending(local("state"), guard.allowed()),
        Math.min(timers.now() + INSPECT_TIMEOUT_MS, phaseEnd()), timers, execution.fault, stopping.signal, Infinity)) throw new Refusal(beforeSend, "reservation_cancelled");
      if (current.resumeRequired) throw new Refusal(SESSION_RESUME_REQUIRED, "resume_required");
      // The worker admits the durable marker, stamped in its own state
      // transaction, before the external side effect. Recovery never resends
      // once it exists. The save is waited on up to its own bound, not the send
      // deadline: one that outlasts the bound is abandoned with nothing sent.
      const value = attemptEvidence();
      const admission = new AbortController();
      try {
        const markerEnd = timers.now() + MARKER_SAVE_TIMEOUT_MS, authority = execution.sendUntil();
        observeBy = await runUntil(() => {
          // Only the automatic guard awaited work since the send gate. The
          // queued marker checks its own wall time again before changing state.
          if (guard && timers.now() >= phaseEnd()) throw new WindowEnded();
          return pending(local("marker"), execution.dispatch(value, admission.signal, Math.min(markerEnd, authority)));
        },
          authority, markerEnd, timers, execution.fault, stopping.signal);
      } finally {
        admission.abort();
      }
      recordSaved(value);
      liveUntil = timers.now() + live;
      if (!currentWorker() || timers.now() >= execution.sendUntil())
        return { status: "unknown", reason: "unconfirmed", detail: "Worker stopped at dispatch boundary; no automatic retry" };
      // The host may have reopened the session while the marker was written.
      // This check is in memory and cannot fail, and nothing is awaited after
      // it before the send. Nothing was sent, but the marker exists, and a
      // marker means "may have sent" to everything that reads it later, so the
      // outcome is the conservative unknown.
      // Invalidating the evidence ends it at once instead of after observation.
      if (staleLaunch(agentId, operation.launchId)) {
        ownershipLost = true;
        await checkpoint(true);
        return { status: "unknown", reason: "observer_changed", detail: "Observer changed at dispatch boundary; no automatic retry" };
      }
      const sendEnd = timers.now() + (options.dispatchTimeoutMs ?? SEND_TIMEOUT_MS);
      const sendWindow = Math.min(liveUntil, execution.sendUntil());
      if (timers.now() >= sendWindow) throw new Stopped();
      armed = true;
      sent = true;
      const send = sender.call(api => api.agents.ref(agentId).send("/compact", { messageId: id }));
      // A rejection/timeout may still mean delivery. Inspect evidence until the
      // original deadline; a rejection after the send's own wait ended goes to
      // the attempt's owner. Observation does not wait for an answer that would
      // outlast the sender. Paseo refusing a request's account is that
      // request's answer, no fault of the attempt.
      let refused: AccountDenied | undefined;
      await joinUntil(pending(host("send"), send), sendWindow, sendEnd, timers, execution.fault, stopping.signal)
        .catch((error: unknown) => { if (error instanceof AccountDenied) refused = error; else keep(error); });
      execution.submitted(refused);
      while (currentWorker()) {
        await checkpoint();
        // A receipt carries its time, and one recorded too late is not replaced
        // by the ledger, which carries none: a ledger result is as old as its read.
        const receipt = await observe(() => pending(local("receipt"), observer.receipt(agentId, nativeEvidence)));
        const native = receipt ? inTime(receipt, receipt.observedAt, observeBy)
          : inTime(await observe(() => pending(local("result"), observer.result(agentId, operation))), now(), observeBy);
        const known = failureOf(native, view.read().failed, "unknown");
        if (known) return known;
        const refetchAt = timers.now();
        const lost = view.read().epoch;
        if (lost && refetchAt - lastRefetch >= HISTORY_REFETCH_INTERVAL_MS) {
          lastRefetch = refetchAt;
          let session: SessionState = "unknown";
          const recent = await observe(() => history(agentId, id, sessionId));
          if (recent && view.acceptHistory(lost, recent.command)) session = recent.session;
          const shown = failureOf(native, view.read().failed, session);
          if (shown) return shown;
        }
        const proved = view.read();
        if (!proved.epoch && native?.status === "unknown") return native;
        if (proved.boundary && native?.status === "completed") {
          const at = proved.epoch;
          // Completion needs the session and observer faults, not permission to
          // send another command.
          const recheck = () => staged(host("agent"), async at => observed(requireService(), agentId, at));
          const after = await read(() => mapped(recheck(), observation => {
            const reading = observation?.observer;
            if (reading?.kind === "fault") execution.fault(reading.error);
            return observation;
          }), Infinity);
          const session = sessionOf(after?.sessionId, sessionId);
          const verified = failureOf(native, view.read().failed, session);
          if (verified) return verified;
          if (session === "same") {
            await checkpoint(true);
            const confirmed = view.read();
            const final = failureOf(native, confirmed.failed, session);
            if (final) return final;
            // The deadline dates the evidence, not its verification: only a stop
            // or the used-up budget ends this.
            if (stopped || timers.now() >= liveUntil)
              return { status: "unknown", reason: "unconfirmed", detail: "Worker stopped during completion verification; no automatic retry" };
            // A view lost during verification voids the proof read before it; the
            // next poll proves the command's turn and boundary again from history.
            if (confirmed.epoch === at && completes(native, confirmed.boundary, session))
              return { status: "completed", reason: "completed", detail: "Compaction completed in the same Claude session" };
          }
        }
        // The next check, or the deadline if it comes first; the loop then ends.
        await pauseUntil(Math.min(timers.now() + (options.pollMs ?? EVIDENCE_POLL_MS), liveUntil), timers, stopping.signal);
      }
      return view.read().failed ? TURN_FAILED : UNCONFIRMED;
    } catch (error) {
      // The marker exists, so the outcome is at least unknown; the failure is
      // still the attempt's fault unless it is a wait's own end.
      if (sent) {
        if (!waitEnded(error)) execution.fault(error);
        return view.read().failed ? TURN_FAILED : UNCONFIRMED;
      }
      // Before sending, refusals and faults alike are the worker's to classify.
      throw error;
    } finally {
      armed = false;
      releasing = true;
      // Faults the attempt heard but did not act on are its owner's, once.
      if (lastFault) execution.fault(lastFault.error);
      if (completions.get(agentId) === completion) completions.delete(agentId);
      const cleanupMs = options.cleanupTimeoutMs ?? CLEANUP_TIMEOUT_MS;
      // A preparation that outlives the wait on it is still retired once it
      // lands while the plugin runs; the cleanup wait bounds waiting, it does
      // not cancel the work. The turn ends with those writes, however late.
      // Once the plugin's durable writes have closed (it stopped after dispatch),
      // the retirement is refused and the next instance's startup recovery
      // retires the request, so a restarting query can still attribute its refusal.
      const retireEnd = timers.now() + cleanupMs;
      const retirement = preparation && !(sent && stopped) ? preparation.retire(sent) : undefined;
      turn?.release(preparation?.settled());
      // The cleanup wait's own deadline or the stop is expected: the work goes
      // on and a later failure reaches the attempt's owner. Any other failure
      // goes to that owner without changing the outcome.
      const cleanup = async (start: () => Promise<unknown>, end = timers.now() + cleanupMs) => {
        try { await waitUntil(start(), end, timers, execution.cleanupFault, stopping.signal); }
        catch (error) {
          if (!waitEnded(error)) execution.cleanupFault(error);
        }
      };
      await waitAll([
        sent && boundaryCheckpointIssued && !view.read().boundary && !stopped
          ? cleanup(() => execution.checkpoint(attemptEvidence())) : undefined,
        retirement && cleanup(() => retirement, retireEnd),
        subscription && cleanup(async () => subscription?.release()),
      ]);
      busy.delete(agentId);
    }
  }
  const completions = new Map<string, (event: End) => boolean>();
  return {
    gateway,
    attach(value: Api) { attached = value; },
    connected: () => service() !== null,
    ended(event: End) { return completions.get(event.agent.id)?.(event) ?? false; },
    stop() {
      stopped = true;
      stopping.abort();
    },
    // The gateway of one request, on the connection the host gave it.
    caller({ paseo: api, account }: HandlerContext): CallerGateway {
      // An earlier host hands a request the plugin's own connection.
      const own = options.service, connection = own ? asAccount(api) : asPlugin(api);
      const reads = conversations(() => connection, { exact: true });
      const write = account?.permissions?.includes(WRITE_PERMISSION) ?? false;
      return {
        ...reads,
        ...own ? {
          authority: { write, checks: (id, need) => {
            const reach = () => pending(host("agent"), agentOf(connection, id).then(agent => {
              if (!agent) throw new AccountDenied();
              return reached(connection, agent);
            }));
            const grant = () => {
              const { access } = api;
              if (!write || !access) throw new AccountDenied();
              return pending(host("access-status"), connection.call(() => access.status()).then(status => {
                if (!status.currentAccount.permissions.includes(WRITE_PERMISSION)) throw new AccountDenied();
              }));
            };
            return need === "write" ? [reach, grant] : [reach];
          } },
        } : {},
        compact: (id, expected, execution) => compact(connection, id, expected, false, undefined, execution),
        async providers(read) {
          const [{ entries }, { config }] = await waitAll([
            read(() => pending(host("providers"), connection.call(paseo => paseo.providers.snapshot()))),
            read(() => pending(host("config"), connection.call(paseo => paseo.config.get()))),
          ]);
          return entries
            .filter((entry) => claudeProvider(config.providers, entry.provider))
            .map((entry) => ({
              id: entry.provider,
              label: entry.label ?? entry.provider,
            }));
        },
      };
    },
  };
}
