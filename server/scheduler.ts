import { randomUUID } from "node:crypto";
import { createLifetime, host, INSPECT_TIMEOUT_MS, local, mapped, pending, readWithin, SEND_DEADLINE_MS, Stopped,
  waitEnded, type Pending, type Timers } from "./deadline";
import type { Settings } from "../shared/settings";
import { knownBlockedReason, knownSkipCause, operationPending, operationRowStatus, SESSION_RESUME_REQUIRED, type Blocked,
  type BlockedReason, type CommandResult, type CompactReason, type CompactResult, type CompactTarget, type Row } from "../shared/rpc";
import { OBSERVER_FAULT, observerFaulted, targetOf, unchanged, unusableObserver, type Gateway, type Job, type Observation, type State, type StateStore,
  type StoredOperation } from "./model";
import { createOperationWorker, leftoverRetirement, recoverOperations, inputFingerprint, mayHaveSent,
  publicOperation, sameActivity, syncJobs } from "./operations";
import { automaticBlock, dueAt, DELIVERY_WINDOW_MS } from "./policy";
import { HISTORY_RETENTION_MS, HISTORY_SWEEP_INTERVAL_MS, pruneOperationHistory, type OperationReceipts } from "./retention";
import { createGroup, failureOf, waitAll } from "./group";
import { createQueue } from "../shared/queue";
import { MINUTE_MS, SECOND_MS } from "../shared/units";
import { conversationSubject, hostUnavailable, SubjectFailure, type Reporter } from "./report";

// A failure is the plugin's own stop, or a conversation's stop inside its subject.
const stopOnly = (failure: unknown): boolean =>
  failure instanceof SubjectFailure ? stopOnly(failure.cause) : failure instanceof Stopped;

// What a collection that met failures ends with: the plugin's own stop when
// that is all it met, else every failure, even beside a stop.
const delivered = (failures: unknown[]): unknown => failures.every(stopOnly) ? new Stopped() : failureOf(failures);
const jobTarget = (job: { sessionId?: string | null; activityKey?: string | null }): CompactTarget =>
  ({ sessionId: job.sessionId ?? null, activityKey: job.activityKey ?? null });
const UNAVAILABLE = "This conversation is unavailable for compaction";
const POLICY_CHANGED = "Automation policy or idle delay changed before dispatch";
const LATE_DURING_INSPECTION = "Delivery window passed during inspection";
const terminal = (job: Job) =>
  ["expired", "skipped", "completed", "failed", "unknown"].includes(job.status);
const pendingOf = (state: State, agentId: string) =>
  state.operations.find(entry => entry.agentId === agentId && operationPending(entry));

// The reservation a tick inspected, so phase C can tell whether it is still
// the same one after host I/O.
type Candidate = Pick<Job, "agentId" | "revision" | "endedAt"> & {
  activityKey: string | null; sessionId: string | null };
type ReservationOutcome = { kind: "expired" | "skipped"; detail: string } |
  { kind: "blocked"; detail: string; reason: BlockedReason } |
  { kind: "reserve"; agent: Observation; config: Settings };
// Readings that say nothing yet about the session: a reservation stays as it is.
const TRANSIENT: readonly BlockedReason[] = ["observer_starting", "observer_unreadable", "observer_fault"];
type Decision = { candidate: Candidate; outcome: ReservationOutcome };

// The periodic pass that fires due reservations and moves pending operations
// on. Its interval adds at most this much to when a due reservation is
// considered, small next to the 30 s margin kept before a cache deadline;
// host reads within the pass can add more. Both intervals are elapsed time,
// so a wall clock stepping back delays neither.
export const TICK_INTERVAL_MS = 10 * SECOND_MS;
// The safety scan lists every agent, which costs the host more than reading the
// conversations already held; once a minute still catches a missed turn end
// long before any reservation is due.
export const FULL_SCAN_INTERVAL_MS = MINUTE_MS;
export type ObservationScope =
  | { kind: "agent"; agentId: string }
  | { kind: "periodic" }
  | { kind: "full" };

// Native activity keys are `${launchId}:${generation}:${revision}`.
function splitActivityKey(key: string) {
  const at = key.lastIndexOf(":");
  return at < 0
    ? { epoch: key, revision: Number.NaN }
    : { epoch: key.slice(0, at), revision: Number(key.slice(at + 1)) };
}

// Observations are read outside the state transaction, so they can commit out of order.
function staleActivity(prior: string | undefined, next: string | undefined) {
  if (!prior || !next) return false;
  const before = splitActivityKey(prior), after = splitActivityKey(next);
  return before.epoch === after.epoch &&
    Number.isFinite(before.revision) && Number.isFinite(after.revision) &&
    after.revision < before.revision;
}

// Apply one finished native turn to the state in memory. Returns whether the
// state changed; the caller decides when to persist it.
function applyObservation(state: State, agent: Observation, endedAt: number) {
  const prior = state.jobs.find((job) => job.agentId === agent.agentId);
  if (
    !agent.eligible ||
    !agent.idle ||
    !agent.revision ||
    Date.parse(agent.revision) > endedAt ||
    // Background notifications start native turns without a new host
    // message, so native activity identifies work when it is available.
    (agent.activityKey
      ? prior?.activityKey === agent.activityKey ||
        staleActivity(prior?.activityKey, agent.activityKey)
      : prior?.revision === agent.revision)
  )
    return false;
  state.jobs = state.jobs.filter((job) => job.agentId !== agent.agentId);
  state.jobs.push({
    agentId: agent.agentId,
    revision: agent.revision,
    endedAt,
    ...(agent.activityKey ? { activityKey: agent.activityKey } : {}),
    ...(agent.sessionId ? { sessionId: agent.sessionId } : {}),
    status: "scheduled",
    detail:
      "Idle delay measured from observed Claude turn end",
  });
  return true;
}

