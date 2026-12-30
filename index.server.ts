import type { PluginServerContribution } from "@getpaseo/plugin/server";
import type { HandlerContext, HookContext, ServerHost } from "./server/paseo/host";
import { createGateway } from "./server/paseo/gateway";
import { createScheduler, TICK_INTERVAL_MS } from "./server/reservation/scheduler";
import { homedir } from "node:os";
import { createCachedStore, createStore } from "./server/state/store";
import { dataLayout, paseoHome } from "./server/state/data-layout";
import { createStateChanges } from "./server/state/state-changes";
import { createObserver } from "./server/observer/observer";
import { createDurableWrites } from "./server/runtime/durable";
import { accountDenial, createReporter, clientDefect, clientSubject, conversationSubject, logLine } from "./server/runtime/report";
import { systemTimers, type Timers } from "./server/runtime/deadline";
import { systemFiles, type Files } from "./server/runtime/files";
import { failureOf } from "./server/runtime/group";
import { ACCESS_DENIED } from "./shared/host";
import { claudeProvider } from "./shared/providers";
import {
  clientDefectRpc,
  compactRpc,
  conversationChangedSubscription,
  listRpc,
  operationRpc,
  sessionRpc,
  skipRpc,
  stateChangedSubscription,
  undoSkipRpc,
  toggleRpc,
} from "./shared/rpc";
import { compactSettings } from "./shared/settings";
import { createModFaultIntake } from "./server/observer/mod-faults";

// The plugin's one log sink: the error object itself, printed with its stack and causes.
const consoleLog = (subject: string, error: unknown) => console.error(logLine(subject, error));

// Paseo forwards only an RPC error's message to the screen that called it and
// logs nothing, so every request and subscription fails through the boundary
// in `contribute`: the cause is reported under the subject it concerns, and the
// screen sees this one message, which names no internal reason.
const REQUEST_FAILED = "Couldn't complete the request. Try again.";

// The one failure a screen receives, for the request or subscription named by
// `request`; the cause is in the log, never on this error.
export class RequestFailed extends Error {
  override readonly name = "RequestFailed";
  readonly request: string;
  constructor(request: string) {
    super(REQUEST_FAILED);
    this.request = request;
  }
}

// Paseo refused what `request` reads for the account that made it.
export class AccessDenied extends Error {
  override readonly name = "AccessDenied";
  readonly request: string;
  constructor(request: string) {
    super(ACCESS_DENIED);
    this.request = request;
  }
}

