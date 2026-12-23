import type { PluginHookEvents } from "@getpaseo/plugin/server";
import type { GatewayPaseo, TimelineItem } from "./host";
import { Refusal, readable, targetOf, unchanged, type AttemptEvidence, type CompactOutcome, type Gateway, type Observation, type DispatchGuard,
  type ExecutionContext, type LeftoverDecision, type StoredOperation } from "./model";
import { claudeWorking, type createObserver, type ObserverReading } from "./observer";
import { capped, CLEANUP_TIMEOUT_MS, deadlineOf, host, INSPECT_TIMEOUT_MS, LIVE_OBSERVATION_MS, local, LocalTimeout,
  mapped, MARKER_SAVE_TIMEOUT_MS, observationEndBy, pause, pending, readWithin, SEND_TIMEOUT_MS, staged, Stopped,
  waitEnded, waitWindow, watch, type Pending, type Step, type Timers } from "./deadline";
import { compactionEligible } from "../shared/eligibility";
import { claudeProvider } from "../shared/providers";
import { SESSION_RESUME_REQUIRED } from "../shared/rpc";
import { createKeyedQueue } from "../shared/queue";
import { SECOND_MS } from "../shared/units";
import { waitAll } from "./group";
export { claudeProvider } from "../shared/providers";

type Api = GatewayPaseo;
type Agent = NonNullable<Awaited<ReturnType<ReturnType<Api["agents"]["ref"]>["refresh"]>>>["agent"];
type End = PluginHookEvents["agent.turn.after"];
type Observer = ReturnType<typeof createObserver>;
// The completed manual compaction of the /compact command's own turn.
const commandBoundary = (item: TimelineItem, turnId: string | null | undefined, commandTurn: string | null) =>
  item.type === "compaction" && item.status === "completed" && item.trigger === "manual" &&
  commandTurn !== null && turnId === commandTurn;