export function createScheduler(options: {
  store: StateStore;
  gateway: Gateway;
  settings: () => Promise<Settings | null>;
  now: () => number;
  reporter: Reporter;
  receipts?: OperationReceipts;
  // Removes launch folders that are no longer needed (the observer's pruneLaunches).
  pruneLaunches?: () => Promise<void>;
  timers: Timers;
}) {
  const { gateway, timers } = options;
  // Bounds and intervals the scheduler computes ahead run on elapsed time.
  const elapsed = () => timers.now();
  // The scheduler's one lifetime, which stop() ends; the worker has its own,
  // which stop() ends with it. Every await of a pass waits on it: state reads
  // and transactions, settings and host reads, readiness checks and receipt
  // work, and that I/O starts only while it lasts. Every side effect goes
  // through one owner that does nothing once it has ended: state writes
  // (`store`), receipt removals and sweeps (`receipts`), and submissions to the
  // worker, whose own lifetime ends with this one. Every report names what it
  // concerns. Reports are not fenced: a failure of work issued before the stop
  // still reaches the reporter.
  const report = (subject: string, error: unknown) =>
    options.reporter.report(subject, error);
  const reportAs = (subject: string) => (error: unknown) => report(subject, error);
  // An observation's observer reading is the scheduler's to report as soon as
  // the raw read lands, even after a bounded wait on it ended.
  const intake = (observation: Pending<Observation | null>): Pending<Observation | null> =>
    mapped(observation, agent => {
      if (agent?.observer?.kind === "fault")
        report(conversationSubject(agent.agentId), agent.observer.error);
      return agent;
    });
  const lifetime = createLifetime(timers, reportAs("scheduler"));
  const { live, wait, begin, read, watch, window } = lifetime;
  // Every write passes through syncJobs, the only writer of jobs' attempt fields.
  // A stopped scheduler cannot write: it would put back state that a newer
  // instance has replaced since this one read it. A write in progress is not
  // cut short: its transaction holds the queue until the write itself ends, so
  // the next writer waits for it, while the transaction's caller stops waiting.
  const store: StateStore = {
    read: () => wait(begin(() => options.store.read()), error => report("state", error)),
    write: async state => {
      if (!live()) throw new Stopped();
      await options.store.write(syncJobs(state));
    },
  };
  const settings = async () => {
    return watch(pending(local("settings"), begin(() => options.settings())), INSPECT_TIMEOUT_MS,
      error => report("settings", error));
  };
  // A rejection that arrives after the read's bound is reported under the
  // conversation it concerns.
  const refresh = (id: string) => {
    const subject = conversationSubject(id);
    return watch(intake(read(() => gateway.refresh(id))), INSPECT_TIMEOUT_MS,
      error => report(subject, error));
  };
  const now = options.now;
  const receiptFiles = options.receipts;
  const receipts: OperationReceipts | undefined = receiptFiles && {
    remove: (agentId, operationId) => wait(begin(() => receiptFiles.remove(agentId, operationId)),
      reportAs("cleanup")),
    sweep: (retained, cutoff) => wait(begin(() => receiptFiles.sweep(retained, cutoff)), reportAs("cleanup")),
  };
  const queue = createQueue();
  // The history sweep's next run, in elapsed time: a wall-clock step moves it
  // neither way.
  let nextCleanupAt = -Infinity;
  // Launch pruning has its own hourly clock in elapsed time: it runs outside
  // the state queue, and a failure is reported without bringing the next
  // pruning forward.
  let nextLaunchPruneAt = -Infinity;
  const pruneLaunches = async () => {
    const prune = options.pruneLaunches;
    if (!prune) return;
    const at = elapsed();
    if (at < nextLaunchPruneAt) return;
    nextLaunchPruneAt = at + HISTORY_SWEEP_INTERVAL_MS;
    await wait(begin(() => prune()), reportAs("launch pruning"));
  };
  // The state queue. A transaction's caller waits on the lifetime, so one
  // queued behind a held transaction ends at once on stop; the queue itself
  // follows the transaction, whose reads and writes then refuse.
  const serialize = <T>(fn: () => Promise<T>): Promise<T> => wait(queue.run(fn));
  // A request's own state read, waited on for at most one read's bound: the
  // reads a status or list request combines each end within it, so the request
  // fails within it too. The read itself still holds the queue until it ends.
  const readState = async () => {
    return watch(pending(local("state"), queue.run(() => store.read())), INSPECT_TIMEOUT_MS,
      error => report("state", error));
  };
  let nextFullScanAt = -Infinity;
  // Reads run outside the state transaction, so order observations by when they
  // were read: the newest read wins per conversation. A restart clears this
  // because no read survives one.
  let reads = 0;
  const latestRead = new Map<string, number>();
  const freshRead = (agentId: string, seq?: number) => {
    if (seq === undefined) return true;
    if (seq < (latestRead.get(agentId) ?? 0)) return false;
    latestRead.set(agentId, seq);
    return true;
  };
  // A successful read fences older reads of the same conversation even when it
  // saw no finished reply.
  const fence = (agentId: string, seq: number) => {
    if (seq > (latestRead.get(agentId) ?? 0)) latestRead.set(agentId, seq);
  };
  // What a pass's own failures are logged under.
  const OBSERVATION = "observation";
  type Plan = { full: boolean; attention: boolean; agentIds: Set<string> };
  const newPlan = (): Plan => ({ full: false, attention: false, agentIds: new Set() });
  type Flight = { group: ReturnType<typeof createGroup>; startedAt: number };
  let flight: Flight | null = null;
  let queuedPass: { plan: Plan; promise: Promise<void> } | null = null;
  const observedTurns = (entries: ReadonlyArray<{ agent: Observation; endedAt: number; seq?: number }>) =>
    serialize(async () => {
      const state = await store.read();
      let changed = false;
      for (const { agent, endedAt, seq } of entries) {
        if (!freshRead(agent.agentId, seq)) continue;
        if (applyObservation(state, agent, endedAt)) changed = true;
      }
      if (changed) await store.write(state);
    });
  function planFor(scope: ObservationScope): Plan {
    const plan = newPlan();
    if (scope.kind === "agent") plan.agentIds.add(scope.agentId);
    else {
      // How long since the last full scan is elapsed time, so a wall clock
      // stepping back does not delay the next one.
      const at = elapsed();
      if (scope.kind === "full" || at >= nextFullScanAt) {
        plan.full = true;
        nextFullScanAt = at + FULL_SCAN_INTERVAL_MS;
      } else plan.attention = true;
    }
    return plan;
  }
  const mergePlan = (target: Plan, source: Plan) => {
    target.full ||= source.full;
    target.attention ||= source.attention;
    for (const id of source.agentIds) target.agentIds.add(id);
  };
  // The observations a listing hands over, collected for the observation pass
  // and the Settings list alike. Each read is waited on within the bound its
  // user gives (`boundOf`, asked at handover). A failure met before the
  // collection completes is delivered with it, under the work it belongs to; one
  // that arrives later, even of a read handed over after completion, is reported
  // as it arrives.
  function collector(boundOf: () => number, listingSubject: string) {
    const reads: Promise<Observation | null>[] = [];
    const failures: unknown[] = [];
    let completed = false;
    const fail = (subject: string, error: unknown) => {
      if (completed) report(subject, error);
      else failures.push(new SubjectFailure(subject, error));
    };
    // The listing's own failure is no conversation's: while collected it stays
    // itself, and once late it is logged under the listing.
    const failListing = (error: unknown) => {
      if (completed) report(listingSubject, error);
      else failures.push(error);
    };
    return {
      observe(agentId: string, observation: Pending<Observation | null>) {
        const subject = conversationSubject(agentId);
        reads.push(readWithin(intake(observation), boundOf(), timers, error => fail(subject, error), lifetime.signal)
          .catch((error: unknown) => { fail(subject, error); return null; }));
      },
      // Whether the listing itself completed.
      async listing(work: Promise<void>) {
        try {
          await watch(pending(host("list"), work), boundOf(), failListing);
          return true;
        } catch (error) {
          failListing(error);
          return false;
        }
      },
      // Once every read handed over so far has ended: what was read, and every
      // failure met meanwhile.
      async complete() {
        const agents = (await waitAll(reads)).filter((agent): agent is Observation => agent !== null);
        completed = true;
        return { agents, failures: failures.splice(0) };
      },
    };
  }
  async function runPlan(plan: Plan, group: ReturnType<typeof createGroup>) {
    const seq = ++reads;
    // Each conversation's read is bounded on its own, so one conversation's
    // timeout does not hide another's result.
    const collection = collector(() => INSPECT_TIMEOUT_MS, OBSERVATION);
    // Each observation is handled at handover: its bounded wait keeps the raw
    // read in the group until it ends, and its failure joins this pass.
    const observe = (agentId: string, observation: Pending<Observation | null>) =>
      collection.observe(agentId, { result: group.track(observation.result), step: observation.step });
    let listed = true;
    if (plan.full) {
      // A listing page that fails or times out records nothing of this scan, but
      // observations it already handed over still deliver their failures.
      listed = await collection.listing(group.track(begin(() => gateway.list((agentId, observation) => observe(agentId, observation)))));
    } else {
      const ids = new Set(plan.agentIds);
      if (plan.attention) {
        // Read-only, outside serialize: a slow read must not delay a tick.
        const state = await store.read();
        for (const job of state.jobs)
          if (!terminal(job)) ids.add(job.agentId);
        for (const operation of state.operations)
          if (operationPending(operation)) ids.add(operation.agentId);
      }
      if (ids.size === 0) return;
      // Paseo cannot list agents by ID, so conversations that need attention
      // are read one by one instead of paging the whole directory.
      for (const id of ids) observe(id, read(() => gateway.refresh(id)));
    }
    const { agents, failures } = await collection.complete();
    // What the reads met is logged before the save, which a stuck disk can hold
    // for as long as it is stuck. The pass itself fails only with its own state
    // work.
    for (const failure of failures) report(OBSERVATION, failure);
    // Only a successful listing records anything.
    if (!listed) return;
    for (const agent of agents) fence(agent.agentId, seq);
    const entries = agents.flatMap(agent =>
      agent.activityKey && agent.observedEndedAt != null
        ? [{ agent, endedAt: agent.observedEndedAt, seq }] : []);
    if (entries.length) await observedTurns(entries);
  }
  // One pass holds the conversation reads it started, and any raw host work
  // they left behind, until it ends or a full scan interval of elapsed time
  // passes, so a wall clock stepping back does not hold the next pass.
  function start(plan: Plan): Promise<void> {
    const group = createGroup();
    flight = { group, startedAt: elapsed() };
    return group.track(runPlan(plan, group));
  }
  const flying = () =>
    flight !== null && live() && flight.group.busy() &&
    elapsed() < flight.startedAt + FULL_SCAN_INTERVAL_MS;
  async function landed(last: Flight) {
    try {
      await window(last.group.idle(), last.startedAt + FULL_SCAN_INTERVAL_MS - elapsed());
    } catch (error) {
      // The bound's own end is the expected end of the hold; anything else is a
      // defect of the pass.
      if (!waitEnded(error)) throw error;
    }
  }
  const observe = (scope: ObservationScope): Promise<void> => {
    const plan = planFor(scope);
    if (queuedPass) { mergePlan(queuedPass.plan, plan); return queuedPass.promise; }
    const last = flying() ? flight : null;
    if (!last) return start(plan);
    // The entry exists before the async body can read its plan after the wait.
    const entry: { plan: Plan; promise: Promise<void> } = { plan, promise: Promise.resolve() };
    entry.promise = (async () => {
      // Whatever ends the hold, the next call starts or queues a pass of its own.
      try { await landed(last); }
      finally { queuedPass = null; }
      await start(entry.plan);
    })();
    queuedPass = entry;
    return entry.promise;
  };
  const due = (job: Job, config: Settings) => dueAt(job.endedAt, config);
  // A conversation read at another revision than the one a command names no
  // longer has that reservation: skip and undo skip both refuse it as
  // `reservation_changed`. One that could not be read is not evidence of change.
  const readElsewhere = (agent: Observation | null, revision: string) =>
    agent !== null && agent.revision !== revision;
  // Only the user's own skip keeps an undo window (`skip`): a skip caused by a
  // change drops it, so the window alone says the skip can be reversed.
  function reversibleSkip(
    job: Job | undefined,
    agent: Observation,
    config: Settings | null
  ) {
    return config && job?.status === "skipped" && job.skip &&
      job.attemptedAt === undefined && agent.eligible && agent.idle &&
      job.revision === agent.revision && job.skip.sessionId === agent.sessionId &&
      job.activityKey === agent.activityKey &&
      job.skip.dueAt === due(job, config) && job.skip.dueAt > now()
      ? job.skip : null;
  }
  async function recover() {
    const state = await store.read();
    // A stop ends recovery; the host not answering means the settings are not
    // ready; any other failure, a local settings timeout included, is reported
    // once and recovery goes on without them.
    let config: Settings | null;
    try {
      config = await settings();
    } catch (error) {
      if (error instanceof Stopped) throw error;
      if (hostUnavailable(error)) config = null;
      else {
        report("recovery", error);
        config = null;
      }
    }
    const at = now();
    recoverOperations(state, at);
    for (const job of state.jobs) {
      if (config && !terminal(job) && job.status !== "running" && at >= due(job, config)) {
        job.status = "expired";
        job.detail =
          "Reservation elapsed while plugin was stopped; waiting for new conversation activity";
      }
    }
    await store.write(state);
    await cleanup();
    // History cleanup may have pruned operations and saved a newer state; a
    // leftover request is decided against what is retained after it.
    return store.read();
  }
  async function cleanup() {
    if (!receipts) return;
    const sweepAt = elapsed();
    if (sweepAt < nextCleanupAt) return;
    // Retention is measured on the wall clock, which the stored times use.
    const at = now();
    const failures: unknown[] = [];
    try {
      const state = await store.read();
      const result = await pruneOperationHistory(state, at, receipts);
      // A history save that fails still delivers the removals already collected.
      failures.push(...result.failed);
      if (result.changed) await store.write(state);
      // Only sweep orphans after the authoritative state commit succeeds.
      await receipts.sweep(state.operations, at - HISTORY_RETENTION_MS);
      nextCleanupAt = result.backlog ? -Infinity : sweepAt + HISTORY_SWEEP_INTERVAL_MS;
    } catch (error) { failures.push(error); }
    // One pass's failures are one report; a thrown failure above leaves the
    // next pass due, so the removals it could not save are retried.
    if (failures.length) report("cleanup", failureOf(failures));
  }
  // The worker bounds its own reads on its own lifetime, so it reads the
  // settings directly rather than through the scheduler's bound.
  const worker = createOperationWorker({ store, gateway, settings: options.settings, now, reporter: options.reporter, timers,
    // A transaction that changes nothing writes nothing.
    update: change => serialize(async () => {
      const state = await store.read(), before = JSON.stringify(state);
      const result = change(state);
      if (JSON.stringify(state) !== before) await store.write(state);
      return result;
    }),
  });
  // Launch pruning keeps its own schedule, so it starts beside recovery
  // rather than after the history cleanup recovery runs.
  pruneLaunches().catch(reportAs("launch pruning"));
  // Retire requests an earlier instance left prepared, decided against the
  // operations the startup transaction just saved. It runs outside the state
  // queue and does not hold `ready`: a request file held at the file system
  // must not hold every later state change, and a stop ends the wait. It may
  // run alongside the worker's first pass, which is safe because the observer
  // leaves this instance's own preparations alone and serializes every write of
  // a request file. Each failure is reported on its own.
  const ready = serialize(recover).then(state => {
    const recoverPrepared = gateway.recover;
    if (!recoverPrepared) return;
    const recovery = reportAs("recovery");
    wait(begin(() => recoverPrepared(
      request => leftoverRetirement(request, state.operations.find(operation => operation.id === request.id)))),
    recovery).catch(recovery);
  });

  async function view(
    agent: Observation,
    state: State,
    config: Settings | null
  ): Promise<Row> {
    const job = state.jobs.find((job) => job.agentId === agent.agentId);
    const operations = state.operations.filter(operation => operation.agentId === agent.agentId);
    const latestOperation = operations.at(-1) ?? null;
    const activeOperation = operations.find(operationPending) ?? null;
    // The observer's own read failed; a status row says so unless a compaction
    // is running, which keeps its own explanation.
    const observerFault = observerFaulted(agent.observer);
    const enabled = !state.disabled.includes(agent.agentId);
    let status: Row["status"] = "blocked";
    let detail = "Waiting for an observed ordinary turn to finish";
    let reason: BlockedReason | undefined = "waiting_for_turn";
    const block = (blocked: Blocked) => { status = "blocked"; detail = blocked.detail; reason = blocked.reason; };
    if (
      job &&
      (job.revision === agent.revision ||
        terminal(job) ||
        job.status === "running")
    ) {
      status = job.status;
      detail = job.detail;
      reason = knownBlockedReason(job.blockedReason);
    }
    if (
      status === "scheduled" ||
      status === "blocked" ||
      status === "disabled" ||
      status === "busy" ||
      (observerFault && !activeOperation &&
        (status === "expired" || status === "skipped" || status === "completed"))
    ) {
      if (!config) {
        block({ reason: "settings_unreadable", detail: "Settings unreadable" });
      } else if (observerFault) {
        block(OBSERVER_FAULT);
      } else if (agent.tokens === null) {
        block({ reason: "context_usage_unknown", detail: "Context usage unknown; no compaction will be sent" });
      } else if (
        !config.enabled ||
        !enabled ||
        config.disabledProviders.includes(agent.provider)
      ) {
        status = "disabled";
        detail = "Automation off";
      } else if (!agent.idle) {
        status = "busy";
        detail = "Session running or waiting for permission";
      } else if (agent.resumeRequired) {
        block({ reason: "resume_required", detail: SESSION_RESUME_REQUIRED });
      } else if (gateway.readiness) {
        // The observation already holds what was read, so this reads nothing.
        const blocked = gateway.readiness(agent, job && config ? due(job, config) : undefined);
        if (blocked) block(blocked);
      }
    }
    if (!agent.idle && status !== "running") {
      status = "busy";
      detail = "Session running or waiting for permission";
    }
    if (activeOperation) {
      status = "running";
      detail = "Waiting for completed compaction boundary";
    }
    const skipped = activeOperation ? null : reversibleSkip(job, agent, config);
    if (status === 'scheduled' && agent.cache) {
      const { ttlMinutes, source } = agent.cache;
      detail += `; ${ttlMinutes}-minute cache ${source === 'default' ? 'assumed (TTL unavailable)' : `from ${source}`}`;
    }
    // The row carries what the screen shows. The observer's reading stays on
    // the server: a fault in it can hold a file system error and its path.
    const skipCause = status === "skipped"
      ? knownSkipCause(job?.skipCause) ?? (job?.skip ? "user" : undefined)
      : undefined;
    const shown: Observation = { ...agent };
    delete shown.observer;
    return {
      ...shown,
      enabled,
      target: targetOf(agent),
      activeOperation: activeOperation ? publicOperation(activeOperation) : null,
      latestOperation: latestOperation ? publicOperation(latestOperation) : null,
      undoSkip: skipped ? { id: skipped.id, dueAt: skipped.dueAt } : null,
      dueAt:
        !activeOperation && job &&
        config &&
        job.revision === agent.revision &&
        !terminal(job) &&
        job.status !== "running"
          ? due(job, config)
          : null,
      status,
      detail,
      ...(status === "blocked" && reason ? { blockedReason: reason } : {}),
      ...(skipCause ? { skipCause } : {}),
      operationId: activeOperation?.id ?? job?.operationId ?? null,
    };
  }

  async function reserve(job: Job, state: State, operation: StoredOperation) {
    job.operationId = operation.id;
    state.operations.push(operation);
    await store.write(state);
  }
  function newOperation(job: Job, agent: Observation, kind: "manual" | "automatic", at: number,
    options: { id?: string; fingerprint?: string | null; deliveryExpiresAt?: number } = {}): StoredOperation {
    const { id = randomUUID(), fingerprint = null, deliveryExpiresAt } = options;
    // The delivery window limits when sending may start, not how long it is observed.
    const deadline = at + SEND_DEADLINE_MS[kind];
    return { id, agentId: job.agentId, revision: job.revision, kind,
      target: targetOf(agent),
      inputFingerprint: fingerprint, state: "requested", createdAt: at, updatedAt: at, result: null,
      sendBy: deliveryExpiresAt === undefined ? deadline : Math.min(deadline, deliveryExpiresAt),
      ...(deliveryExpiresAt === undefined ? {} : { deliveryExpiresAt }),
      reservationEndedAt: job.endedAt, attempt: 0 };
  }
  // Automatic reservations are per conversation. A candidate's host reads run
  // outside the state queue; as soon as they finish, its decision is re-checked
  // and saved in its own transaction, and its send starts without waiting for
  // other conversations. `inspecting` lets a later tick leave those in flight
  // alone while it handles every other due conversation.
  const inspecting = new Set<string>();
  // The parts of a tick each report their own failure when it is met: the work
  // beside them, or a save of it on a stuck disk, can last long after it.
  const reconciled = (connected: boolean) => worker.reconcile(connected).catch(reportAs("tick"));
  async function reserveDue(connected: boolean): Promise<void> {
    // Unreadable settings keep every reservation for the next tick.
    const config = await settings();
    if (!config) return;
    // The helpers below close over the narrowed value; keep it explicit.
    const phaseConfig = config;
    // One policy call for every phase; `now` is read at the decision.
    const policy = (input: { agentId: string; endedAt: number; settings: Settings;
      disabled: readonly string[]; agent?: Observation }, at = now()) => automaticBlock({ ...input, now: at });
    // Phase A: read state under the queue and apply the timing policy. A
    // conversation already being inspected by an earlier tick is left alone.
    const { candidates, disabled } = await serialize(async () => {
      const state = await store.read();
      let changed = false;
      const candidates: Candidate[] = [];
      for (const job of [...state.jobs].sort(
        (a, b) => a.endedAt - b.endedAt
      )) {
        if (inspecting.has(job.agentId)) continue;
        if (terminal(job) || job.status === "running") continue;
        // Only this conversation's own pending operation holds its reservation.
        if (pendingOf(state, job.agentId)) continue;
        const timing = policy({ agentId: job.agentId, endedAt: job.endedAt,
          settings: config, disabled: state.disabled });
        if (timing === "late") {
          job.status = "expired";
          job.detail = "Delivery window passed; no replay after sleep";
          changed = true;
          continue;
        }
        if (timing || !connected) continue;
        candidates.push({ agentId: job.agentId, revision: job.revision, endedAt: job.endedAt,
          activityKey: job.activityKey ?? null, sessionId: job.sessionId ?? null });
      }
      if (changed) await store.write(state);
      // Another tick must not start inspecting these again while this one owns them.
      for (const candidate of candidates) inspecting.add(candidate.agentId);
      return { candidates, disabled: state.disabled };
    });
    // Phase B: inspect the candidates concurrently and in isolation. A thrown
    // error leaves only that conversation's reservation untouched.
    async function inspect(candidate: Candidate): Promise<Decision | null> {
      const agent = await refresh(candidate.agentId);
      // An unreadable observer is not a changed session: keep the reservation.
      if (unusableObserver(agent?.observer)) return null;
      const phaseBlock = agent
        ? policy({ agentId: candidate.agentId, endedAt: candidate.endedAt,
          settings: phaseConfig, disabled, agent })
        : null;
      // A conversation switch that went off holds the reservation: no decision.
      if (phaseBlock === "off") return null;
      if (
        !agent ||
        !unchanged({ revision: candidate.revision, target: jobTarget(candidate) }, agent) ||
        phaseBlock === "ineligible"
      ) {
        return { candidate, outcome: { kind: "skipped",
          detail: "Session changed or no longer eligible" } };
      }
      if (agent.resumeRequired) {
        return { candidate, outcome: { kind: "blocked", reason: "resume_required", detail: SESSION_RESUME_REQUIRED } };
      }
      const blocked = gateway.readiness ? gateway.readiness(agent, dueAt(candidate.endedAt, phaseConfig)) : null;
      // Like an unreadable observation above: not a change, so keep the reservation.
      if (blocked && TRANSIENT.includes(blocked.reason)) return null;
      if (blocked) return { candidate, outcome: { kind: "blocked", ...blocked } };
      // Settings can change while native observation/host refresh awaits I/O.
      // Unreadable settings are not a change either: keep the reservation.
      const latest = await settings();
      if (!latest) return null;
      const block = policy({ agentId: candidate.agentId, endedAt: candidate.endedAt,
        settings: latest, disabled, agent });
      if (block === "late") {
        return { candidate, outcome: { kind: "expired", detail: LATE_DURING_INSPECTION } };
      }
      // A switch turned off after inspection holds the reservation: no decision.
      if (block === "off") return null;
      if (block) {
        return { candidate, outcome: { kind: "blocked", reason: "policy_changed", detail: POLICY_CHANGED } };
      }
      return { candidate, outcome: { kind: "reserve", agent, config: latest } };
    }
    // Phase C: re-check and apply this one decision to fresh state. Each
    // conversation writes in its own transaction, so it never waits for another
    // conversation's inspection or commit.
    async function apply(decision: Decision): Promise<boolean> {
      return serialize(async () => {
        const state = await store.read();
        const at = now();
        const { candidate, outcome } = decision;
        const job = state.jobs.find(entry => entry.agentId === candidate.agentId);
        if (!job || terminal(job) || job.status === "running") return false;
        if (job.revision !== candidate.revision || job.endedAt !== candidate.endedAt ||
            (job.activityKey ?? null) !== candidate.activityKey ||
            (job.sessionId ?? null) !== candidate.sessionId) return false;
        let changed = false;
        let reserved = false;
        if (outcome.kind !== "reserve") {
          job.status = outcome.kind;
          job.detail = outcome.detail;
          if (outcome.kind === "blocked") job.blockedReason = outcome.reason;
          else delete job.blockedReason;
          if (outcome.kind === "skipped") job.skipCause = "changed";
          else delete job.skipCause;
          changed = true;
        } else if (!pendingOf(state, job.agentId)) {
          // A toggle or a closed delivery window during inspection wins.
          const block = policy({ agentId: job.agentId, endedAt: job.endedAt,
            settings: outcome.config, disabled: state.disabled, agent: outcome.agent }, at);
          // A switch that is off holds the reservation, so it writes nothing here.
          if (block && block !== "off") {
            job.status = block === "late" ? "expired" : "blocked";
            job.detail = block === "late" ? LATE_DURING_INSPECTION : POLICY_CHANGED;
            if (block === "late") delete job.blockedReason;
            else job.blockedReason = "policy_changed";
            changed = true;
          } else if (!block) {
            // Automatic work never repeats an activity, even one whose attempt sent nothing.
            const attempted = state.operations.find(entry => sameActivity(entry, outcome.agent));
            if (attempted) {
              job.operationId = attempted.id;
              changed = true;
            } else {
              const operation = newOperation(job, outcome.agent, "automatic", at, {
                deliveryExpiresAt: dueAt(job.endedAt, outcome.config) + DELIVERY_WINDOW_MS });
              job.operationId = operation.id;
              state.operations.push(operation);
              changed = true;
              reserved = true;
            }
          }
        }
        if (changed) await store.write(state);
        return reserved;
      });
    }
    await waitAll(candidates.map(async (candidate) => {
      const subject = conversationSubject(candidate.agentId);
      let reserved = false;
      try {
        const decision = await inspect(candidate);
        if (decision) reserved = await apply(decision);
      } catch (error) {
        report(subject, error);
      } finally {
        inspecting.delete(candidate.agentId);
      }
      // A reservation starts its own worker pass at once, without waiting for
      // another conversation's inspection to finish.
      if (reserved) await reconciled(connected);
    }));
  }
  const existingResult = (operation: StoredOperation) => ({
    status: operationRowStatus(operation), detail: operation.result?.message ?? "Compaction requested",
    operationId: operation.id, operation: publicOperation(operation), code: "existing" as const,
  });
  // Conversation controls remain available below the automatic token threshold.
  // Only the state read is queued: host reads and readiness checks run outside
  // the queue so one slow conversation cannot delay another's state changes.
  // A status read also records the reply it sees, in its own transaction.
  async function session(agentId: string) {
    const seq = ++reads;
    const [state, config, agent] = await waitAll([
      readState(),
      settings(),
      refresh(agentId),
    ]);
    if (agent) fence(agentId, seq);
    let recorded = false;
    if (agent?.activityKey && agent.observedEndedAt != null) {
      await observedTurns([{ agent, endedAt: agent.observedEndedAt, seq }]);
      recorded = true;
    }
    const current = recorded ? await serialize(() => store.read()) : state;
    return rowOf(agent, current, config);
  }
  // The row a screen shows for a conversation: none for one that cannot be
  // read or is not eligible.
  const rowOf = (agent: Observation | null, state: State, config: Settings | null) =>
    agent?.eligible ? view(agent, state, config) : null;

  return {
    ready,
    reconcile: worker.reconcile,
    idle: worker.idle,
    stop() {
      lifetime.end();
      worker.stop();
    },
    // Hooks are queued, but the gateway marks own turns synchronously before calling this.
    observedTurns,
    observedTurn: (agent: Observation, endedAt = now()) => observedTurns([{ agent, endedAt }]),
    observe,
    // Mark an old reservation unusable as soon as unrelated work starts or permission changes.
    invalidate: (agentId: string) =>
      serialize(async () => {
        const state = await store.read();
        const job = state.jobs.find((job) => job.agentId === agentId);
        if (job && ((job.status === "skipped" && job.skip) ||
            (!terminal(job) && job.status !== "running"))) {
          job.status = "skipped";
          job.detail = "Activity or session state changed";
          job.skipCause = "changed";
          delete job.skip;
          await store.write(state);
        }
      }),
    session,
    list: async () => {
      // The listing and every observation it hands over share one deadline,
      // so a page that answers late cannot extend the list.
      const deadline = elapsed() + INSPECT_TIMEOUT_MS;
      const collection = collector(() => deadline - elapsed(), "list");
      const collected = (async () => {
        await collection.listing(begin(() => gateway.list((agentId, observation) => collection.observe(agentId, observation))));
        const { agents, failures } = await collection.complete();
        // The list fails with its conversations' causes, which the caller logs.
        if (failures.length) throw delivered(failures);
        return agents;
      })();
      const [state, config, agents] = await waitAll([readState(), settings(), collected]);
      return waitAll(
        agents
          .filter(
            (agent) =>
              agent.eligible &&
              (agent.tokens === null ||
                !config ||
                agent.tokens >= config.threshold)
          )
          .map((agent) => view(agent, state, config))
      );
    },
    toggle: async (agentId: string, enabled: boolean): Promise<CommandResult> => {
      await serialize(async () => {
        const state = await store.read();
        state.disabled = state.disabled.filter((id) => id !== agentId);
        if (!enabled) state.disabled.push(agentId);
        await store.write(state);
      });
      return { changed: true as const, row: await session(agentId) };
    },
    skip: async (agentId: string, revision: string): Promise<CommandResult> => {
      const [agent, config] = await waitAll([
        refresh(agentId).catch((error: unknown) => {
          if (stopOnly(error)) throw error;
          report(conversationSubject(agentId), error);
          return null;
        }),
        settings().catch((error: unknown) => {
          if (stopOnly(error)) throw error;
          report("settings", error);
          return null;
        }),
      ]);
      return serialize(async () => {
        const state = await store.read();
        const job = state.jobs.find(
          (job) => job.agentId === agentId && job.revision === revision
        );
        if (!job || terminal(job) || job.status === "running" || readElsewhere(agent, revision))
          return { changed: false as const, refusal: "reservation_changed" as const,
            row: await rowOf(agent, state, config) };
        job.status = "skipped";
        job.detail = "This reservation skipped; session policy unchanged";
        job.skipCause = "user";
        if (config && agent?.eligible && agent.idle &&
            agent.revision === revision && agent.sessionId &&
            job.attemptedAt === undefined && due(job, config) > now()) {
          job.skip = { id: randomUUID(), dueAt: due(job, config), sessionId: agent.sessionId };
        } else delete job.skip;
        await store.write(state);
        return { changed: true as const,
          row: await rowOf(agent, state, config) };
      });
    },
    undoSkip: async (agentId: string, revision: string, skipId: string): Promise<CommandResult> => {
      const [config, agent] = await waitAll([settings(), refresh(agentId)]);
      return serialize(async () => {
        const state = await store.read();
        const job = state.jobs.find(entry => entry.agentId === agentId);
        if (!job || job.revision !== revision || job.skip?.id !== skipId || readElsewhere(agent, revision))
          return { changed: false as const, refusal: "reservation_changed" as const,
            row: await rowOf(agent, state, config) };
        if (!agent || !reversibleSkip(job, agent, config))
          return { changed: false as const, refusal: "undo_expired" as const,
            row: await rowOf(agent, state, config) };
        job.status = "scheduled";
        job.detail = "Skip undone; original reservation time preserved";
        delete job.skip;
        delete job.skipCause;
        await store.write(state);
        return { changed: true as const,
          row: await rowOf(agent, state, config) };
      });
    },
    operation: (operationId: string) => serialize(async () => {
      const operation = (await store.read()).operations.find(entry => entry.id === operationId);
      return operation ? publicOperation(operation) : null;
    }),
    compactNow: async (agentId: string, revision: string, operationId: string = randomUUID(),
      target?: CompactTarget): Promise<CompactResult> => {
      const fingerprint = inputFingerprint(agentId, revision, target);
      // Answers that depend only on stored state. Both phases check them: a
      // request may be saved while this one runs its external reads.
      const storedAnswer = (state: State) => {
        const prior = state.operations.find(entry => entry.id === operationId);
        if (prior) return prior.inputFingerprint === fingerprint
          ? existingResult(prior)
          : { status: "blocked" as const, detail: "Operation ID was already used with different input",
              operationId: null, operation: null, code: "idempotency_conflict" as const };
        const existing = pendingOf(state, agentId);
        return existing ? existingResult(existing) : null;
      };
      const early = await serialize(async () => storedAnswer(await store.read()));
      if (early) return early;
      // Host and observer reads stay outside the state queue: one conversation's
      // slow inspection must not delay another conversation's state changes.
      const [config, agent] = await waitAll([settings(), refresh(agentId)]);
      type CompactAnswer = NonNullable<ReturnType<typeof storedAnswer>> |
        { status: "blocked"; detail: string; reason: CompactReason; operationId: null; operation: null; code: "blocked" } |
        { status: Job["status"]; detail: string; operationId: string | null;
          operation: null; code: "existing" };
      // A blocked answer names its reason and its detail together, one object
      // per condition.
      const blockedAnswer = (answer: { reason: CompactReason; detail: string }): CompactAnswer =>
        ({ status: "blocked" as const, operationId: null, operation: null, code: "blocked" as const, ...answer });
      const prepared = await serialize(async (): Promise<
        { result: CompactAnswer } | { job: Job; agent: Observation; operation: StoredOperation }
      > => {
        const state = await store.read();
        const answered = storedAnswer(state);
        if (answered) return { result: answered };
        // First, which activity the request is about: without it nothing can be answered.
        if (!agent) return { result: blockedAnswer({ reason: "conversation_unavailable", detail: UNAVAILABLE }) };
        const unidentified = agent.observer?.kind === "torn"
          ? { reason: "observer_unreadable" as const, detail: "Claude observer status unavailable. Try again" }
          : agent.observer?.kind === "fault"
          ? { reason: "observer_fault" as const, detail: "Claude observer status unavailable. Try again" }
          : agent.revision !== revision
          ? { reason: "conversation_changed" as const, detail: "The conversation changed. Refresh and try again" }
          : target && !unchanged({ revision, target }, agent)
          ? { reason: "conversation_changed" as const, detail: "The conversation session or activity changed. Refresh and try again" }
          : null;
        if (unidentified) return { result: blockedAnswer(unidentified) };
        // Then what already happened to that activity. History sends nothing, so
        // it is answered whatever the live state, such as a session that must
        // resume first. An explicit request repeats only work that sent nothing.
        const attempted = state.operations.find(entry => sameActivity(entry, agent) && mayHaveSent(entry));
        if (attempted) return { result: existingResult(attempted) };
        let job = state.jobs.find((job) => job.agentId === agentId);
        // After its history expires, the job's attemptedAt still guards the activity.
        if (
          job?.attemptedAt !== undefined &&
          !state.operations.some(entry => entry.id === job?.operationId) &&
          sameActivity({ agentId: job.agentId, revision: job.revision, target: jobTarget(job) }, agent)
        ) {
          return { result: { status: job.status, detail: job.detail,
            operationId: job.operationId ?? null, operation: null, code: "existing" as const } };
        }
        // Last, whether sending may start now. An explicit request is independent
        // of automation switches, like the threshold.
        const refused = !config
          ? { reason: "settings_unreadable" as const, detail: "Compact settings could not be read" }
          : !agent.eligible
          ? { reason: "conversation_unavailable" as const, detail: UNAVAILABLE }
          : agent.resumeRequired
          ? { reason: "resume_required" as const, detail: SESSION_RESUME_REQUIRED }
          : !agent.idle
          ? { reason: "conversation_busy" as const, detail: "The conversation is busy. Wait until it finishes" }
          : null;
        if (refused) return { result: blockedAnswer(refused) };
        const at = now();
        job = {
          agentId,
          revision,
          endedAt: at,
          operationId,
          status: "scheduled",
          detail: "Explicit manual request",
          ...(agent.activityKey ? { activityKey: agent.activityKey } : {}),
          ...(agent.sessionId ? { sessionId: agent.sessionId } : {}),
        };
        state.jobs = [
          ...state.jobs.filter((entry) => entry.agentId !== agentId),
          job,
        ];
        const operation = newOperation(job, agent, "manual", at, { id: operationId, fingerprint });
        await reserve(job, state, operation);
        return { job, agent, operation };
      });
      if ("result" in prepared) return prepared.result;
      // Paseo plugin RPCs have a shorter deadline than a real Claude
      // compaction can take. Persist running before acknowledging the request,
      // then let the existing session polling observe the final outcome.
      worker.reconcile().catch(reportAs("operations"));
      return {
        status: "running" as const,
        detail: "Compaction requested; waiting for completed compaction boundary",
        operationId: prepared.operation.id,
        operation: publicOperation(prepared.operation), code: "accepted" as const,
      };
    },
    // A tick starts reconciliation, then inspects and reserves without waiting
    // for other work. It waits only for the runs it started, so `await tick()`
    // still means "sent". Automatic reservations are per conversation: another
    // conversation's pending operation is irrelevant, and every due reservation
    // of every conversation is handled in the same tick.
    tick: async (connected = true) => {
      // Launch pruning keeps its own schedule beside the history cleanup; its
      // failure is reported under its own subject, so it is never unhandled.
      const pruning = pruneLaunches().catch(reportAs("launch pruning"));
      await serialize(cleanup);
      // Reconcile and the reservation pass run side by side.
      await waitAll([reconciled(connected), reserveDue(connected).catch(reportAs("tick")), pruning]);
    },
  };
}
