import type { PluginHandlerContext, PluginHookContext, PluginServerContext } from "@getpaseo/plugin/server";
import { createGateway } from "./server/gateway";
import { createScheduler, TICK_INTERVAL_MS } from "./server/scheduler";
import { createCachedStore, createStore } from "./server/store";
import { createStateChanges } from "./server/state-changes";
import { createObserver } from "./server/observer";
import { createDurableWrites, type DurableFiles } from "./server/durable";
import { createReporter, conversationSubject, reportOutcome } from "./server/report";
import { claudeProvider } from "./shared/providers";
import {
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

// Paseo passes only the server; tests hold file steps through `files` and
// record what is logged through `log`.
export default function contribute(server: PluginServerContext,
  options: { files?: DurableFiles; log?: (subject: string, error: unknown) => void } = {}) {
  const settings = server.registerSettings(compactSettings);
  // One lifetime for every durable write: the state store and the observer.
  const writes = createDurableWrites(options.files);
  const observer = createObserver({ writes });
  // Work cut off by shutdown recovers from durable state on next start; see
  // server/report.ts for how its errors are told apart from real ones.
  const reporter = createReporter(options.log ?? consoleLog);
  const host = createGateway({ observer, answered: () => reporter.hostAnswered() });
  // The one path every state save takes also feeds this, so screens hear about
  // changes no matter which part of the plugin saved them.
  const changes = createStateChanges();
  const scheduler = createScheduler({
    store: createCachedStore(createStore(undefined, writes), changes.saved),
    gateway: host.gateway,
    receipts: { remove: observer.removeReceipt, sweep: observer.sweepReceipts },
    pruneLaunches: observer.pruneLaunches,
    settings: async () => {
      const state = await settings.read();
      reporter.hostAnswered();
      return state.status === "ready" ? state.values : null;
    },
    reporter,
  });
  void reportOutcome(reporter, "startup",
    scheduler.ready.then(() => scheduler.reconcile(host.connected())));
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
        void reportOutcome(reporter, subject, scheduler.invalidate(event.agent.id), `${subject} invalidate`);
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
      void reportOutcome(reporter, subject, scheduler.observe({ kind: "agent", agentId: event.agent.id }),
        `${subject} observation`);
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
        void reportOutcome(reporter, subject, scheduler.invalidate(event.agent.id), `${subject} invalidate`);
        // A permission event keeps the conversation; archive and close end it.
        if (name === "agent.archive.after" || name === "agent.close.after") reporter.ended(subject);
      })
    ),
    server.addHook("agent.create.after", async (_event, { paseo }) => host.attach(paseo)),
    server.addHook("agent.open.before", async ({ request }, { paseo }) => {
      host.attach(paseo);
      const subject = conversationSubject(request.agentId);
      // Plugin failures must not keep a conversation from opening; without an
      // observer the controls ask the user to reopen the session.
      if (request.purpose === "interactive")
        await reportOutcome(reporter, subject, scheduler.invalidate(request.agentId), `${subject} invalidate`);
      // Add a Claude Mod to this session's environment; never rewrite provider
      // commands or configure, discover, adopt or share another plugin's runtime.
      // The open owns both steps: a failure of either is reported under it, and
      // a preparation that succeeds clears it.
      const open = `${subject} open`;
      let providers: Record<string, unknown>;
      try {
        const { config } = await paseo.config.get();
        providers = config.providers;
      } catch (error) {
        reporter.report(subject, error, open);
        return request;
      }
      reporter.hostAnswered();
      try {
        const prepared = await observer.prepareSession(request, claudeProvider(providers, request.provider));
        reporter.cleared(open);
        return prepared;
      } catch (error) {
        reporter.report(subject, error, open);
        return request;
      }
    }),
    settings.subscribe(() => {
      // Settings move no saved state, so the store cannot report the change.
      changes.settingsChanged();
      void reportOutcome(reporter, "tick", scheduler.tick(host.connected()));
    }),
  ];
  // The one boundary every RPC and the state subscription run through. For
  // each call it attaches the host API, reports a failure with its cause under
  // the request and its conversation, and rejects with the fixed message; a
  // success clears what that subject reported before. A subscription's work
  // stays pending while it is open, so a failed push closes it with the fixed
  // message, and an abort or a stop ends it quietly.
  async function guarded<T>(name: string, agentId: string | undefined, { paseo }: PluginHandlerContext,
    work: () => T | Promise<T>): Promise<T> {
    host.attach(paseo);
    const subject = agentId === undefined ? name : `${conversationSubject(agentId)} ${name}`;
    try {
      const result = await work();
      reporter.cleared(subject);
      return result;
    } catch (error) {
      reporter.report(subject, error);
    }
    // The cause is in the log, not on the error the screen receives.
    throw new Error(REQUEST_FAILED);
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
  server.handle(stateChangedSubscription, (input, context) =>
    guarded(stateChangedSubscription.name, input.agentId, context,
      () => changes.subscribe(input, { push: context.push, signal: context.signal })));
  const timer = setInterval(() => {
    // Overlapping ticks are safe: state changes are serialized, the worker never
    // runs one operation twice, and a reservation phase re-checks fresh state.
    // Operation recovery must progress even when native discovery fails/hangs.
    void reportOutcome(reporter, "tick", scheduler.tick(host.connected()));
    if (host.connected()) void reportOutcome(reporter, "observation", scheduler.observe({ kind: "periodic" }));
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
    for (const stop of stops) void Promise.resolve(stop()).catch(reporter.teardown);
    await writes.drain();
  };
}
