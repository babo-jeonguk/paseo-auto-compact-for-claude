import assert from "node:assert/strict";
import type { PluginSettingsState } from "@getpaseo/plugin/server";
import type { PluginRpcContract, PluginSubscriptionContract } from "@getpaseo/plugin";
import type { SettingsDefinition } from "@getpaseo/plugin";
import type { output as ZodOutput, ZodType } from "zod";
import type { CleanupScope } from "./scope";
import { SettingsSchema, type Settings } from "../../shared/settings";
import { present } from "./present";
import contribute from "../../index.server";
import type { Timers } from "../../server/runtime/deadline";
import type { Files } from "../../server/runtime/files";
import { testClock, type TestClock } from "./test-clock";
import type { GatewayAgentHandle, GatewayAgentRefetch, GatewayPaseo, GatewayTimelineOptions, GatewayTimelinePage, HandlerContext, HookHandlers, HookName, RpcHandler, ServerHost,
  SubscriptionHandler } from "../../server/paseo/host";

// A Paseo home for the plugin under test. PASEO_HOME points at it until the
// test ends and then goes back to what the other tests in this process read;
// the plugin a test starts on it stops before either.
export async function paseoHome(scope: CleanupScope, prefix: string) {
  const home = await scope.folder(prefix);
  const previous = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  scope.defer(() => {
    if (previous === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previous;
  });
  return home;
}

// A user home for the plugin under test, with PASEO_HOME set but empty, which
// Paseo reads as unset. HOME and USERPROFILE (what `os.homedir()` reads on
// POSIX and on Windows) point at the returned folder, and the working
// directory moves into another scope folder, so a path wrongly resolved
// against it stays out of the checkout. Each goes back when the test ends.
export async function userHome(scope: CleanupScope, prefix: string) {
  const home = await scope.folder(prefix);
  const cwd = await scope.folder(`${prefix}cwd-`);
  for (const name of ["PASEO_HOME", "HOME", "USERPROFILE"] as const) {
    const previous = process.env[name];
    process.env[name] = name === "PASEO_HOME" ? "" : home;
    scope.defer(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
  }
  const previousCwd = process.cwd();
  process.chdir(cwd);
  scope.defer(() => process.chdir(previousCwd));
  return home;
}

// A registration the host refuses, or a release it makes fail: `name` is a
// hook's name or a handler's contract name, `error` what is thrown.
export type HostFault = { name: string; error: unknown };

// A host call a test did not supply. The fake names the member, so a test that
// reaches an unexpected part of the host fails where it happened.
export class UnexpectedHostCall extends Error {
  override readonly name = "UnexpectedHostCall";
  readonly member: string;
  constructor(member: string) {
    super(`The host fake was not given ${member}`);
    this.member = member;
  }
}

// What a registered RPC or subscription handler is called through: the input
// as the client sends it, parsed by the contract as Paseo parses it, and a push
// that takes any event, which the retrieving test parses back by the contract.
type Call = (input: unknown, context: HandlerContext,
  push: (event: unknown) => Promise<void>, signal: AbortSignal) => Promise<unknown>;

// A plugin host with only the current registration API. It records each hook,
// RPC and subscription handler the plugin adds (each handler is called with its
// input parsed as Paseo parses it), how often each hook's cleanup ran, and the
// plugin's settings listeners, which `settingsChanged()` calls as the host does
// when the settings change, and how often a listener's cleanup ran. With
// `settings`, the plugin's settings read as ready with those values; without,
// they are invalid, the SDK's other non-ready state. It counts the plugin's
// settings reads (`settingsReads`) and calls `changed` at each, so a test can
// wait for one. `refuse` makes the
// registration of one hook or handler throw, as a host that refuses it does;
// `failRelease` makes one hook's cleanup throw once it has counted the call. As
// in Paseo, a handler and the settings registration give the plugin no cleanup:
// the host owns them. `service` is the plugin's own connection, which hosts
// before Paseo 0.23 do not give.
export function pluginHost(settings?: Settings, { refuse, failRelease, service, changed = () => {} }:
  { refuse?: HostFault; failRelease?: HostFault; service?: GatewayPaseo; changed?: () => void } = {}) {
  // Each hook's cleanup count, in registration order, and its handler, keyed
  // by the hook so `hook(name)` gives back that hook's own type.
  const hooks = new Map<HookName, { stops: number }>();
  const hookHandlers: { [Name in HookName]?: HookHandlers[Name] } = {};
  const calls = new Map<string, Call>();
  const settingsListeners = new Set<(state: PluginSettingsState<typeof SettingsSchema>) => unknown>();
  const handled = new Map<string, object>();
  let listenerReleases = 0;
  let settingsReads = 0;

  function refused(name: string) {
    if (refuse?.name === name) throw refuse.error;
  }

  // Paseo's plugin process parses the input with the contract's schema before
  // the handler runs and refuses it when that fails: a request's
  // asynchronously, a subscription's (a contract with an event) at once.
  function handle<I extends ZodType, E extends ZodType>(contract: PluginSubscriptionContract<I, E>,
    handler: SubscriptionHandler<PluginSubscriptionContract<I, E>>): void;
  function handle<I extends ZodType, O extends ZodType>(contract: PluginRpcContract<I, O>,
    handler: RpcHandler<PluginRpcContract<I, O>>): void;
  function handle(contract: PluginRpcContract | PluginSubscriptionContract,
    handler: SubscriptionHandler<PluginSubscriptionContract> | RpcHandler<PluginRpcContract>) {
    assert(!calls.has(contract.name), `${contract.name} is handled once`);
    refused(contract.name);
    handled.set(contract.name, contract);
    calls.set(contract.name, "event" in contract
      ? (input, context, push, signal) => {
        const parsed = contract.input.parse(input);
        return Promise.resolve(handler(parsed, { ...context, push, signal }));
      }
      : async (input, context, push, signal) =>
        handler(await contract.input.parseAsync(input), { ...context, push, signal }));
  }

  const server: ServerHost = {
    ...service ? { paseo: service } : {},
    registerSettings(definition: SettingsDefinition<typeof SettingsSchema>) {
      return {
        read: async () => {
          settingsReads++;
          changed();
          return settings
            ? { status: "ready", revision: "1", values: definition.schema.parse(settings) }
            : { status: "invalid", revision: "1", error: "settings not set" };
        },
        subscribe: (listener) => {
          settingsListeners.add(listener);
          return () => { settingsListeners.delete(listener); listenerReleases++; };
        },
      };
    },
    addHook<Name extends HookName>(name: Name, handler: HookHandlers[Name]) {
      assert(!hooks.has(name), `${name} is registered once`);
      refused(name);
      const hook = { stops: 0 };
      hooks.set(name, hook);
      hookHandlers[name] = handler;
      return () => {
        hook.stops++;
        if (failRelease?.name === name) throw failRelease.error;
      };
    },
    handle,
  };

  function hook<Name extends HookName>(name: Name): HookHandlers[Name] {
    return present(hookHandlers[name], `the ${name} hook`);
  }

  // A registered handler, called as a client calls it: what it answers, or
  // each event it pushes, is parsed back by the contract, so the test reads
  // values of the contract's own types.
  function handler<I extends ZodType, O extends ZodType>(contract: PluginRpcContract<I, O>):
    (input: unknown, context: HandlerContext) => Promise<ZodOutput<O>>;
  function handler<I extends ZodType, E extends ZodType>(contract: PluginSubscriptionContract<I, E>):
    (input: unknown, context: HandlerContext & { push(event: ZodOutput<E>): Promise<void>; signal: AbortSignal }) =>
      Promise<void>;
  function handler(contract: PluginRpcContract | PluginSubscriptionContract) {
    const call = present(calls.get(contract.name), `the ${contract.name} handler`);
    if ("event" in contract)
      return async (input: unknown,
        context: HandlerContext & { push(event: unknown): Promise<void>; signal: AbortSignal }) => {
        await call(input, context, event => context.push(contract.event.parse(event)), context.signal);
      };
    return async (input: unknown, context: HandlerContext) =>
      contract.output.parse(await call(input, context, async () => { throw new UnexpectedHostCall("push"); },
        new AbortController().signal));
  }

  return {
    // The permissions each contract was handled with; undefined is Paseo's
    // default, an account that manages the host.
    permissionsOf: (name: string): unknown => Reflect.get(present(handled.get(name), `the ${name} contract`), "permissions"),
    server,
    hooks,
    hook,
    handler,
    settingsChanged() {
      const state: PluginSettingsState<typeof SettingsSchema> = settings
        ? { status: "ready", revision: "1", values: settings }
        : { status: "invalid", revision: "1", error: "settings not set" };
      for (const listener of settingsListeners) listener(state);
    },
    // Settings listeners still registered, and cleanups of one that ran.
    get settingsListeners() { return settingsListeners.size; },
    get listenerReleases() { return listenerReleases; },
    get settingsReads() { return settingsReads; },
  };
}

type AgentParts = Partial<Pick<GatewayAgentHandle, "refresh" | "send" | "queue">> & {
  timeline?: Partial<Pick<GatewayAgentHandle["timeline"], "subscribe">> & {
    refetch?: (options?: GatewayTimelineOptions) => Promise<TestPage>;
  };
};

// A history page as a test writes it: unless it says more, one page that holds
// the whole conversation.
export type TestPage = Partial<GatewayTimelinePage> & Pick<GatewayTimelinePage, "entries">;
export const historyPage = (page: TestPage): GatewayTimelinePage =>
  ({ epoch: "epoch", reset: false, window: { maxSeq: page.entries.length }, startCursor: null, hasOlder: false, ...page });

// The parts of the Paseo API a test uses. A member a test does not give throws
// when called, so a test fails at the call rather than on a quiet wrong answer.
export type PaseoParts = {
  config?: Partial<GatewayPaseo["config"]>;
  providers?: Partial<GatewayPaseo["providers"]>;
  agents?: { list?: GatewayPaseo["agents"]["list"]; ref?: (agent: string) => AgentParts };
};

export function paseoHost(parts: PaseoParts = {}): GatewayPaseo {
  const missing = (member: string) => () => { throw new UnexpectedHostCall(member); };
  const ref = (agent: string): GatewayAgentHandle => {
    const handle = parts.agents?.ref?.(agent);
    const refetch = handle?.timeline?.refetch;
    return {
      refresh: handle?.refresh ?? missing(`agents.ref(${agent}).refresh`),
      send: handle?.send ?? missing(`agents.ref(${agent}).send`),
      timeline: {
        refetch: refetch ? async options => historyPage(await refetch(options)) : missing(`agents.ref(${agent}).timeline.refetch`),
        subscribe: handle?.timeline?.subscribe ?? missing(`agents.ref(${agent}).timeline.subscribe`),
      },
      queue: handle?.queue ?? { list: missing(`agents.ref(${agent}).queue.list`) },
    };
  };
  return {
    config: { get: parts.config?.get ?? missing("config.get") },
    providers: { snapshot: parts.providers?.snapshot ?? missing("providers.snapshot") },
    agents: { list: parts.agents?.list ?? missing("agents.list"), ref },
  };
}

// The Paseo client's own error for a call on a connection that has closed.
export const connectionLost = () => Object.assign(new Error("Connection closed"), { code: "DAEMON_CONNECTION_LOST" });

// `paseo` as Paseo 0.23 hands it to a request: once `close` is called, as when
// the request is answered, every call on it fails and those under way do too.
export function requestPaseo(paseo: GatewayPaseo): { paseo: GatewayPaseo; close(): void } {
  const closing = new AbortController();
  const during = <T>(work: () => Promise<T>) => new Promise<T>((resolve, reject) => {
    const closed = () => { reject(connectionLost()); };
    if (closing.signal.aborted) { closed(); return; }
    const answer = work();
    closing.signal.addEventListener("abort", closed, { once: true });
    answer.finally(() => { closing.signal.removeEventListener("abort", closed); }).then(resolve, reject);
  });
  const { access } = paseo;
  return { close: () => { closing.abort(); }, paseo: {
    ...access ? { access: { status: () => during(() => access.status()) } } : {},
    config: { get: () => during(() => paseo.config.get()) },
    providers: { snapshot: () => during(() => paseo.providers.snapshot()) },
    agents: { list: options => during(() => paseo.agents.list(options)), ref: id => {
      const { refresh, send, timeline, queue } = paseo.agents.ref(id);
      return {
        refresh: () => during(refresh), send: (text, options) => during(() => send(text, options)),
        ...queue ? { queue: { list: () => during(() => queue.list()) } } : {},
        timeline: { refetch: options => during(() => timeline.refetch(options)),
          subscribe: () => { throw new UnexpectedHostCall("a subscription on a request's connection"); } },
      };
    } },
  } };
}
// What a request of an account brings on Paseo 0.23: its connection, and the
// permissions it came with. `current` is what the account holds when asked
// again, such as after its owner took one away.
export const OWNER = ["daemon.manage", "workspace.read", "workspace.write"];
export const requestOf = (paseo: GatewayPaseo, permissions: readonly string[] = OWNER,
  current: () => readonly string[] = () => permissions): HandlerContext => ({ account: { permissions },
  paseo: { ...paseo, access: { status: async () => ({ currentAccount: { permissions: current() } }) } } });

// Paseo's own answer to a call the account may not make.
export const accessRefused = () =>
  Object.assign(new Error("denied"), { requestId: "request", userMessage: "denied", code: "access_denied" });

// A connection its request has already left.
export function closedPaseo(): GatewayPaseo {
  const request = requestPaseo(paseoHost());
  request.close();
  return request.paseo;
}

// The message queue of a conversation with nothing waiting in Paseo.
export const emptyQueue: NonNullable<GatewayAgentHandle["queue"]> = { list: async () => ({ items: [] }) };

// Conversation "a" as the host's agent refresh returns it: an idle Claude
// conversation in `home` with a native session and context over the default
// threshold.
export const hostAgent = (home: string): GatewayAgentRefetch => ({ agent: { id: "a", provider: "claude", cwd: home, title: null,
  labels: {}, status: "idle", activeTurn: null, pendingPermissions: [], lastUserMessageAt: new Date(1000).toISOString(),
  persistence: { sessionId: "native-a" }, lastUsage: { contextWindowUsedTokens: 210_000 } } });

// The plugin's entry started on `server` as Paseo starts it, on fake time: its
// wall clock, its timers and its files are `clock`'s (a fresh test clock unless
// given), so the entry never falls back to the real ones and the clock records
// its disk work; `timers` may only wrap the clock's own fake timers, to observe
// them, and `files` the clock's recorded files, to hold a step before a call
// reaches them. A start the host refuses throws
// here, as it does for Paseo. The release is registered with `scope` and is
// the returned stop: one release per start, however often it is called, so a
// test may stop the plugin itself and await it.
export function startEntry(scope: CleanupScope, server: ServerHost,
  { clock = testClock(), timers = fake => fake, files = recorded => recorded, log }: {
    clock?: TestClock; timers?: (fake: Timers) => Timers; files?: (recorded: Files) => Files;
    log: (subject: string, error: unknown) => void;
  }): () => Promise<void> {
  const release = contribute(server, { now: clock.now, timers: timers(clock.timers), files: files(clock.files), log });
  let stopping: Promise<void> | undefined;
  const stop = () => stopping ??= release();
  scope.defer(stop);
  return stop;
}
