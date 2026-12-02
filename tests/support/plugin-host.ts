import assert from "node:assert/strict";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { ZodType } from "zod";
import type { CleanupScope } from "./scope";
import type { Settings } from "../../shared/settings";
import { present } from "./present";

type Handler = (payload: never, context: never) => unknown;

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

// A registration the host refuses, or a release it makes fail: `name` is a
// hook's name or a handler's contract name, `error` what is thrown.
export type HostFault = { name: string; error: unknown };

// A plugin host with only the current registration API. It records each hook,
// RPC and subscription handler the plugin adds (each handler is called with its
// input parsed as Paseo parses it), how often each hook's cleanup
// ran, and the plugin's settings listeners, which `settingsChanged()` calls as
// the host does when the settings change, and how often a listener's cleanup
// ran. With `settings`, the plugin's settings read as ready with those values;
// without, they are still loading. `refuse` makes the registration of one hook
// or handler throw, as a host that refuses it does; `failRelease` makes one
// hook's cleanup throw once it has counted the call. As in Paseo, a handler
// and the settings registration give the plugin no cleanup: the host owns them.
export function pluginHost(settings?: Settings, { refuse, failRelease }: { refuse?: HostFault; failRelease?: HostFault } = {}) {
  const hooks = new Map<string, { handler: Handler; stops: number }>();
  const handlers = new Map<string, Handler>();
  const settingsListeners = new Set<() => unknown>();
  let listenerReleases = 0;
  const server = {
    registerSettings: () => ({
      read: async () => settings ? { status: "ready", revision: "1", values: settings } : { status: "loading" },
      subscribe: (listener: () => unknown) => {
        settingsListeners.add(listener);
        return () => { settingsListeners.delete(listener); listenerReleases++; };
      },
    }),
    addHook: (name: string, handler: Handler) => {
      assert(!hooks.has(name), `${name} is registered once`);
      if (refuse?.name === name) throw refuse.error;
      const hook = { handler, stops: 0 };
      hooks.set(name, hook);
      return () => {
        hook.stops++;
        if (failRelease?.name === name) throw failRelease.error;
      };
    },
    // Paseo's plugin process parses the input with the contract's schema
    // before the handler runs and refuses it when that fails: a request's
    // asynchronously, a subscription's (a contract with an event) at once.
    handle: (contract: { name: string; input: ZodType; event?: ZodType }, handler: Handler) => {
      assert(!handlers.has(contract.name), `${contract.name} is handled once`);
      if (refuse?.name === contract.name) throw refuse.error;
      handlers.set(contract.name, contract.event
        ? (payload: unknown, context: never) => handler(contract.input.parse(payload) as never, context)
        : async (payload: unknown, context: never) => handler(await contract.input.parseAsync(payload) as never, context));
    },
  } as unknown as PluginServerContext;
  return {
    server,
    hooks,
    hook: <T>(name: string) => present(hooks.get(name), `the ${name} hook`).handler as unknown as T,
    handler: <T>(name: string) => present(handlers.get(name), `the ${name} handler`) as unknown as T,
    settingsChanged() { for (const listener of settingsListeners) listener(); },
    // Settings listeners still registered, and cleanups of one that ran.
    get settingsListeners() { return settingsListeners.size; },
    get listenerReleases() { return listenerReleases; },
  };
}
