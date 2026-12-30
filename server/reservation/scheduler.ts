import { randomUUID } from "node:crypto";
import { ACCESS_CONFIRMED_MS, createLifetime, DeadlineExceeded, INSPECT_TIMEOUT_MS, local, mapped, MANUAL_REQUEST_MS, pending, readUntil, runUntil, SEND_DEADLINE_MS, staged, Stopped,
  waitEnded, WindowEnded, type Pending, type Timers } from "../runtime/deadline";
import type { Settings } from "../../shared/settings";
import { operationPending, SESSION_RESUME_REQUIRED, type BlockedReason,
  type CommandResult, type CompactReason, type CompactResult, type CompactTarget, type Row, type SessionAnswer } from "../../shared/rpc";
import { targetOf, terminal, unchanged, unusableObserver, type CallerGateway, type Gathered, type Gateway, type Job, type Observation, type Reached, type State, type StateStore,
  type StoredOperation } from "../state/model";
import type { StateChanges } from "../state/state-changes";
import { existingResult, lookup, manualIntent, publicOperation } from "../state/operation-identity";
import { createObservedReplies, type ObservedTurn } from "./observed-replies";
import { createOperationWorker, leftoverRetirement, type Submission } from "../compaction/operations";
import { recoverOperations } from "../compaction/operation-transitions";
import { automaticHistory, compactNowHistory, syncJobs } from "../compaction/activity-history";
import { automaticBlock, dueAt, DELIVERY_WINDOW_MS } from "../compaction/policy";
import { createHistorySweep, HISTORY_SWEEP_INTERVAL_MS, type OperationReceipts } from "../compaction/retention";
import { afterActivity, afterInspection, createReservationSkips, type InspectionDisposition, type SkipRequest } from "./reservation-skips";
import { closedHistory, statusRow } from "./status-row";
import { createGroup, failureOf, waitAll } from "../runtime/group";
import { createQueue } from "../../shared/queue";
import { MINUTE_MS, SECOND_MS } from "../../shared/units";
import { accountDenial, AccountDenied, causesOf, conversationSubject, hostUnavailable, SubjectFailure, type Reporter } from "../runtime/report";

// A failure is the plugin's own stop, or a conversation's stop inside its subject.
const stopOnly = (failure: unknown): boolean =>
  failure instanceof SubjectFailure ? stopOnly(failure.cause) : failure instanceof Stopped;

// What a collection that met failures ends with: the plugin's own stop when
// that is all it met, else every failure, even beside a stop.
const delivered = (failures: unknown[]): unknown => failures.every(stopOnly) ? new Stopped() : failureOf(failures);
// Starts `work` the first time it is asked for, and gives that one from then on.
const once = <T>(work: () => T): (() => T) => {
  let started: { value: T } | undefined;
  return () => (started ??= { value: work() }).value;
};
const UNAVAILABLE = "This conversation is unavailable for compaction";
const POLICY_CHANGED = "Automation policy or idle delay changed before dispatch";
const LATE_DURING_INSPECTION = "Delivery window passed during inspection";
const pendingOf = (state: State, agentId: string) =>
  state.operations.find(entry => entry.agentId === agentId && operationPending(entry));

// The reservation a tick inspected, so phase C can tell whether it is still
// the same one after host I/O.
type Candidate = Pick<Job, "agentId" | "revision" | "endedAt"> & {
  activityKey: string | null; sessionId: string | null };
type ReservationOutcome = InspectionDisposition | { kind: "reserve"; agent: Observation; config: Settings };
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

