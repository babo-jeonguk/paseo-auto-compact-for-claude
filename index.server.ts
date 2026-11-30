import type { PluginHandlerContext, PluginHookContext, PluginServerContext } from "@getpaseo/plugin/server";
import { createGateway } from "./server/gateway";
import { createScheduler, TICK_INTERVAL_MS } from "./server/scheduler";
import { createCachedStore, createStore } from "./server/store";
import { createStateChanges } from "./server/state-changes";
import { createObserver } from "./server/observer";
import { createDurableWrites, type DurableFiles } from "./server/durable";
import { createReporter, clientDefect, clientSubject, conversationSubject } from "./server/report";
import { elapsedNow } from "./server/deadline";
import { claudeProvider } from "./shared/providers";
import {
  clientDefectRpc,
  compactRpc,
  listRpc,
  operationRpc,
  sessionRpc,
  skipRpc,
  stateChangedSubscription,
  undoSkipRpc,
  toggleRpc,
} from "./shared/rpc";
import { compactSettings } from "./shared/settings";

// The plugin's one log sink: the error object itself, so its stack and cause are logged.
const consoleLog = (subject: string, error: unknown) => console.error("[auto-compact-for-claude]", subject, error);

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

// Paseo passes only the server; tests hold file steps through `files` and
// record what is logged through `log`.
export default function contribute(server: PluginServerContext,
  options: { files?: DurableFiles; log?: (subject: string, error: unknown) => void } = {}) {
  const settings = server.registerSettings(compactSettings);
  // One lifetime for every durable write: the state store and the observer.
  const writes = createDurableWrites(options.files);
  // Stored times and Claude's own records are wall-clock times, so the
  // components compare them with the wall clock; how long something lasted is
  // measured on the elapsed clock.
  const observer = createObserver({ writes, now: Date.now });
  // Work cut off by shutdown recovers from durable state on next start; see
  // server/report.ts for how its errors are told apart from real ones.
  const reporter = createReporter(options.log ?? consoleLog, { now: elapsedNow });
  const reportAs = (subject: string) => (error: unknown) => reporter.report(subject, error);
  const host = createGateway({ observer, now: Date.now, answered: () => reporter.hostAnswered() });
  // The one path every state save takes also feeds this, so screens hear about
  // changes no matter which part of the plugin saved them.
  const changes = createStateChanges();
  const scheduler = createScheduler({
    store: createCachedStore(createStore(undefined, writes), changes.saved),
    now: Date.now,
    gateway: host.gateway,
    receipts: { remove: observer.removeReceipt, sweep: observer.sweepReceipts },
    pruneLaunches: observer.pruneLaunches,
    settings: async () => {
      const state = await settings.read();
      return state.status === "ready" ? state.values : null;
    },
    reporter,
  });
  scheduler.ready.then(() => scheduler.reconcile(host.connected())).catch(reportAs("startup"));
  // Reservations come from native ordinary completion, including when Paseo
  // reports a premature turn end during overlapping compaction/input. Turn ends
  // observe one agent, the tick watches reservations and pending operations,
  // and a full safety scan catches anything a missed event left unnoticed.
  const stops = [
    server.addHook("agent.turn.before", async (event, { paseo }) => {
      host.attach(paseo);
      host.started(event);
      if (!host.ownTurn(event.agent.id, event.turnId)) {
        const subject = conversationSubject(event.agent.id);
        scheduler.invalidate(event.agent.id).catch(reportAs(subject));
      }
    }),
    server.addHook("agent.turn.after", async (event, { paseo }) => {
      host.attach(paseo);
      if (host.ownTurn(event.agent.id, event.turnId)) {
        host.ended(event);
        return;
      }
      // The event carries no history; observe native activity instead. The
      // scheduler deduplicates the unchanged activity identity a manual compact
      // produces.
      const subject = conversationSubject(event.agent.id);
      scheduler.observe({ kind: "agent", agentId: event.agent.id }).catch(reportAs(subject));
    }),
    ...(
      [
        "agent.permission.before",
        "agent.permission.after",
        "agent.archive.after",
        "agent.close.after",
      ] as const
    ).map((name) =>
      server.addHook(name, async (event: { agent: { id: string } }, { paseo }: PluginHookContext) => {
        host.attach(paseo);
        const subject = conversationSubject(event.agent.id);
        scheduler.invalidate(event.agent.id).catch(reportAs(subject));
      })
    ),
    server.addHook("agent.create.after", async (_event, { paseo }) => host.attach(paseo)),
    server.addHook("agent.open.before", async ({ request }, { paseo }) => {
      host.attach(paseo);
      const subject = conversationSubject(request.agentId);
      // Plugin failures must not keep a conversation from opening; without an
      // observer the controls ask the user to reopen the session.
      if (request.purpose === "interactive")
        await scheduler.invalidate(request.agentId).catch(reportAs(subject));
      // Add a Claude Mod to this session's environment; never rewrite provider
      // commands or configure, discover, adopt or share another plugin's runtime.
      // A failure of either step is reported under the conversation.
      let providers: Record<string, unknown>;
      try {
        const { config } = await paseo.config.get();
        providers = config.providers;
      } catch (error) {
        reporter.report(subject, error);
        return request;
      }
      reporter.hostAnswered();
      try {
        return await observer.prepareSession(request, claudeProvider(providers, request.provider));
      } catch (error) {
        reporter.report(subject, error);
        return request;
      }
    }),
    settings.subscribe(() => {
      // Settings move no saved state, so the store cannot report the change.
      changes.settingsChanged();
      scheduler.tick(host.connected()).catch(reportAs("tick"));
    }),
  ];
  // The one boundary every RPC and the state subscription run through. For
  // each call it attaches the host API, reports a failure with its cause under
  // the request and its conversation, and rejects with the fixed message. A
  // subscription's work stays pending while it is open, so a failed push closes
  // it with the fixed message, and an abort or a stop ends it quietly.
  async function guarded<T>(name: string, agentId: string | undefined, { paseo }: PluginHandlerContext,
    work: () => T | Promise<T>): Promise<T> {
    host.attach(paseo);
    const subject = agentId === undefined ? name : `${conversationSubject(agentId)} ${name}`;
    try {
      return await work();
    } catch (error) {
      reporter.report(subject, error);
    }
    // The cause is in the log, not on the error the screen receives.
    throw new RequestFailed(name);
  }
  server.handle(sessionRpc, ({ agentId }, context) => guarded(sessionRpc.name, agentId, context,
    async () => ({ row: await scheduler.session(agentId) })));
  server.handle(listRpc, (_input, context) => guarded(listRpc.name, undefined, context, async () => ({
    rows: await scheduler.list(),
    providers: await host.providers(),
    automaticDispatch: true,
  })));
  server.handle(toggleRpc, ({ agentId, enabled }, context) => guarded(toggleRpc.name, agentId, context,
    async () => ({ changed: await scheduler.toggle(agentId, enabled) })));
  server.handle(skipRpc, ({ agentId, revision }, context) => guarded(skipRpc.name, agentId, context,
    async () => ({ changed: await scheduler.skip(agentId, revision) })));
  server.handle(undoSkipRpc, ({ agentId, revision, skipId }, context) => guarded(undoSkipRpc.name, agentId, context,
    async () => ({ changed: await scheduler.undoSkip(agentId, revision, skipId) })));
  server.handle(compactRpc, ({ agentId, revision, operationId, target }, context) =>
    guarded(compactRpc.name, agentId, context, () => scheduler.compactNow(agentId, revision, operationId, target)));
  server.handle(operationRpc, ({ operationId }, context) => guarded(operationRpc.name, undefined, context,
    async () => ({ operation: await scheduler.operation(operationId) })));
  // The client has no log of its own, so its defect report is logged here.
  server.handle(clientDefectRpc, ({ subject, chain }, context) => guarded(clientDefectRpc.name, undefined, context,
    async () => {
      reporter.report(clientSubject(subject), clientDefect(chain));
      return {};
    }));
  server.handle(stateChangedSubscription, (input, context) =>
    guarded(stateChangedSubscription.name, input.agentId, context,
      () => changes.subscribe(input, { push: context.push, signal: context.signal })));
  const timer = setInterval(() => {
    // Overlapping ticks are safe: state changes are serialized, the worker never
    // runs one operation twice, and a reservation phase re-checks fresh state.
    // Operation recovery must progress even when native discovery fails/hangs.
    scheduler.tick(host.connected()).catch(reportAs("tick"));
    if (host.connected()) scheduler.observe({ kind: "periodic" }).catch(reportAs("observation"));
  }, TICK_INTERVAL_MS);
  return async () => {
    // Paseo asks the plugin to stop, then awaits this cleanup before it closes
    // the process and starts the replacement (SIGTERM 2 s after, SIGKILL 2 s
    // later). Closing first stops new writes; draining last lets a write
    // already issued land before the next instance starts, while a publication
    // that was never issued never happens at all.
    writes.close(reporter.teardown);
    reporter.dispose();
    clearInterval(timer);
    scheduler.stop();
    changes.stop();
    host.stop();
    // A settings subscription may end asynchronously, after the reporter is
    // disposed; a defect in it is still logged.
    for (const stop of stops) Promise.resolve(stop()).catch(reporter.teardown);
    await writes.drain();
  };
}
