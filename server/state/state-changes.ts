import type { State, StoredOperation } from "./model";
import { publicOperation } from "./operation-identity";

// JSON with object keys in sorted order, so two records with the same fields in
// a different key order serialize alike. The store reads records from a file,
// whose key order this release does not control.
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, entry: unknown) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return entry;
    const record = entry as Record<string, unknown>;
    return Object.fromEntries(Object.keys(record).sort().map(key => [key, record[key]]));
  });
}

// Every field the operation RPC returns is shown except updatedAt, which the
// worker moves while an operation is worked on. The fields the store keeps only
// for the worker are not in the projection at all, so saving them must not make
// a screen read again.
function shownOperation(operation: StoredOperation) {
  const shown: Partial<ReturnType<typeof publicOperation>> = { ...publicOperation(operation) };
  delete shown.updatedAt;
  return shown;
}

// What one state holds of a conversation. The arrays are the group's own.
type Group = { disabled: boolean; jobs: State["jobs"]; operations: State["operations"] };
const nothingStored = (): Group => ({ disabled: false, jobs: [], operations: [] });

// Every save compares two whole states, so each is walked once here instead of
// once per conversation.
function groupByConversation(state: State): Map<string, Group> {
  const groups = new Map<string, Group>();
  const groupOf = (agentId: string) => {
    const known = groups.get(agentId);
    if (known) return known;
    const group = nothingStored();
    groups.set(agentId, group);
    return group;
  };
  for (const agentId of state.disabled) groupOf(agentId).disabled = true;
  for (const job of state.jobs) groupOf(job.agentId).jobs.push(job);
  for (const operation of state.operations) groupOf(operation.agentId).operations.push(operation);
  return groups;
}

function shown({ disabled, jobs, operations }: Group = nothingStored()): string {
  return canonical({
    disabled,
    // A conversation's reservation is shown as a whole, so every field counts.
    jobs,
    operations: operations.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)).map(shownOperation),
  });
}

// The conversations whose shown state differs between two saved states, or
// null when what was saved before is not known.
export function changedConversations(before: State | null, after: State): string[] | null {
  if (!before) return null;
  const old = groupByConversation(before), saved = groupByConversation(after);
  return [...new Set([...old.keys(), ...saved.keys()])]
    .filter(id => shown(old.get(id)) !== shown(saved.get(id))).sort();
}

type StateEvent = { agentId: string | null; revision: number };
type Context = {
  push(event: StateEvent): Promise<void>;
  signal: AbortSignal;
};
interface Subscriber extends Context {
  agentId?: string;
  onAbort: () => void;
  open: boolean;
  resolve(): void;
  reject(error: unknown): void;
}
// How a subscription ends: quietly (abort or stop), or with the failure of a
// push that was sent while it was open. Wrapped so a rejection with `undefined`
// is still told apart from a quiet end.
type End = { error: unknown };

export type StateChanges = {
  saved(before: State | null, after: State): void;
  settingsChanged(): void;
  subscribe(input: { agentId?: string }, context: Context): Promise<void>;
  stop(): void;
};

export function createStateChanges(): StateChanges {
  // One revision per plugin instance, so events from one instance can be told
  // apart and ordered. It starts again when the plugin restarts; nothing reads
  // it as a version of the state, which screens always read again in full.
  let revision = 0;
  let stopped = false;
  const subscribers = new Set<Subscriber>();

  // The one way a subscription ends: removes it, stops listening for its abort,
  // and settles its promise once. Anything that happens afterwards, such as a
  // push sent earlier settling late, does nothing.
  function close(subscriber: Subscriber, failure?: End) {
    if (!subscriber.open) return;
    subscriber.open = false;
    subscribers.delete(subscriber);
    subscriber.signal.removeEventListener("abort", subscriber.onAbort);
    if (failure) subscriber.reject(failure.error);
    else subscriber.resolve();
  }

  // A push that fails while the subscription is open ends it with that error:
  // the host closes the screen's subscription, which then knows it is not live.
  // A rejection after its signal aborted or it was closed is the expected end
  // of a push already in flight, so it changes nothing. A synchronous throw is
  // the same failure as a rejected promise.
  function send(subscriber: Subscriber, event: StateEvent) {
    if (!subscriber.open) return;
    let pushed: Promise<void>;
    try {
      pushed = subscriber.push(event);
    } catch (error) {
      close(subscriber, { error });
      return;
    }
    pushed.catch((error: unknown) => {
      if (subscriber.signal.aborted || !subscriber.open) return;
      close(subscriber, { error });
    });
  }

  function publish(events: StateEvent["agentId"][]) {
    if (stopped || events.length === 0) return;
    // Every event of one save shares the revision it moved on to, so a screen
    // reading after the save sees one coherent change.
    revision++;
    for (const subscriber of [...subscribers]) {
      for (const agentId of events) {
        // A subscription narrowed to one conversation skips the others'
        // events; the null event ("read everything") always reaches it.
        if (agentId !== null && subscriber.agentId !== undefined && subscriber.agentId !== agentId) continue;
        send(subscriber, { agentId, revision });
      }
    }
  }

  return {
    saved(before, after) {
      const changed = changedConversations(before, after);
      // Without the state it replaced, anything may have changed.
      if (changed === null) publish([null]);
      else publish(changed);
    },
    settingsChanged() {
      publish([null]);
    },
    subscribe(input, { push, signal }) {
      if (stopped || signal.aborted) return Promise.resolve();
      return new Promise<void>((resolve, reject) => {
        const subscriber: Subscriber = {
          agentId: input.agentId, push, signal, open: true, resolve, reject,
          onAbort: () => close(subscriber),
        };
        subscribers.add(subscriber);
        signal.addEventListener("abort", subscriber.onAbort, { once: true });
        // A subscription made again after a reconnect starts by asking its
        // screen to read everything, because the host replays nothing missed.
        // It carries the current revision without moving it on, and is pushed
        // while `subscribe` runs, so its failure settles this promise at once.
        send(subscriber, { agentId: null, revision });
      });
    },
    stop() {
      stopped = true;
      for (const subscriber of [...subscribers]) close(subscriber);
    },
  };
}
