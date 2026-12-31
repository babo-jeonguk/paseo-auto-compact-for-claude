import { createScheduler } from "../../server/reservation/scheduler";
import { host, local, mapped, pending } from "../../server/runtime/deadline";
import type { CallerGateway, ExecutionContext, Gateway, Observation, Reached } from "../../server/state/model";

// The plugin's own gateway and a request's caller as one fake, for a test that
// does not tell their connections apart.
export type TestGateway = Gateway & TestCaller;
type TestCaller = Omit<CallerGateway, "providers" | "reach"> & Partial<Pick<CallerGateway, "providers" | "reach">> &
  Pick<Gateway, "refresh">;

export const reachedAgent = (agent: Observation, shown?: () => boolean): Reached => ({
  closed: shown !== undefined,
  observe: () => pending(local("observer"), Promise.resolve(agent)),
  shown: () => pending(host("config"), Promise.resolve(shown?.() ?? false)),
});
type Options = Parameters<typeof createScheduler>[0];

// The requests of `caller`, each made anew as Paseo hands it over, answered
// with what the test looks at.
export function requestsOf({ requests }: Pick<ReturnType<typeof createScheduler>, "requests">, caller: TestCaller) {
  const request = () => requests({ providers: async () => [], ...caller,
    reach: caller.reach ?? (id => mapped(caller.refresh(id), agent => agent && reachedAgent(agent))) });
  type Requests = ReturnType<typeof request>;
  return {
    session: async (agentId: string) => (await request().session(agentId)).row,
    list: async () => (await request().list()).rows,
    operation: async (...input: Parameters<Requests["operation"]>) => (await request().operation(...input)).operation,
    toggle: (...input: Parameters<Requests["toggle"]>) => request().toggle(...input),
    skip: (...input: Parameters<Requests["skip"]>) => request().skip(...input),
    undoSkip: (...input: Parameters<Requests["undoSkip"]>) => request().undoSkip(...input),
    compactNow: (...input: Parameters<Requests["compactNow"]>) => request().compactNow(...input),
  };
}

// A scheduler whose requests all come from the caller its gateway also plays.
// Nobody subscribes to its changes unless the test gives them.
export function schedulerWithCaller(options: Omit<Options, "gateway" | "changes"> & Partial<Pick<Options, "changes">> & { gateway: TestGateway }) {
  const scheduler = createScheduler({ changes: { subscribe: async () => {} }, ...options });
  return { ...scheduler, ...requestsOf(scheduler, options.gateway) };
}

// An attempt as a test writes it. Without a caller of its own, its send is
// bounded by nobody and nobody waits for it.
export type TestExecution = Omit<ExecutionContext, "sendUntil" | "submitted"> &
  Partial<Pick<ExecutionContext, "sendUntil" | "submitted">>;
export const executionOf = (given: TestExecution): ExecutionContext =>
  ({ sendUntil: () => Infinity, submitted: () => {}, ...given });