// What a history page proves about the /compact sent with message ID `id`.
// History is evidence only when that caller-known ID pins the command's turn;
// a bounded page can miss old work, so a missing command (null) is never proof
// of non-delivery. Other input around the command proves nothing either way:
// Paseo 0.16.2 and later deliver a steered message after the compaction, and
// any input that did stop it shows as Claude's failure or the turn's outcome.
function pinnedCommand(entries: ReadonlyArray<{ turnId?: string | null; item: TimelineItem }>, id: string) {
  const turnId = entries.find(entry => entry.item.type === "user_message" && entry.item.clientMessageId === id)?.turnId ?? null;
  if (turnId === null) return null;
  return { turnId, boundary: entries.some(entry => commandBoundary(entry.item, entry.turnId, turnId)) };
}
// A reconnect (`subscription_restored`) may miss history, a `replacement`
// invalidates the previous epoch, a `rewind` retires entries, and an `error`
// releases the subscription and is also handed to the run. Refetch history to
// establish fresh proof.
const LOST_VIEW = new Set(["subscription_restored", "replacement", "rewind", "error"]);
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
// After a lost live view, one history page per second is enough to check for
// failure or completion without loading the host on every observer poll.
const HISTORY_REFETCH_INTERVAL_MS = SECOND_MS;
// Between checks for completion evidence after sending. A check reads the
// observer's local files and remembered live events, so polling often costs
// little and notices completion soon after Claude reports it.
export const EVIDENCE_POLL_MS = 50;
// No lifecycle event or plugin request has handed the gateway its host yet.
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
  let api: Api | null = null;
  let stopped = false;
  const requireApi = () => {
    if (!api) throw new HostNotAttached();
    return api;
  };
  // A host call that answers tells the reporter, which ends an outage it is
  // measuring. A rejection is not an answer and passes through.
  const answered = <T>(work: Promise<T>) => work.then(value => { options.answered(); return value; });
  // A launch this instance did not last open the session with may be reopened
  // at the next prompt: always on Paseo 0.16.2, and after an observer update on
  // any version. A /compact sent there would meet that reopen: refused as a
  // restarted query in the same launch, or run in a new launch without its
  // request ID, splitting native completion from the durable operation.
  const staleLaunch = (agentId: string, launchId: string) =>
    !observer.startedHere(agentId, launchId);
  // The parts a conversation's observation reads: the configuration unless the
  // caller already read it, then the observer's files when the agent is eligible.
  async function observation(agent: Agent, providers: Record<string, unknown> | undefined,
    at: (step: Step) => void): Promise<Observation> {
    if (providers === undefined) {
      at(host("config"));
      providers = (await answered(requireApi().config.get())).config.providers;
    }
    at(local("observer"));
    const tokens = agent.lastUsage?.contextWindowUsedTokens;
    const eligible = compactionEligible(agent, providers);
    // What reading the observer found; a read that fails travels on the
    // observation as that fault, with its error, for its consumer to own.
    let reading: ObserverReading | undefined;
    if (eligible) {
      try { reading = await observer.read(agent.id); }
      catch (error) { reading = { kind: "fault", error }; }
    }
    const native = reading?.kind === "ledger" ? reading.ledger : undefined;
    const matched = native?.sessionId === agent.persistence?.sessionId ? native : undefined;
    const permission = agent.pendingPermissions.length > 0 || agent.attentionReason === 'permission';
    const inputIdleSince = agent.status === 'idle' && !agent.activeTurn && !permission &&
      matched && !matched.activeTurns.length && matched.pendingInputs > 0 &&
      matched.compact?.status !== 'running' ? matched.ordinaryEndedAt : null;
    return {
      agentId: agent.id, title: agent.title, workspace: agent.cwd, provider: agent.provider,
      revision: agent.lastUserMessageAt,
      tokens: typeof tokens === "number" && Number.isFinite(tokens) && tokens >= 0 ? tokens : null,
      eligible,
      idle: agent.status === "idle" && !agent.activeTurn && agent.pendingPermissions.length === 0 &&
        agent.attentionReason !== "permission" && (!matched || !claudeWorking(matched)),
      busyReason: permission ? 'permission' : matched?.pendingInputs ? 'input' : 'reply',
      inputIdleSince,
      sessionId: agent.persistence?.sessionId ?? null,
      // Compaction consumes the ordinary scheduling window, but is still an
      // attempt for that native activity. Keep its identity even when Paseo
      // advances lastUserMessageAt for /compact and ordinaryRevision is cleared.
      activityKey: matched && (matched.ordinaryRevision === matched.revision ||
          matched.compact?.revision === matched.revision)
        ? `${matched.launchId}:${matched.generation}:${matched.revision}` : null,
      observedEndedAt: matched?.ordinaryEndedAt ?? null,
      cache: matched?.cache ?? null,
      ...(native && staleLaunch(agent.id, native.launchId) ? { resumeRequired: true } : {}),
      ...(reading ? { observer: reading } : {}),
    };
  }
  const gateway: Required<Gateway> = {
    async list(observe) {
      const { config } = await answered(requireApi().config.get());
      let cursor: string | undefined;
      do {
        const page = await answered(requireApi().agents.list({ filter: { includeBackground: true },
          page: { limit: 200, ...(cursor ? { cursor } : {}) } }));
        // Observations run while later pages are listed. The caller handles
        // each one from the moment it is handed over (the Gateway.list contract).
        // The listing read the configuration, so each row starts at the observer.
        for (const { agent } of page.entries) {
          observe(agent.id, staged(local("observer"), async at =>
            observation(agent, config.providers, at)));
        }
        cursor = page.pageInfo.hasMore ? page.pageInfo.nextCursor ?? undefined : undefined;
      } while (cursor);
    },
    refresh: id => staged(host("agent"), async at => {
      const current = await answered(requireApi().agents.ref(id).refresh());
      return current ? observation(current.agent, undefined, at) : null;
    }),
    automatic: (expected: Observation, guard: DispatchGuard | undefined, execution: ExecutionContext) =>
      compact(expected.agentId, expected, true, guard, execution),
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
    compact: (id, expected, execution) => compact(id, expected, false, undefined, execution),
    async inspect(operation, read) {
      const evidence = operation.evidence;
      // Set when the observer changed at the dispatch boundary, and by releases
      // that still treated later input as a change; neither can complete now.
      if (evidence?.invalidated) return { status: "unknown", reason: "unconfirmed", detail: "Compaction evidence no longer attributable; no automatic retry" };
      if (!evidence?.native) return null;
      const prepared = evidence.native;
      const receiptRead = read(() => observer.receipt(operation.agentId, prepared));
      // A slow or unreadable receipt cannot hide a session change from the host.
      const readTimeline = () => read(() => history(operation.agentId, operation.id, prepared.sessionId));
      const timelineRead = api ? readTimeline() : null;
      const receipt = await receiptRead;
      const native = receipt && inTime(receipt, receipt.observedAt, deadlineOf(operation));
      const refused = failureOf(native, false, "unknown");
      if (refused) return refused;
      const completed = native?.status === "completed";
      // The host can attach while the receipt is being read. A success also
      // needs a refetch now, since a rewind may have retired an earlier boundary.
      const latestRead = api && (!timelineRead || completed) ? readTimeline() : null;
      if ((await timelineRead)?.session === "changed") return SESSION_CHANGED;
      const page = await latestRead;
      if (page?.session === "changed") return SESSION_CHANGED;
      if (!completed || !page) return null;
      // Older hosts can lose message and turn IDs on restart. Hosts that
      // expose retirements persist those IDs, so recovery requires fresh proof.
      const boundary = !!page.command?.boundary || (!page.hasRetirements && !!evidence.boundary && !!evidence.turnId);
      if (!boundary) return null;
      // A page that names no session does not show it is the prepared one; the
      // conversation itself does.
      let session: SessionState = page.session;
      if (session === "unknown") {
        const current = await read(() => answered(requireApi().agents.ref(operation.agentId).refresh()));
        session = sessionOf(current?.agent.persistence?.sessionId, prepared.sessionId);
      }
      return failureOf(native, false, session) ??
        (completes(native, boundary, session) ? { status: "completed", reason: "completed", detail: RECOVERED } : null);
    },
  };
  const history = async (agentId: string, operationId: string, preparedSession: string | null) => {
    const page = await answered(requireApi().agents.ref(agentId).timeline.refetch({ limit: 200 }));
    return {
      command: pinnedCommand(page.entries, operationId),
      session: sessionOf(page.agent?.persistence?.sessionId, preparedSession),
      hasRetirements: Array.isArray(page.retirements),
    };
  };
  async function compact(agentId: string, expected: Observation | undefined, automatic: boolean,
    guard: DispatchGuard | undefined, execution: ExecutionContext): ReturnType<Gateway["compact"]> {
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
    const remaining = () => liveUntil === null ? sendBy - now() : liveUntil - timers.now();
    const read = <T>(work: Pending<T>) => readWithin(work, remaining(), timers, execution.fault, stopping.signal);
    const currentWorker = () => {
      const at = now();
      return !stopped && execution.current(at) && remaining() > 0;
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
    const observe = async <T>(work: Pending<T>) => {
      try { return await read(work); }
      catch (error) {
        if (error instanceof Stopped) throw error;
        keep(error);
        return null;
      }
    };
    const ref = requireApi().agents.ref(agentId);
    busy.add(agentId);
    const id = execution.id;
    let preparation: ReturnType<Observer['prepare']> | undefined;
    let turn: ReturnType<typeof turns.hold> | undefined;
    let sent = false, armed = false, ownershipLost = false, releasing = false;
    let boundary = false;
    // Lost live views since subscribing. After one, the live command turn and
    // boundary prove nothing on their own; `pinned` holds what history read
    // since the last loss shows, and is cleared by every new loss.
    let losses = 0, lastRefetch = -Infinity;
    let pinned: { turnId: string; boundary: boolean } | null = null;
    const proof = () => losses ? { turnId: pinned?.turnId ?? null, boundary: !!pinned?.boundary }
      : { turnId: entry.turnId, boundary };
    const evidence: AttemptEvidence = {};
    const entry = { turnId: null as string | null };
    let subscription: ReturnType<typeof ref.timeline.subscribe> | undefined;
    // A live view that fails before it is ready also rejects its readiness, and
    // that rejection carries the failure; `failedEarly` is only reported if the
    // view becomes ready all the same.
    let viewReady = false;
    let failedEarly: TimelineViewFailed | undefined;
    // Attributing a turn lets a failure settle the attempt even if a later
    // timeline loss revokes its boundary. The two events can arrive in either order.
    const commandTurns = new Set<string>();
    const failedTurns = new Set<string>();
    // This attempt's answer to a turn's end, registered while it runs: whether
    // the turn is the command's, and a failed one is remembered.
    const completion = (event: End) => {
      if (!armed || !event.turnId) return false;
      if (event.outcome.kind !== "completed") failedTurns.add(event.turnId);
      return commandTurns.has(event.turnId);
    };
    const turnFailed = () => Array.from(commandTurns).some(turnId => failedTurns.has(turnId));
    let boundaryCheckpointIssued = false;
    let saved = "", lastCheckpoint = -Infinity;
    // The evidence both saves carry: what this attempt has found so far, with
    // any invalidation. A lost live view revokes boundary proof and leaves
    // reconciliation open until the observation deadline.
    const attemptEvidence = (): AttemptEvidence => {
      const { turnId, boundary } = proof();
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
      await capped(pending(local("state"), execution.checkpoint(value)), Infinity, remaining(), timers,
        execution.fault, stopping.signal);
      if (!value.boundary) boundaryCheckpointIssued = false;
      recordSaved(value);
    }
    try {
      turn = turns.hold(agentId);
      await read(pending(local("turn"), turn.ready));
      const before = await read(mapped(gateway.refresh(agentId), readable));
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
      preparation = observer.prepare(before, automatic, observationEndBy(sendBy), id);
      const operation = await read(pending(local("preparation"), preparation.ready));
      const { launchId, generation, sessionId, revision } = operation;
      // The preparation names this exact request, so a receipt from another
      // preparation of the same operation cannot settle it.
      const nativeEvidence = { id, launchId, generation, sessionId, revision,
        ...(operation.preparation ? { preparation: operation.preparation } : {}) };
      evidence.native = nativeEvidence;
      await checkpoint(true);
      completions.set(agentId, completion);
      subscription = ref.timeline.subscribe(({ event }) => {
        if (releasing) return;
        if (LOST_VIEW.has(event.type)) { losses++; pinned = null; }
        if (event.type === "error") {
          const failed = new TimelineViewFailed(agentId, id, event.error ?? "");
          if (viewReady) execution.fault(failed);
          else failedEarly = failed;
        }
        // A view can be lost at any time; only what follows the send is the command's.
        if (!armed) return;
        if (event.type !== "timeline" || !event.item) return;
        // Only the command's own message pins its turn; other input is not evidence.
        if (event.item.type === "user_message" && event.item.clientMessageId === id) {
          entry.turnId = event.turnId ?? null;
          if (entry.turnId) commandTurns.add(entry.turnId);
        }
        if (commandBoundary(event.item, event.turnId, entry.turnId)) boundary = true;
      });
      // The Paseo client also rejects readiness it never reached when this
      // attempt's cleanup releases the subscription: a rejection that arrives
      // then is that release's result, not another fault.
      await readWithin(pending(host("subscription"), answered(subscription.ready)), remaining(), timers,
        error => { if (!releasing) execution.fault(error); }, stopping.signal);
      viewReady = true;
      if (failedEarly) execution.fault(failedEarly);
      const current = await read(mapped(gateway.refresh(agentId), readable));
      // Running out of time is a fault the worker retries until the send
      // deadline; before then, a worker that is no longer current has stopped.
      const at = now();
      if (at > startBy || at >= sendBy) throw new SendWindowPassed(id);
      if (stopped || !execution.current(at)) throw new Stopped();
      const beforeSend = "Reservation cancelled or session changed before send";
      if (!current) throw new Refusal(beforeSend, "session_unavailable");
      if (!current.idle) throw new Refusal(beforeSend, "session_busy");
      if (!unchanged({ revision: before.revision, target: targetOf(before) }, current))
        throw new Refusal(beforeSend, "session_changed");
      if (guard && !await waitWindow(guard.allowed(), Math.min(INSPECT_TIMEOUT_MS, remaining()), timers,
        execution.fault, stopping.signal)) throw new Refusal(beforeSend, "reservation_cancelled");
      if (current.resumeRequired) throw new Refusal(SESSION_RESUME_REQUIRED, "resume_required");
      // The worker admits the durable marker, stamped in its own state
      // transaction, before the external side effect. Recovery never resends
      // once it exists. The save is waited on up to its own bound, not the send
      // deadline: one that outlasts the bound is abandoned with nothing sent.
      const value = attemptEvidence();
      const admission = new AbortController();
      try {
        observeBy = await watch(pending(local("marker"), execution.dispatch(value, admission.signal)), MARKER_SAVE_TIMEOUT_MS, timers,
          execution.fault, stopping.signal);
      } finally {
        admission.abort();
      }
      recordSaved(value);
      liveUntil = timers.now() + live;
      if (!currentWorker())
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
      armed = true;
      sent = true;
      const send = answered(ref.send("/compact", { messageId: id }));
      // A rejection/timeout may still mean delivery. Inspect evidence until the
      // original deadline; a rejection after the send's own wait ended goes to
      // the attempt's owner.
      await capped(pending(host("send"), send), options.dispatchTimeoutMs ?? SEND_TIMEOUT_MS, remaining(), timers,
        execution.fault, stopping.signal)
        .catch(keep);
      while (currentWorker()) {
        await checkpoint();
        // A receipt carries its time, and one recorded too late is not replaced
        // by the ledger, which carries none: a ledger result is as old as its read.
        const receipt = await observe(pending(local("receipt"), observer.receipt(agentId, nativeEvidence)));
        const native = receipt ? inTime(receipt, receipt.observedAt, observeBy)
          : inTime(await observe(pending(local("result"), observer.result(agentId, operation))), now(), observeBy);
        const known = failureOf(native, turnFailed(), "unknown");
        if (known) return known;
        const refetchAt = timers.now();
        if (losses && refetchAt - lastRefetch >= HISTORY_REFETCH_INTERVAL_MS) {
          lastRefetch = refetchAt;
          const at = losses;
          let session: SessionState = "unknown";
          const page = await observe(pending(host("history"), history(agentId, id, sessionId)));
          if (page) {
            // The request ID identifies its turn even on a page superseded during the read.
            if (page.command) commandTurns.add(page.command.turnId);
            // Only a current page describes the active boundary and session.
            if (losses === at) {
              session = page.session;
              pinned = page.command;
            }
          }
          const shown = failureOf(native, turnFailed(), session);
          if (shown) return shown;
        }
        if (!losses && native?.status === "unknown") return native;
        if (proof().boundary && native?.status === "completed") {
          const at = losses;
          // An observer fault in this check says nothing about the session, but
          // it is still the attempt's fault, and the wait must not hide it.
          const refreshed = mapped(gateway.refresh(agentId), observation => {
            const reading = observation?.observer;
            if (reading?.kind === "fault") execution.fault(reading.error);
            return observation;
          });
          const after = await capped(refreshed, Infinity, remaining(), timers, execution.fault, stopping.signal);
          const session = sessionOf(after?.sessionId, sessionId);
          const verified = failureOf(native, turnFailed(), session);
          if (verified) return verified;
          if (session === "same") {
            await checkpoint(true);
            const final = failureOf(native, turnFailed(), session);
            if (final) return final;
            // The deadline dates the evidence, not its verification: only a stop
            // or the used-up budget ends this.
            if (stopped || remaining() <= 0)
              return { status: "unknown", reason: "unconfirmed", detail: "Worker stopped during completion verification; no automatic retry" };
            // A view lost during verification voids the proof read before it; the
            // next poll proves the command's turn and boundary again from history.
            if (losses === at && completes(native, proof().boundary, session))
              return { status: "completed", reason: "completed", detail: "Compaction completed in the same Claude session" };
          }
        }
        // The next check, or the deadline if it comes first; the loop then ends.
        await pause(Math.min(options.pollMs ?? EVIDENCE_POLL_MS, remaining()), timers, stopping.signal);
      }
      return turnFailed() ? TURN_FAILED : UNCONFIRMED;
    } catch (error) {
      // The marker exists, so the outcome is at least unknown; the failure is
      // still the attempt's fault unless it is a wait's own end.
      if (sent) {
        if (!waitEnded(error)) execution.fault(error);
        return turnFailed() ? TURN_FAILED : UNCONFIRMED;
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
      const retirement = preparation && !(sent && stopped) ? preparation.retire(sent) : undefined;
      turn?.release(preparation?.settled());
      // The cleanup wait's own deadline or the stop is expected: the work goes
      // on and a later failure reaches the attempt's owner. Any other failure
      // goes to that owner without changing the outcome.
      const cleanup = async (work: Promise<unknown>) => {
        try { await waitWindow(work, cleanupMs, timers, execution.cleanupFault, stopping.signal); }
        catch (error) {
          if (!waitEnded(error)) execution.cleanupFault(error);
        }
      };
      await waitAll([
        sent && boundaryCheckpointIssued && !proof().boundary && !stopped
          ? cleanup(execution.checkpoint(attemptEvidence())) : undefined,
        retirement && cleanup(retirement),
        subscription && cleanup(Promise.resolve(subscription.release())),
      ]);
      busy.delete(agentId);
    }
  }
  const completions = new Map<string, (event: End) => boolean>();
  return {
    gateway,
    attach(value: Api) { api = value; },
    connected: () => api !== null,
    ended(event: End) { return completions.get(event.agent.id)?.(event) ?? false; },
    stop() {
      stopped = true;
      stopping.abort();
    },
    async providers() {
      const current = requireApi();
      const [{ entries }, { config }] = await waitAll([
        answered(current.providers.snapshot()),
        answered(current.config.get()),
      ]);
      return entries
        .filter((entry) => claudeProvider(config.providers, entry.provider))
        .map((entry) => ({
          id: entry.provider,
          label: entry.label ?? entry.provider,
        }));
    },
  };
}
