import { MINUTE_MS, SECOND_MS } from "../shared/units";
import { systemClockTimers, type ClockTimers } from "./clock";

export const SESSION_POLL_MS = 10 * SECOND_MS; // safety poll while the surface is active
export const SESSION_BACKOFF_MS = 30 * SECOND_MS; // after SESSION_BACKOFF_FAILURES consecutive failures
export const SESSION_BACKOFF_FAILURES = 3;
// Bound for an operation that is never found. Changes arrive through the
// subscription; a surface without one reads at the status safety cadence.
export const OPERATION_LOOKUP_MS = 30 * SECOND_MS;
export const DIRECTORY_REFRESH_MS = 5 * MINUTE_MS; // directory safety refresh
// The network delay a status read may add on top of its poll and still count as on time.
export const POLL_JITTER_MS = 5 * SECOND_MS;
// Status tolerates one missed poll plus network jitter: a read stays fresh this long,
// and a refresh still pending this long is reported as not refreshed.
export const STATUS_FRESH_MS = 2 * SESSION_POLL_MS + POLL_JITTER_MS;

export type PollEvent = "success" | "failure" | "focus" | "reconnect";

export interface SessionSignals {
  /** A status read that succeeds after failures says the host is reachable again. */
  onSessionRecovered(listener: () => void): () => void;
  /** A detected reconnect refreshes every mounted status control. */
  onHostReconnected(listener: (source?: AbortSignal) => void): () => void;
  /** A host read for conversation discovery failed; the next host event announces a reconnect. */
  hostFailed(): void;
  hostReconnected(source?: AbortSignal): void;
  sessionFailures(key: string): { count(): number; record(event: PollEvent): void };
}

export function createSessionSignals(timers: Pick<ClockTimers, "setTimeout">): SessionSignals {
  const failuresBySession = new Map<string, number>();
  const recoveryListeners = new Set<() => void>();
  const reconnectListeners = new Set<(source?: AbortSignal) => void>();
  let awaitingHost = false;

  // Every state change happens when its event is recorded; only the recovery's
  // notification waits for a later task, after the read that recorded it has
  // resolved, as TanStack Query defers its own notifications. Recoveries
  // recorded before it runs share it; one recorded once it has begun gets a
  // task of its own. Each set is copied before it is told, so a listener added
  // while the sets are told waits for the next event.
  let recoveryPending = false;
  const deliver = () => {
    recoveryPending = false;
    const recoveries = [...recoveryListeners];
    const reconnects = [...reconnectListeners];
    for (const listener of recoveries) listener();
    for (const listener of reconnects) listener();
  };
  const recovered = () => {
    if (recoveryPending) return;
    recoveryPending = true;
    timers.setTimeout(deliver, 0);
  };

  // A status poll that recovers after failures is a reconnect signal for
  // discovery: the read records that change at once, and the notification
  // follows on a later task.
  const onSessionRecovered = (listener: () => void) => {
    recoveryListeners.add(listener);
    return () => { recoveryListeners.delete(listener); };
  };

  // A detected reconnect refreshes every mounted status control.
  const onHostReconnected: SessionSignals["onHostReconnected"] = listener => {
    reconnectListeners.add(listener);
    return () => { reconnectListeners.delete(listener); };
  };

  // A host read for discovery failed: the next host event is the reconnect.
  // It announces the outage once; a later host event in the same outage does
  // not tell the controls again.
  const hostFailed = () => {
    awaitingHost = true;
  };

  // The host is reachable again: this outage is announced, and every
  // conversation starts over from the ten-second poll. Both kinds of evidence
  // make this change at once, before anyone is told.
  const reconnected = () => {
    awaitingHost = false;
    failuresBySession.clear();
  };

  // A host event after discovery's failure, announced once per outage and told
  // to every status control at once.
  const hostReconnected: SessionSignals["hostReconnected"] = source => {
    if (!awaitingHost) return;
    reconnected();
    for (const listener of [...reconnectListeners]) listener(source);
  };

  // Every control of one conversation shares its backoff, however many are mounted.
  const sessionFailures = (key: string) => ({
    count: () => failuresBySession.get(key) ?? 0,
    record(event: PollEvent) {
      const previous = failuresBySession.get(key) ?? 0;
      const next = pollFailures(previous, event);
      if (next === 0) failuresBySession.delete(key);
      else failuresBySession.set(key, next);
      if (event === "success" && previous > 0) {
        // The read that sees the host again is a reconnect, made now so a
        // failure recorded after it keeps its count. The read has already
        // succeeded; telling the listeners inside it would let their work fail
        // that read, so they are told on a later task.
        reconnected();
        recovered();
      }
    },
  });

  return { onSessionRecovered, onHostReconnected, hostFailed, hostReconnected, sessionFailures };
}

export function pollFailures(previous: number, event: PollEvent): number {
  return event === "failure" ? previous + 1 : 0;
}

// The client shares one set of signals on the real timers.
export const { onSessionRecovered, onHostReconnected, hostFailed, hostReconnected, sessionFailures } =
  createSessionSignals(systemClockTimers);

export function sessionPollDelay(input: { active: boolean; failures: number }): number | false {
  if (!input.active) return false;
  return input.failures >= SESSION_BACKOFF_FAILURES ? SESSION_BACKOFF_MS : SESSION_POLL_MS;
}

// A failed read would otherwise stay failed until the next change; a live
// subscription refreshes the list on every change, and without one the list has
// nothing else.
export function listPollDelay(input: { live: boolean; active: boolean; failed: boolean }): number | false {
  if (!input.active) return false;
  return !input.live || input.failed ? SESSION_POLL_MS : false;
}

// Changes arrive through the subscription; this lookup only covers a surface
// without one, at the status safety cadence, until a missing record is given up.
export function operationPollDelay(input: {
  active: boolean; failures: number; found: boolean; pending: boolean; elapsed: number;
}): number | false {
  if (!input.active) return false;
  if (input.found && !input.pending) return false;
  if (!input.found && input.elapsed >= OPERATION_LOOKUP_MS) return false;
  return sessionPollDelay({ active: input.active, failures: input.failures });
}

// The unit a countdown of `remaining` milliseconds counts in: its label's unit
// and the step of its ticks.
export function countdownUnitMs(remaining: number): number {
  return remaining <= MINUTE_MS ? SECOND_MS : MINUTE_MS;
}

export function countdownTickDelay(remaining: number | null): number | null {
  if (remaining === null || remaining <= 0) return null;
  const unit = countdownUnitMs(remaining);
  return ((remaining - 1) % unit) + 1;
}

export function nextRenderAt(input: {
  now: number; dueAt?: number | null; deadlines?: ReadonlyArray<number | null | undefined>;
}): number | null {
  const { now, dueAt, deadlines = [] } = input;
  const times: number[] = [];
  if (dueAt !== null && dueAt !== undefined && dueAt > now) {
    const tick = countdownTickDelay(dueAt - now);
    if (tick !== null) times.push(now + tick);
  }
  for (const deadline of deadlines)
    if (deadline !== null && deadline !== undefined && deadline > now) times.push(deadline);
  return times.length ? Math.min(...times) : null;
}

export type DirectoryTrigger = "mount" | "reconnect" | "visible" | "interval";

export function directoryRefreshDelay(input: { trigger: DirectoryTrigger; active: boolean }): number | false {
  if (!input.active) return false;
  return input.trigger === "interval" ? DIRECTORY_REFRESH_MS : 0;
}

export function surfaceActive(appState: string | null | undefined): boolean {
  return appState !== "background" && appState !== "inactive";
}
