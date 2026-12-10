import { held, settleable } from "./gate";
import type { CleanupScope } from "./scope";
import { recorder, type Call, type TestClock } from "./test-clock";
import { modClock, type ModClock } from "./timers";

// Claude's Mod runtime as an observer sees it, for tests that register the
// observer (`registerObserver(on, configuration)`) and drive its hooks. It
// follows what was measured on Claude Code 2.1.337 and 2.1.339:
// - `$.fs.read` rejects a missing file, a directory and a permission failure
//   alike, with an error that has no `code`; only the message names the cause.
//   So the fake has no absent-file default: a read of a path never written
//   rejects, as on the runtime.
// - `$.clock` is the Mod clock adapter (tests/support/timers.ts).
// - A hook's `next(e)` runs the downstream on its first call only. A later
//   call is a cached call: it returns the first call's result, or throws its
//   error, without running anything.
// - A hook whose handler throws runs its `.catch` at once, with
//   `next.error = { kind: "throw", message, budget }` and `next.called`. The
//   runtime reports a budget; no expiry was observed on 2.1.339, so a test
//   expires one explicitly (`expire`), never by waiting.
// - The hook's answer is the handler's own result when it settles before any
//   catch runs; once the catch has run, the catch's result is the answer and
//   the handler's later result is discarded.
// Every capability call is recorded at its start and end on the test clock's
// elapsed time, so a test waits on and measures the observer's own work.
export const HOOK_BUDGET_MS = 15_000;

// The error a capability rejects with: a message and no code, as on the runtime.
export class ModCapabilityError extends Error {
  override readonly name = "ModCapabilityError";
}

// `next` as a handler and its catch receive it.
export type ModNext = ((event: unknown) => Promise<unknown>) & { called: boolean; error?: ModHookError };
export type ModHookError = { kind: "throw" | "expired"; message: string; budget: number };
// A hook handler or catch, as the observer registers it. A generator hook
// (`turn.step`) returns its generator.
type Handler = ($: ModCapabilities, event: Record<string, unknown>, next: ModNext | StepNext) => unknown;
// `next` as a generator hook receives it: delegating to it (`yield* next(e)`)
// runs the model request, and its result is what the delegation returns.
type StepDelegate = { [Symbol.asyncIterator](): StepDelegate; next(): Promise<IteratorResult<never, unknown>> };
type StepNext = (() => StepDelegate) & { called: boolean };
type Registration = { name: string; filter: Record<string, unknown> | null; handler: Handler; onError: Handler | null };
// What `step` drives: the generator a generator hook returns.
type StepGenerator = { next(): Promise<IteratorResult<unknown, unknown>> };
const isStepGenerator = (value: unknown): value is StepGenerator =>
  typeof value === "object" && value !== null && typeof Reflect.get(value, "next") === "function";

// One run of a hook: what the observer answered, and how its downstream ran.
export type HookRun = {
  // The delivered answer, or the delivered error.
  answer: Promise<unknown>;
  // Whether the answer has been delivered.
  readonly delivered: boolean;
  // Calls of `next(e)` and actual downstream executions, counted apart.
  readonly nextCalls: number;
  readonly executions: number;
  // The error the hook's catch ran with, once it has.
  readonly caught: ModHookError | null;
  // Expires the hook's budget now: its catch runs with an `expired` error,
  // unless the answer was already delivered or the catch already ran.
  expire(): void;
};

// A capability call a test holds: `reach` resolves once the call waits, and the
// call goes on, or rejects, when the test settles `released`.
type HeldCall = { reach: ReturnType<typeof settleable<void>>; released: ReturnType<typeof held<void>> };