// What one attempt of a request reads of a conversation beside its access.
type Attempt = {
  // The conversation as Paseo answers: the one just confirmed, where there is one.
  reach(reached: Reached | undefined): Promise<Reached | null>;
  observe(reached: Reached): Promise<Observation>;
  shown(reached: Reached): Promise<boolean>;
  // Read once, however often the attempt asks.
  settings(): Promise<Settings | null>;
  // Whether there is time to read anything more.
  open(): boolean;
};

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
  // Where the changes that saves make are heard.
  changes: Pick<StateChanges, "subscribe">;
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
  // `told` holds the faults an earlier observation from the same reading reported.
  const intake = <T extends Observation | null>(observation: Pending<T>, told = new Set<unknown>()): Pending<T> =>
    mapped(observation, agent => {
      if (agent?.observer?.kind === "fault" && !told.has(agent.observer.error)) {
        told.add(agent.observer.error);
        report(conversationSubject(agent.agentId), agent.observer.error);
      }
      return agent;
    });
  const lifetime = createLifetime(timers, reportAs("scheduler"));
  const { live, wait, begin, window } = lifetime;
  // Every write passes through syncJobs, the only writer of jobs' attempt fields.
  // A stopped scheduler cannot write: it would put back state that a newer
  // instance has replaced since this one read it. A write in progress is not
  // cut short: its transaction holds the queue until the write itself ends, so
  // the next writer waits for it, while the transaction's caller stops waiting.
  async function save(state: State, admit?: () => void) {
    syncJobs(state);
    if (!live()) throw new Stopped();
    admit?.();
    await options.store.write(state);
  }
  const store: StateStore = {
    read: () => wait(begin(() => options.store.read()), error => report("state", error)),
    write: state => save(state),
  };
  const settingsRead = () => pending(local("settings"), begin(() => options.settings()));
  // The plugin's own reads each have one read's limit. A rejection that arrives
  // after it is reported under what the read concerns.
  const settings = () => readUntil(settingsRead, Infinity, timers, reportAs("settings"), lifetime.signal);
  const refresh = (id: string) =>
    readUntil(() => intake(gateway.refresh(id)), Infinity, timers, reportAs(conversationSubject(id)), lifetime.signal);
  const now = options.now;
  const skips = createReservationSkips(now, randomUUID);
  const receiptFiles = options.receipts;
  const receipts: OperationReceipts | undefined = receiptFiles && {
    remove: (agentId, operationId) => wait(begin(() => receiptFiles.remove(agentId, operationId)),
      reportAs("cleanup")),
    sweep: (retained, cutoff) => wait(begin(() => receiptFiles.sweep(retained, cutoff)), reportAs("cleanup")),
  };
  const sweepHistory = createHistorySweep({ store, receipts, now, elapsed });
  const queue = createQueue();
  // The transactions handed to the queue that have not ended yet, whether or
  // not their callers still wait.
  let unfinished = 0;
  const transact = <T>(fn: () => Promise<T>): Promise<T> => {
    unfinished++;
    return queue.run(async () => {
      try { return await fn(); }
      finally { unfinished--; }
    });
  };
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
  const serialize = <T>(fn: () => Promise<T>): Promise<T> => wait(transact(fn));
  // One request of `caller`, which has until `end` on the elapsed clock and
  // however long it takes when Paseo sets no end. It owns all its time: every
  // read, turn and wait of the request is made here, so none can start a clock
  // of its own, start late or give out what comes too late.
  const createRequest = (caller: CallerGateway, end: number, stop = lifetime.signal) => {
    const { authority } = caller;
    let submission: Submission | undefined;
    // Asked before each next step, and before anything is given out. Returns the
    // time it answered for, which whatever else that step decides goes by.
    const proceed = () => {
      const at = elapsed();
      if (!live() || stop.aborted) throw new Stopped();
      if (at >= end) throw new WindowEnded();
      return at;
    };
    const readFor = <T>(subject: string, work: () => Pending<T>): Promise<T> =>
      readUntil(work, end, timers, reportAs(subject), stop);
    // The account's access to a conversation, asked of Paseo. Anything but the
    // conversation itself ends the request: a host that fails to answer has not
    // allowed it. An earlier host tells the plugin of no account to ask for, so
    // nothing is asked and nothing expires.
    const accessTo = (agentId: string, need: "read" | "write") => {
      const checks = (authority?.checks(agentId, need) ?? [])
        .map(start => ({ start, at: -Infinity, reached: undefined as Reached | void }));
      const expired = (at: number) => checks.filter(check => at - check.at > ACCESS_CONFIRMED_MS);
      return {
        expired: (at: number) => expired(at).length > 0,
        // Asks for what has expired. Gives the conversation as last answered.
        async confirm(): Promise<Reached | undefined> {
          for (;;) {
            const stale = expired(proceed());
            if (!stale.length) return checks.find(check => check.reached)?.reached ?? undefined;
            await waitAll(stale.map(async check => {
              check.reached = await readFor(conversationSubject(agentId), check.start);
              check.at = elapsed();
            }));
          }
        },
      };
    };
    // Where the host confirms no account, the conversation is looked up here, and
    // that lookup and what is read after it have one read's time together.
    const attemptOn = (agentId: string): Attempt => {
      const subject = conversationSubject(agentId), gathered: Gathered = {}, faults = new Set<unknown>();
      let lookupEnd: number | undefined;
      const read = <T>(about: string, work: () => Pending<T>): Promise<T> =>
        runUntil(work, end, lookupEnd ?? elapsed() + INSPECT_TIMEOUT_MS, timers, reportAs(about), stop);
      const lookup = once(() => {
        lookupEnd = elapsed() + INSPECT_TIMEOUT_MS;
        return read(subject, () => caller.reach(agentId));
      });
      return {
        reach: async (reached: Reached | undefined) => reached ?? lookup(),
        observe: (reached: Reached) => read(subject, () => intake(reached.observe(gathered), faults)),
        shown: (reached: Reached) => read(subject, () => reached.shown(gathered)),
        settings: once(() => read("settings", settingsRead)),
        open: () => live() && !stop.aborted && elapsed() < Math.min(end, lookupEnd ?? Infinity),
      };
    };
    const turn = async <R>(fn: () => Promise<R>): Promise<R> => {
      proceed();
      return window(serialize(async () => { proceed(); return fn(); }), end, reportAs("state"));
    };
    const stateInTurn = async () => {
      const state = await store.read();
      const draft = { ...state, jobs: state.jobs.map(job => ({ ...job })), operations: [...state.operations] };
      return { state: draft, at: proceed() };
    };
    // The one way a request changes or gives out what is stored of a
    // conversation: `work` runs in the state queue, on access confirmed when its
    // turn came and on what `look` saw of the conversation confirmed then. The
    // queue never waits on Paseo for this, so a request that had to wait for its
    // turn, or for the state, starts over: nothing it read before is used.
    const decide = async <S, T>(agentId: string, need: "read" | "write",
      looking: (attempt: Attempt) => (reached: Reached | undefined) => Promise<S>,
      work: (state: State, seen: S) => Promise<T>): Promise<T> => {
      for (;;) {
        const waiting = unfinished > 0;
        const access = accessTo(agentId, need), look = looking(attemptOn(agentId));
        let reached = await access.confirm();
        if (!waiting) {
          let seen = await look(reached);
          // Reading can outlast the access. What was read then stands, and the
          // conversation is looked at as Paseo answers now.
          while (access.expired(proceed())) {
            reached = await access.confirm();
            seen = await look(reached);
          }
          if (unfinished === 0) {
            const done = await turn(async () => {
              const { state, at } = await stateInTurn();
              return access.expired(at) ? null : { value: await work(state, seen) };
            });
            if (done) return done.value;
            continue;
          }
        }
        await turn(async () => {});
      }
    };
    // The same for work that needs nothing of the conversation but access to it.
    const atState = async <T>(agentId: string, need: "read" | "write", work: (state: State) => Promise<T>): Promise<T> =>
      authority ? decide(agentId, need, () => async () => {}, work) : turn(async () => work((await stateInTurn()).state));
    // Which of these conversations the account may read, all at one moment: an
    // answer Paseo gave for one is asked for again when the others took so long
    // that it no longer counts.
    const readable = async (agentIds: readonly string[]): Promise<ReadonlySet<string>> => {
      const confirmed = new Map(agentIds.map(id => [id, accessTo(id, "read")]));
      for (;;) {
        const at = proceed();
        const stale = [...confirmed].filter(([, access]) => access.expired(at));
        if (!stale.length) return new Set(confirmed.keys());
        await waitAll(stale.map(async ([id, access]) => {
          try {
            await access.confirm();
          } catch (error) {
            // Only this conversation is out of reach. What else failed is no
            // answer about it.
            const faults = causesOf(error).filter(cause => !(cause instanceof AccountDenied));
            if (faults.length) throw new SubjectFailure(conversationSubject(id), failureOf(faults));
            confirmed.delete(id);
          }
        }));
      }
    };
    return {
      caller, end, accessTo, attemptOn, decide, atState, readable,
      settings: () => readFor("settings", settingsRead),
      // The state as it is, for a read that says nothing of a conversation yet or
      // is confirmed afterwards. The read holds the queue until it ends, and is
      // not started once its turn comes too late.
      state: () => readFor("state", () => staged(local("state"), at => transact(async () => {
        at(local("state"));
        return store.read();
      }))),
      providers: () => begin(() => caller.providers(call => readFor("list", call))),
      // Sending on the caller's connection starts and is answered in the
      // request's time; the stored deadline is that end on the wall clock.
      commit: (state: State) => save(state, proceed),
      reserve: async (state: State, operation: StoredOperation) => {
        await save(state, () => {
          const latest = now() + (end - proceed());
          operation.sendBy = Math.min(operation.createdAt + SEND_DEADLINE_MS.manual, latest);
          submission = worker.admit(operation.id, caller, end);
          proceed();
        });
        if (!submission) throw new Stopped();
        return submission;
      },
      withdraw: () => submission?.withdraw(),
      // How the submission ended, or null when the request ended first.
      submitted: (submission: Submission) => window(submission.settled, end).catch((error: unknown) => {
        if (error instanceof WindowEnded) return null;
        throw error;
      }),
    };
  };
  type Request = ReturnType<typeof createRequest>;
  let nextFullScanAt = -Infinity;
  const observed = createObservedReplies();
  // What a pass's own failures are logged under.
  const OBSERVATION = "observation";
  type Plan = { full: boolean; attention: boolean; agentIds: Set<string> };
  const newPlan = (): Plan => ({ full: false, attention: false, agentIds: new Set() });
  type Flight = { group: ReturnType<typeof createGroup>; startedAt: number };
  let flight: Flight | null = null;
  let queuedPass: { plan: Plan; promise: Promise<void> } | null = null;
  const observedTurns = (entries: readonly ObservedTurn[]) =>
    serialize(async () => {
      const state = await store.read();
      if (observed.apply(state, entries)) await store.write(state);
      return state;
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
  // user gives. A failure met before the
  // collection completes is delivered with it, under the work it belongs to; one
  // that arrives later is reported as it arrives.
  function collector(end: number, listingSubject: string) {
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
      observe(agentId: string, start: () => Pending<Observation | null>) {
        const subject = conversationSubject(agentId);
        reads.push(readUntil(() => intake(start()), end, timers, error => fail(subject, error), lifetime.signal)
          .catch((error: unknown) => { fail(subject, error); return null; }));
      },
      // Whether the listing itself completed.
      async listing(start: () => Pending<void>) {
        try {
          const operationEnd = end === Infinity ? elapsed() + INSPECT_TIMEOUT_MS : end;
          await runUntil(start, end, operationEnd, timers, failListing, lifetime.signal);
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
    const finish = observed.beginPass();
    // Each conversation's read is bounded on its own, so one conversation's
    // timeout does not hide another's result.
    const collection = collector(Infinity, OBSERVATION);
    // Each observation is handled at handover: its bounded wait keeps the raw
    // read in the group until it ends, and its failure joins this pass.
    const held = <T>(work: Pending<T>): Pending<T> => ({ ...work, result: group.track(work.result) });
    const observe = (agentId: string, start: () => Pending<Observation | null>) =>
      collection.observe(agentId, () => held(start()));
    let listed = true;
    if (plan.full) {
      // A listing page that fails or times out records nothing of this scan, but
      // observations it already handed over still deliver their failures.
      listed = await collection.listing(() => held(gateway.list(observe)));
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
      for (const id of ids) observe(id, () => gateway.refresh(id));
    }
    const { agents, failures } = await collection.complete();
    // What the reads met is logged before the save, which a stuck disk can hold
    // for as long as it is stuck. The pass itself fails only with its own state
    // work.
    for (const failure of failures) report(OBSERVATION, failure);
    // Only a successful listing records anything.
    if (!listed) return;
    const entries = finish(agents);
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
      await window(last.group.idle(), last.startedAt + FULL_SCAN_INTERVAL_MS);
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
      if (config && !terminal(job) && job.status !== "running" && at >= dueAt(job.endedAt, config)) {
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
    const result = await sweepHistory();
    if (result) report("cleanup", result.error);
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

  // Async so that a row that cannot be built rejects on its own, and a listing
  // still builds, and reports, every other row.
  async function view(agent: Observation, state: State, config: Settings | null): Promise<Row> {
    return statusRow(agent, state, config, gateway, skips);
  }

  // `sendBy` limits when sending may start, not how long it is observed.
  function newOperation(job: Job, agent: Observation, kind: "manual" | "automatic", at: number, sendBy: number,
    { identity, deliveryExpiresAt }: { identity?: ReturnType<typeof manualIntent>["identity"]; deliveryExpiresAt?: number }): StoredOperation {
    return { ...identity ?? { id: randomUUID(), inputFingerprint: null }, agentId: job.agentId, revision: job.revision, kind,
      target: targetOf(agent),
      state: "requested", createdAt: at, updatedAt: at, result: null, sendBy,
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
        !unchanged({ revision: candidate.revision, target: targetOf(candidate) }, agent) ||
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
        const index = state.jobs.findIndex(entry => entry.agentId === candidate.agentId);
        const job = state.jobs[index];
        if (!job || terminal(job) || job.status === "running") return false;
        if (job.revision !== candidate.revision || job.endedAt !== candidate.endedAt ||
            (job.activityKey ?? null) !== candidate.activityKey ||
            (job.sessionId ?? null) !== candidate.sessionId) return false;
        let changed = false;
        let reserved = false;
        if (outcome.kind !== "reserve") {
          state.jobs[index] = afterInspection(job, outcome);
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
            const attempted = automaticHistory(state, outcome.agent);
            if (attempted) {
              job.operationId = attempted;
              changed = true;
            } else {
              const deliveryExpiresAt = dueAt(job.endedAt, outcome.config) + DELIVERY_WINDOW_MS;
              const operation = newOperation(job, outcome.agent, "automatic", at,
                Math.min(at + SEND_DEADLINE_MS.automatic, deliveryExpiresAt), { deliveryExpiresAt });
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
  // Conversation controls remain available below the automatic token threshold.
  // Only the state read is queued: host reads and readiness checks run outside
  // the queue so one slow conversation cannot delay another's state changes.
  // A status read also records the reply it sees, in its own transaction. Where
  // the plugin has access of its own, it reads and records the reply itself: an
  // account's access is no ground to schedule anything. A closed conversation has
  // no row: its history is all that is given, while the host says it is closed.
  async function status(request: Request, agentId: string, unread?: { error: unknown }): Promise<SessionAnswer> {
    // One place in the order of reads, however often this one has to start over.
    const finish = observed.beginStatus(agentId);
    const looking = (attempt: Attempt) => async (reached: Reached | undefined) => {
      const seen = await withSettings(attempt, unread ? Promise.reject<never>(unread.error) : attempt.reach(reached));
      return { ...seen, shown: !!seen.reached?.closed && await attempt.shown(seen.reached) };
    };
    type Seen = Awaited<ReturnType<ReturnType<typeof looking>>>;
    const answer = async ({ agent, config, shown }: Seen, state: State): Promise<SessionAnswer> => {
      if (shown) return { row: null, closedHistory: closedHistory(agentId, state) };
      const row = await rowOf(agent, state, config);
      return row ? { row } : { row };
    };
    if (request.caller.authority) {
      const { given, missing } = await request.decide(agentId, "read", looking, async (state, seen) =>
        ({ given: await answer(seen, state), missing: observed.missing(state, finish(seen.agent)) }));
      if (missing) observe({ kind: "agent", agentId }).catch(reportAs(OBSERVATION));
      return given;
    }
    const look = () => looking(request.attemptOn(agentId))(undefined);
    const waiting = unfinished > 0;
    const [state, first] = await waitAll([request.state(), look()]);
    // The conversation may have changed while the state was waited for. Looking
    // once more is enough: what is seen now is newer than the state.
    const seen = waiting ? await look() : first;
    const entries = finish(seen.agent);
    if (!entries.length) return answer(seen, state);
    // Recording waits for no other turn, during which the conversation could
    // change again: when the queue is taken, a pass of its own looks and records.
    if (unfinished === 0) return answer(seen, await observedTurns(entries));
    if (observed.missing(state, entries)) observe({ kind: "agent", agentId }).catch(reportAs(OBSERVATION));
    return answer(seen, state);
  }
  // A conversation and, unless it is closed or not found, the settings its
  // answer needs, read side by side with its observation. Every failure is told,
  // also the settings' beside a conversation that could not be reached.
  async function withSettings(attempt: Attempt, reaching: Promise<Reached | null>) {
    const reached = await reaching.catch(async (error: unknown) => {
      if (stopOnly(error) || !attempt.open()) throw error;
      const [, none] = await waitAll([attempt.settings(), Promise.reject<never>(error)]);
      return none;
    });
    if (!reached) return { reached, agent: null, config: null };
    const [config, agent] = await waitAll([reached.closed ? null : attempt.settings(), attempt.observe(reached)]);
    return { reached, agent, config };
  }
  // The row a screen shows for a conversation: none for one that cannot be
  // read or is not eligible.
  const rowOf = (agent: Observation | null, state: State, config: Settings | null) =>
    agent?.eligible ? view(agent, state, config) : null;
  // Reads of the conversation a change is asked for. A failure is no evidence
  // against the change: null is read, and `failed` hears of it.
  const readForChange = <T>(reading: Promise<T>, failed: (error: unknown) => void) =>
    reading.catch((error: unknown) => {
      // A refused account may not change what it may not read, whatever else
      // failed beside the refusal.
      if (accountDenial(error) || causesOf(error).some(cause => cause instanceof Stopped)) throw error;
      failed(error);
      return null;
    });
  const CLOSED: CommandResult = { changed: false, refusal: "conversation_closed", row: null };
  type SeenForSkip = { reached: Reached | null; agent: Observation | null; config: Settings | null };
  // The store half of skip and undo skip: judge the request against the job
  // stored now, and save the job it leaves.
  const changeSkip = (request: Request, agentId: string, asked: SkipRequest,
    looking: (attempt: Attempt) => (reached: Reached | undefined) => Promise<SeenForSkip>) =>
    request.decide(agentId, "write", looking, async (state, { reached, agent, config }): Promise<CommandResult> => {
      if (reached?.closed) return CLOSED;
      const index = state.jobs.findIndex(job => job.agentId === agentId &&
        (asked.kind === "undo" || job.revision === asked.revision));
      const result = skips.command(state.jobs[index], asked, agent, config);
      if (!result.changed)
        return { changed: false, refusal: result.refusal, row: await rowOf(agent, state, config) };
      state.jobs[index] = result.job;
      await request.commit(state);
      return { changed: true, row: await rowOf(agent, state, config) };
    });

  // A request that came now, whose time runs from here whatever it turns out to
  // ask. Paseo ends an account's request; an earlier host's ends with its reads.
  const arrival = (caller: CallerGateway) => {
    const cameAt = elapsed();
    const within = (milliseconds: number) => createRequest(caller, cameAt + milliseconds);
    return { within, ordinary: () => within(caller.authority ? MANUAL_REQUEST_MS : Infinity) };
  };
  const requests = (caller: CallerGateway) => answers(caller, arrival(caller));
  // What one request may ask, answered from what `caller`, the connection of
  // the account that made it, can read and send.
  const answers = (caller: CallerGateway, { within, ordinary }: ReturnType<typeof arrival>) => ({
    session: async (agentId: string) => {
      const { authority } = caller;
      return { ...await status(ordinary(), agentId), ...authority ? { access: { write: authority.write } } : {} };
    },
    list: async () => {
      const request = within(INSPECT_TIMEOUT_MS);
      const collection = collector(request.end, "list");
      const collected = (async () => {
        await collection.listing(() => caller.list(collection.observe));
        const { agents, failures } = await collection.complete();
        // The list fails with its conversations' causes, which the caller logs.
        if (failures.length) throw delivered(failures);
        return agents;
      })();
      const [providers, state, config, agents] = await waitAll([request.providers(), request.state(), request.settings(), collected]);
      const shown = agents.filter((agent) =>
        agent.eligible && (agent.tokens === null || !config || agent.tokens >= config.threshold));
      const rows = await waitAll(shown.map(agent => view(agent, state, config)));
      // Last, so that nothing else is waited for between Paseo's word on what
      // the account may read and the answer.
      const readable = await request.readable(rows.map(row => row.agentId));
      return { rows: rows.filter(row => readable.has(row.agentId)), providers, automaticDispatch: true };
    },
    toggle: async (agentId: string, enabled: boolean): Promise<CommandResult> => {
      const request = ordinary();
      let unread: { error: unknown } | undefined;
      const closed = await request.decide(agentId, "write", attempt => async reached => {
        unread = undefined;
        return (await readForChange(attempt.reach(reached), error => { unread = { error }; }))?.closed === true;
      }, async (state, closed) => {
        if (closed) return true;
        state.disabled = state.disabled.filter((id) => id !== agentId);
        if (!enabled) state.disabled.push(agentId);
        await request.commit(state);
        return false;
      });
      if (closed) return CLOSED;
      try {
        // A conversation that could not be read is not read again for its row:
        // the answer has that failure.
        return { changed: true, row: (await status(request, agentId, unread)).row };
      } catch (error) {
        // The change is saved. Reading it back may take longer than the request
        // has, which is no reason to say that it failed.
        if (!causesOf(error).every(cause => cause instanceof DeadlineExceeded)) throw error;
        report(conversationSubject(agentId), error);
        return { changed: true, row: null };
      }
    },
    // The conversation's changes, for as long as the account may read it. The
    // subscription outlasts any one request, so each event is confirmed anew.
    conversationEvents: async (agentId: string, { push, signal }:
      { push(event: { agentId: string; revision: number }): Promise<void>; signal: AbortSignal }): Promise<void> => {
      if (signal.aborted || !live()) return;
      const closing = new AbortController(), stop = closing.signal;
      const close = () => closing.abort();
      signal.addEventListener("abort", close);
      lifetime.signal.addEventListener("abort", close);
      try {
        const confirmed = () => createRequest(caller, elapsed() + INSPECT_TIMEOUT_MS, stop).accessTo(agentId, "read").confirm();
        try { await confirmed(); }
        catch (error) {
          if (stop.aborted && stopOnly(error)) return;
          throw error;
        }
        if (stop.aborted) return;
        // Events confirm side by side, so one can still be confirmed after another
        // has ended the subscription.
        let open = true, revision = 0;
        try {
          await options.changes.subscribe({ agentId }, { signal: stop, push: async () => {
            if (!open || stop.aborted) return;
            try {
              try { await confirmed(); }
              catch (error) {
                if (open && !stop.aborted) throw error;
                if (!stopOnly(error)) reportAs(conversationSubject(agentId))(error);
                return;
              }
              if (open && !stop.aborted) await push({ agentId, revision: revision++ });
            } catch (error) {
              open = false;
              throw error;
            }
          } });
        } finally { open = false; }
      } finally {
        close();
        signal.removeEventListener("abort", close);
        lifetime.signal.removeEventListener("abort", close);
      }
    },
    // An operation of another conversation than the one named is not found, as
    // one that does not exist.
    operation: async (operationId: string, agentId?: string) => {
      const request = ordinary();
      const named = agentId ?? lookup((await request.state()).operations, operationId)?.agentId;
      if (named === undefined) return { operation: null };
      // Access is confirmed for that conversation alone, so what the ID means
      // now has to be an operation of it still.
      const operation = await request.atState(named, "read", async state => lookup(state.operations, operationId, agentId));
      return { operation: operation?.agentId === named ? publicOperation(operation) : null };
    },
    skip: async (agentId: string, revision: string): Promise<CommandResult> => {
      const request = ordinary();
      return changeSkip(request, agentId, { kind: "skip", revision }, attempt => {
        // A part that failed is told once and not read again in this attempt.
        const failed = reportAs(conversationSubject(agentId));
        const settings = once(() => attempt.settings().catch((error: unknown) => {
          if (stopOnly(error)) throw error;
          report("settings", error);
          return null;
        }));
        let unread = false;
        return async given => {
          const reached = await readForChange(attempt.reach(given), failed);
          if (reached?.closed || !reached && !attempt.open()) return { reached, agent: null, config: null };
          const [config, agent] = await waitAll([settings(), !reached || unread ? null
            : readForChange(attempt.observe(reached), error => { unread = true; failed(error); })]);
          return { reached, agent, config };
        };
      });
    },
    undoSkip: async (agentId: string, revision: string, skipId: string): Promise<CommandResult> => {
      const request = ordinary();
      return changeSkip(request, agentId, { kind: "undo", revision, skipId },
        attempt => reached => withSettings(attempt, attempt.reach(reached)));
    },
    compactNow: async (agentId: string, revision: string, operationId: string = randomUUID(),
      target?: CompactTarget): Promise<CompactResult> => {
      const request = within(MANUAL_REQUEST_MS);
      const intent = manualIntent({ agentId, revision, target, key: operationId });
      // Answers that depend only on stored state. Both phases check them: a
      // request may be saved while this one runs its external reads.
      const storedAnswer = (state: State) => {
        const prior = intent.retained(state.operations);
        if (prior === "conflict") return { status: "blocked" as const, detail: "Operation ID was already used with different input",
          operationId: null, operation: null, code: "idempotency_conflict" as const };
        if (prior) return existingResult(prior);
        const existing = pendingOf(state, agentId);
        return existing ? existingResult(existing) : null;
      };
      const early = await request.atState(agentId, "write", async state => storedAnswer(state));
      if (early) return early;
      type CompactAnswer = NonNullable<ReturnType<typeof storedAnswer>> |
        NonNullable<ReturnType<typeof compactNowHistory>> |
        { status: "blocked"; detail: string; reason: CompactReason; operationId: null; operation: null; code: "blocked" };
      // A blocked answer names its reason and its detail together, one object
      // per condition.
      const blockedAnswer = (answer: { reason: CompactReason; detail: string }): CompactAnswer =>
        ({ status: "blocked" as const, operationId: null, operation: null, code: "blocked" as const, ...answer });
      try {
        // Host and observer reads stay outside the state queue: one conversation's
        // slow inspection must not delay another conversation's state changes.
        const looking = (attempt: Attempt) => (reached: Reached | undefined) => withSettings(attempt, attempt.reach(reached));
        const prepared = await request.decide(agentId, "write", looking, async (state, { reached, agent, config }): Promise<{ result: CompactAnswer } | { operation: StoredOperation; submission: Submission }> => {
          const answered = storedAnswer(state);
          if (answered) return { result: answered };
          // First, which activity the request is about: without it nothing can be answered.
          if (!agent || reached?.closed) return { result: blockedAnswer({ reason: "conversation_unavailable", detail: UNAVAILABLE }) };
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
          // resume first.
          const history = compactNowHistory(state, agent);
          if (history) return { result: history };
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
          const job: Job = {
            agentId,
            revision,
            endedAt: at,
            status: "scheduled",
            detail: "Explicit manual request",
            ...(agent.activityKey ? { activityKey: agent.activityKey } : {}),
            ...(agent.sessionId ? { sessionId: agent.sessionId } : {}),
          };
          state.jobs = [
            ...state.jobs.filter((entry) => entry.agentId !== agentId),
            job,
          ];
          const operation = newOperation(job, agent, "manual", at, at, { identity: intent.identity });
          job.operationId = operation.id;
          state.operations.push(operation);
          return { operation, submission: await request.reserve(state, operation) };
        });
        if ("result" in prepared) return prepared.result;
        // The command is sent on this request's connection, which Paseo closes
        // with the answer, so the answer waits until it is submitted. A
        // compaction can outlast any request: its outcome is polled for.
        worker.reconcile().catch(reportAs("operations"));
        const ended = await request.submitted(prepared.submission);
        if (ended?.kind === "finished") return { ...existingResult(ended.operation), code: "accepted" as const };
        // The caller hears of the refusal, and the operation stays observed.
        if (ended?.kind === "refused") throw ended.error;
        const accepted = publicOperation(prepared.operation);
        return {
          status: "running" as const,
          detail: "Compaction requested; waiting for completed compaction boundary",
          operationId: accepted.id, operation: accepted, code: "accepted" as const,
        };
      } finally {
        // However the request ends, a save still in progress included, nothing
        // is sent for it afterwards.
        request.withdraw();
      }
    },
  });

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
        const index = state.jobs.findIndex(job => job.agentId === agentId);
        const next = afterActivity(state.jobs[index]);
        if (next) {
          state.jobs[index] = next;
          await store.write(state);
        }
      }),
    requests,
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