// Paseo passes only the server; tests hold file steps through `files`, read
// the wall clock from `now`, drive the timers through `timers`, and record what
// is logged through `log`. The
// default export is this declaration itself: Paseo 0.16.2 bundles the entry
// with an esbuild that copies a CommonJS default export before the module's
// later statements run, so only a hoisted function is there to copy.
export default function contribute(server: ServerHost,
  options: { files?: Files; now?: () => number; timers?: Timers;
    log?: (subject: string, error: unknown) => void } = {}) {
  const now = options.now ?? Date.now;
  const timers = options.timers ?? systemTimers;
  // The entry point wires in the file system it was given: the one real
  // implementation unless a test passes its own.
  const files = options.files ?? systemFiles;
  // Paseo's home is resolved once, here; the state store and the observer take
  // it, so their files cannot end up under two different homes.
  const home = paseoHome(process.env.PASEO_HOME, homedir());
  // Work cut off by shutdown recovers from durable state on next start; see
  // server/runtime/report.ts for how its errors are told apart from real ones. The
  // reporter is created first because it owns every release failure.
  const reporter = createReporter(options.log ?? consoleLog, { now: timers.now });
  const reportAs = (subject: string) => (error: unknown) => reporter.report(subject, error);
  // One lifetime for every durable write: the state store and the observer.
  const writes = createDurableWrites(files);
  // Everything acquired that has to be released, in the order it is released.
  // An entry joins the list the moment its acquisition succeeds, so a later
  // registration the host refuses still releases everything accepted before it.
  const releases: (() => unknown)[] = [];
  releases.push(() => writes.close(reporter.teardown));
  releases.push(() => reporter.dispose());
  // One pass releases everything acquired, front to back. Each release runs
  // through an async wrapper, so a synchronous throw becomes a rejection: the
  // next entry still runs, and every failure goes to the reporter's teardown,
  // which still logs after the reporter is disposed (a settings subscription,
  // for one, may end asynchronously). Only then does it wait for the writes to
  // drain, so a write already issued can land.
  function release(): Promise<void> {
    for (const stop of releases) (async () => stop())().catch(reporter.teardown);
    return writes.drain();
  }
  try {
    // The host owns the settings registration and the RPC handlers below:
    // neither returns a cleanup in any supported Paseo version.
    const settings = server.registerSettings(compactSettings);
    // Stored times and Claude's own records are wall-clock times, so the
    // components compare them with the wall clock; how long something lasted is
    // measured on the elapsed clock.
    // One intake for the process, so each Mod fault is logged once per launch.
    const observer = createObserver({ home, writes, files, now, intake: createModFaultIntake({ reporter }) });
    // The entry point wires in the timers it was given: the one real
    // implementation unless a test passes its own.
    const host = createGateway({ observer, now, timers, service: server.paseo, answered: () => reporter.hostAnswered() });
    releases.push(() => host.stop());
    // The one path every state save takes also feeds this, so screens hear about
    // changes no matter which part of the plugin saved them.
    const changes = createStateChanges();
    releases.push(() => changes.stop());
    const scheduler = createScheduler({
      store: createCachedStore(createStore(dataLayout(home).state, { files, writes }), reporter, changes.saved),
      now,
      timers,
      gateway: host.gateway,
      receipts: { remove: observer.removeReceipt, sweep: observer.sweepReceipts },
      pruneLaunches: observer.pruneLaunches,
      changes,
      settings: async () => {
        const state = await settings.read();
        return state.status === "ready" ? state.values : null;
      },
      reporter,
    });
    releases.push(() => scheduler.stop());
    scheduler.ready.then(() => scheduler.reconcile(host.connected())).catch(reportAs("startup"));
    // Reservations come from native ordinary completion, including when Paseo
    // reports a premature turn end during overlapping compaction/input. Turn ends
    // observe one agent, the tick watches reservations and pending operations,
    // and a full safety scan catches anything a missed event left unnoticed.
    // A turn that starts cancels the conversation's reservation; one whose
    // compaction runs, its own turn included, is left alone by the scheduler.
    releases.push(server.addHook("agent.turn.before", async (event, { paseo }) => {
      host.attach(paseo);
      const subject = conversationSubject(event.agent.id);
      scheduler.invalidate(event.agent.id).catch(reportAs(subject));
    }));
    releases.push(server.addHook("agent.turn.after", async (event, { paseo }) => {
      host.attach(paseo);
      if (host.ended(event)) return;
      // The event carries no history; observe native activity instead. The
      // scheduler deduplicates the unchanged activity identity a manual compact
      // produces.
      const subject = conversationSubject(event.agent.id);
      scheduler.observe({ kind: "agent", agentId: event.agent.id }).catch(reportAs(subject));
    }));
    for (const name of [
      "agent.permission.before",
      "agent.permission.after",
      "agent.archive.after",
      "agent.close.after",
    ] as const)
      releases.push(server.addHook(name, async (event: { agent: { id: string } }, { paseo }: HookContext) => {
        host.attach(paseo);
        const subject = conversationSubject(event.agent.id);
        scheduler.invalidate(event.agent.id).catch(reportAs(subject));
      }));
    releases.push(server.addHook("agent.create.after", async (_event, { paseo }) => host.attach(paseo)));
    releases.push(server.addHook("agent.open.before", async ({ request }, { paseo }) => {
      host.attach(paseo);
      // A history-only open starts no session: it neither revokes the session's
      // authorization nor sets an observer up.
      if (request.purpose !== "interactive") return request;
      const subject = conversationSubject(request.agentId);
      // The open begins before the hook's first await, so a send cannot reach a
      // launch an open in progress may replace.
      const open = observer.beginInteractiveOpen(request);
      // Plugin failures must not keep a conversation from opening; without an
      // observer the controls ask the user to reopen the session.
      await scheduler.invalidate(request.agentId).catch(reportAs(subject));
      // Add a Claude Mod to this session's environment; never rewrite provider
      // commands or configure, discover, adopt or share another plugin's runtime.
      // A failure of either step is reported under the conversation.
      let providers: Record<string, unknown>;
      try {
        const { config } = await paseo.config.get();
        providers = config.providers;
      } catch (error) {
        open.configUnavailable();
        reporter.report(subject, error);
        return request;
      }
      reporter.hostAnswered();
      const outcome = await open.prepare(claudeProvider(providers, request.provider));
      // Faults that did not stop the observer from being set up still reach
      // the user, once, under the conversation.
      if (outcome.reuseFaults.length) reporter.report(subject, failureOf(outcome.reuseFaults));
      switch (outcome.kind) {
        case 'failed':
          reporter.report(subject, outcome.error);
          return request;
        case 'superseded':
          // A newer open decides the session; this request goes through as it
          // was, with its own setup failure, if any, reported.
          if (outcome.failed) reporter.report(subject, outcome.error);
          return request;
        case 'stopped':
          return request;
        case 'opened':
          return outcome.request;
      }
    }));
    releases.push(settings.subscribe(() => {
      // Settings move no saved state, so the store cannot report the change.
      changes.settingsChanged();
      scheduler.tick(host.connected()).catch(reportAs("tick"));
    }));
    // The one boundary every RPC and the state subscription run through. For
    // each call it hands the work what the caller's connection can do, reports a
    // failure with its cause under the request and its conversation, and rejects
    // with the fixed message. An account the host refuses is no failure: it
    // hears that it has no access, whatever else failed beside it. A
    // subscription's work stays pending while it is open, so a failed push closes
    // it with the fixed message, and an abort or a stop ends it quietly.
    const guarded = async <T>(name: string, agentId: string | undefined, context: HandlerContext,
      work: (caller: ReturnType<typeof host.caller>) => T | Promise<T>): Promise<T> => {
      host.attach(context.paseo);
      const subject = agentId === undefined ? name : `${conversationSubject(agentId)} ${name}`;
      try {
        return await work(host.caller(context));
      } catch (error) {
        reporter.report(subject, error);
        if (accountDenial(error)) throw new AccessDenied(name);
      }
      // The cause is in the log, not on the error the screen receives.
      throw new RequestFailed(name);
    };
    // The host owns these handlers: handle returns no cleanup in any supported
    // Paseo version.
    server.handle(sessionRpc, ({ agentId }, context) => guarded(sessionRpc.name, agentId, context,
      caller => scheduler.requests(caller).session(agentId)));
    server.handle(listRpc, (_input, context) => guarded(listRpc.name, undefined, context,
      caller => scheduler.requests(caller).list()));
    server.handle(toggleRpc, ({ agentId, enabled }, context) => guarded(toggleRpc.name, agentId, context,
      caller => scheduler.requests(caller).toggle(agentId, enabled)));
    server.handle(skipRpc, ({ agentId, revision }, context) => guarded(skipRpc.name, agentId, context,
      caller => scheduler.requests(caller).skip(agentId, revision)));
    server.handle(undoSkipRpc, ({ agentId, revision, skipId }, context) => guarded(undoSkipRpc.name, agentId, context,
      caller => scheduler.requests(caller).undoSkip(agentId, revision, skipId)));
    server.handle(compactRpc, ({ agentId, revision, operationId, target }, context) =>
      guarded(compactRpc.name, agentId, context, caller => scheduler.requests(caller).compactNow(agentId, revision, operationId, target)));
    server.handle(operationRpc, ({ operationId, agentId }, context) => guarded(operationRpc.name, agentId, context,
      caller => scheduler.requests(caller).operation(operationId, agentId)));
    // The client has no log of its own, so its defect report is logged here.
    server.handle(clientDefectRpc, ({ subject, chain }, context) => guarded(clientDefectRpc.name, undefined, context,
      async () => {
        reporter.report(clientSubject(subject), clientDefect(chain));
        return {};
      }));
    server.handle(stateChangedSubscription, (input, context) =>
      guarded(stateChangedSubscription.name, input.agentId, context,
        () => changes.subscribe(input, { push: context.push, signal: context.signal })));
    server.handle(conversationChangedSubscription, ({ agentId }, context) =>
      guarded(conversationChangedSubscription.name, agentId, context,
        caller => scheduler.requests(caller).conversationEvents(agentId, { push: context.push, signal: context.signal })));
    const timer = timers.setInterval(() => {
      // Overlapping ticks are safe: state changes are serialized, the worker never
      // runs one operation twice, and a reservation phase re-checks fresh state.
      // Operation recovery must progress even when native discovery fails/hangs.
      scheduler.tick(host.connected()).catch(reportAs("tick"));
      if (host.connected()) scheduler.observe({ kind: "periodic" }).catch(reportAs("observation"));
    }, TICK_INTERVAL_MS);
    releases.push(() => timers.clearInterval(timer));
    return async () => {
      // Paseo asks the plugin to stop, then awaits this cleanup before it closes
      // the process and starts the replacement (SIGTERM 2 s after, SIGKILL 2 s
      // later). Closing first stops new writes; draining last lets a write
      // already issued land before the next instance starts, while a publication
      // that was never issued never happens at all. A start that fails runs the
      // same steps, in the same order, before the failure reaches Paseo.
      await release();
    };
  } catch (error) {
    // The synchronous stops and the fence finish before the error leaves; the
    // drain and asynchronous cleanups are only started.
    release().catch(reporter.teardown);
    throw error;
  }
}

// The host seam is honest only while the SDK's server context assigns to it.
contribute satisfies PluginServerContribution;