export function modRuntime(clock: TestClock, scope: CleanupScope) {
  const calls: Call[] = [];
  const record = recorder(clock, calls);
  const files = new Map<string, string>();
  // Faults and holds armed for the next calls of a capability, by call name.
  const failing = new Map<string, string[]>();
  const holding = new Map<string, HeldCall[]>();
  // Readings armed for the next usage calls, resolved in place of the context.
  const readings: unknown[] = [];
  const writes: { path: string; text: string; at: number }[] = [];
  let contextTokens: number | undefined = 100_000;
  let sessionId = "native-1";
  let env: Record<string, string | undefined> = {};
  let settings: Record<string, unknown> = {};
  const registrations: Registration[] = [];
  const timeClock = modClock(clock);

  // The capability call named `name`: it waits at a hold the test armed for
  // it, then rejects with a fault the test armed, or does `work`.
  const capability = <A extends unknown[], R>(name: (...args: A) => string, work: (...args: A) => R) =>
    (...args: A): Promise<R> => {
      const named = name(...args);
      return record(named, async () => {
        const call = holding.get(named)?.shift();
        if (call) {
          call.reach.resolve();
          await call.released.promise;
        }
        const fault = failing.get(named)?.shift();
        if (fault !== undefined) throw new ModCapabilityError(fault);
        return work(...args);
      })();
    };
  const read = capability((path: string) => `fs.read ${path}`, (path: string) => {
    const text = files.get(path);
    if (text === undefined) throw new ModCapabilityError(`ENOENT: no such file or directory, open '${path}'`);
    return text;
  });
  const write = capability((path: string, _text: string) => `fs.write ${path}`, (path: string, text: string) => {
    files.set(path, text);
    writes.push({ path, text, at: clock.timers.now() });
  });
  // The runtime promises no shape, so a reading is unknown until the observer checks it.
  const usage = capability(() => "session.usage", (): unknown => readings.length ? readings.shift()
    : { context: { window: 1_000_000, ...(contextTokens === undefined ? {} : { tokens: contextTokens }) } });
  const id = capability(() => "session.id", () => sessionId);
  const getEnv = capability((_name: string) => "env.get", (name: string) => env[name]);
  const readSettings = capability(() => "settings.read", () => settings);
  const now = capability(() => "clock.now", () => clock.now());

  // `arm` (`after` or `every`), unless the test armed a fault for its next
  // call: then that call throws synchronously, as arming can on the runtime.
  function arming(name: string, arm: ModClock["after"]): ModClock["after"] {
    return (ms, callback) => {
      record.event(name);
      const fault = failing.get(name)?.shift();
      if (fault !== undefined) throw new ModCapabilityError(fault);
      return arm(ms, callback);
    };
  }

  // The capabilities a hook receives as `$`.
  const $: ModCapabilities = {
    fs: { read, write },
    session: { usage, id },
    env: { get: getEnv },
    settings: { read: readSettings },
    clock: { now, after: arming("clock.after", timeClock.after), every: arming("clock.every", timeClock.every) },
  };

  // The `on` the observer registers with: `on(name, [filter], handler)`, whose
  // result takes the hook's `.catch`.
  function on(name: string, ...rest: [Handler] | [Record<string, unknown>, Handler]) {
    const registration: Registration = rest.length === 1
      ? { name, filter: null, handler: rest[0], onError: null }
      : { name, filter: rest[0], handler: rest[1], onError: null };
    registrations.push(registration);
    return { catch(onError: Handler) { registration.onError = onError; } };
  }

  // The newest registration of `name` whose filter the event matches; an
  // observer of a new generation registers afresh.
  const registered = (name: string, event: Record<string, unknown>) =>
    registrations.findLast(entry => entry.name === name &&
      (!entry.filter || Object.entries(entry.filter).every(([key, value]) => event[key] === value)));

  // Runs hook `name` with `event` and the downstream `downstream` (what the
  // engine does next: the compaction, the command's default), as the runtime
  // does. A hook nothing registered runs its downstream directly.
  function run(name: string, event: Record<string, unknown>,
    downstream: (event: unknown) => Promise<unknown> = async () => ({})): HookRun {
    let nextCalls = 0, executions = 0, delivered = false;
    let first: Promise<unknown> | null = null;
    let caught: ModHookError | null = null;
    // The answer, held through the test's scope until the hook delivers it.
    const deliver = held<unknown>(scope), answer = deliver.promise;
    // Delivers `outcome` as the answer, unless one was delivered already.
    const from = (outcome: Promise<unknown>) => {
      outcome.then(value => { if (!delivered) { delivered = true; deliver.resolve(value); clock.changed(); } },
        (error: unknown) => { if (!delivered) { delivered = true; deliver.reject(error); clock.changed(); } });
    };
    const next: ModNext = Object.assign((value: unknown) => {
      nextCalls++;
      if (!first) {
        executions++;
        next.called = true;
        first = Promise.resolve().then(() => downstream(value));
      }
      return first;
    }, { called: false });
    const entry = registered(name, event);
    const state = () => ({ nextCalls, executions, caught, delivered });
    if (!entry) {
      from(next(event));
      return hookRun(answer, state, () => {});
    }
    const onError = entry.onError;
    const runCatch = (error: ModHookError) => {
      if (delivered || caught || !onError) return;
      caught = error;
      next.error = error;
      clock.changed();
      from(Promise.resolve().then(() => onError($, event, next)));
    };
    let own: Promise<unknown>;
    try {
      own = Promise.resolve(entry.handler($, event, next));
    } catch (error) {
      own = Promise.reject(error);
    }
    own.then(value => { if (!caught) from(Promise.resolve(value)); },
      (error: unknown) => {
        if (caught) return;
        if (onError) runCatch({ kind: "throw", message: messageOf(error), budget: HOOK_BUDGET_MS });
        else from(Promise.reject(error));
      });
    return hookRun(answer, state,
      () => runCatch({ kind: "expired", message: `hook ${name} exceeded its ${HOOK_BUDGET_MS} ms budget`, budget: HOOK_BUDGET_MS }));
  }

  function hookRun(answer: Promise<unknown>,
    state: () => { nextCalls: number; executions: number; caught: ModHookError | null; delivered: boolean },
    expire: () => void): HookRun {
    return {
      answer,
      get delivered() { return state().delivered; },
      get nextCalls() { return state().nextCalls; },
      get executions() { return state().executions; },
      get caught() { return state().caught; },
      expire,
    };
  }

  // Runs the generator hook `name` (`turn.step`), whose downstream is the
  // model request: `downstream` runs once the observer delegates to it, and
  // its result is the step's.
  async function step(name: string, event: Record<string, unknown>, downstream: () => Promise<unknown>) {
    const entry = registered(name, event);
    if (!entry) return downstream();
    const next: StepNext = Object.assign((): StepDelegate => {
      const delegate: StepDelegate = {
        [Symbol.asyncIterator]: () => delegate,
        next: async () => ({ done: true, value: await downstream() }),
      };
      return delegate;
    }, { called: false });
    const generator = entry.handler($, event, next);
    if (!isStepGenerator(generator)) throw new TypeError(`hook ${name} did not return a generator`);
    let result = await generator.next();
    while (!result.done) result = await generator.next();
    return result.value;
  }

  return {
    $, on, run, step, calls, files, writes,
    // Errors the observer's timer callbacks let reach the runtime.
    timerFailures: timeClock.failures,
    // When each call named `name` started, on the clock's elapsed time.
    startsOf: record.startsOf,
    started: record.started,
    // The next `count` calls named `name` (`fs.read /request`, `session.usage`)
    // reject with `message`.
    fail(name: string, message = `${name} failed`, count = 1) {
      const queue = failing.get(name) ?? [];
      for (let index = 0; index < count; index++) queue.push(message);
      failing.set(name, queue);
    },
    // The next usage reading resolves with `value`, such as a shape the
    // observer does not expect.
    reading(value: unknown) { readings.push(value); },
    // Holds the next call named `name` until the test releases it; `reached`
    // resolves once the call waits there.
    // `fail` ends that call with the capability's rejection instead, whatever
    // other calls of the capability run while it waits.
    hold(name: string) {
      const call: HeldCall = { reach: settleable<void>(), released: held<void>(scope) };
      const queue = holding.get(name) ?? [];
      queue.push(call);
      holding.set(name, queue);
      return { reached: call.reach.promise, release: () => call.released.resolve(),
        fail: (message = `${name} failed`) => call.released.reject(new ModCapabilityError(message)) };
    },
    // The context the next usage reading reports: a fill, or none after a reset.
    context(tokens: number | undefined) { contextTokens = tokens; },
    session(id: string) { sessionId = id; },
    environment(values: Record<string, string | undefined>) { env = values; },
    settings(values: Record<string, unknown>) { settings = values; },
  };
}
export type ModRuntime = ReturnType<typeof modRuntime>;
export type ModCapabilities = {
  fs: { read(path: string): Promise<string>; write(path: string, text: string): Promise<void> };
  session: { usage(): Promise<unknown>; id(): Promise<string> };
  env: { get(name: string): Promise<string | undefined> };
  settings: { read(): Promise<Record<string, unknown>> };
  clock: { now(): Promise<number>; after: ModClock["after"]; every: ModClock["every"] };
};

const messageOf = (error: unknown) => error instanceof Error ? error.message : String(error);
