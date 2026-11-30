// One timer for every mounted control, set for the next visible change instead of ticking every second.
// A boundary renders only the controls whose own display changes at it.
export interface ClockTimers {
  now(): number;
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface SharedClock {
  /** `nextAt(now)` returns the absolute time this subscriber next needs a render, or null for none. */
  subscribe(listener: (now: number) => void, nextAt: (now: number) => number | null): () => void;
  /** Recompute the earliest boundary after a subscriber's inputs changed (call after each render). */
  reschedule(): void;
  /** Arm the next timer, then tell every current subscriber now, in order (e.g. the app returned to the foreground). A listener that throws ends that round; the timer is already armed. */
  notify(): void;
  now(): number;
}

type Subscriber = {
  listener: (now: number) => void;
  nextAt: (now: number) => number | null;
  next?: number | null;
  /** The `now` this subscriber was last told at; none before its first delivery. */
  deliveredAt?: number;
};

export const systemClockTimers: ClockTimers = {
  now: () => Date.now(),
  setTimeout: (callback, ms) => globalThis.setTimeout(callback, ms),
  clearTimeout: handle => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export function createSharedClock(timers: ClockTimers): SharedClock {
  const subscribers = new Set<Subscriber>();
  let handle: unknown = null;
  let scheduledAt: number | null = null;

  // Recompute each boundary and arm one timer for the earliest, all at `now`.
  // A boundary still ahead is always armed. A newly computed boundary that has
  // passed is armed only if it is later than the time its control was last
  // told: one at or before it is the boundary the control has not rendered
  // yet, so it is never armed again, inside a wake or between.
  const schedule = (now: number) => {
    let at: number | null = null;
    for (const subscriber of subscribers) {
      // An overdue boundary is still undelivered: keep it so the timer runs at once.
      if (subscriber.next == null || subscriber.next > now) {
        const next = subscriber.nextAt(now);
        const told = next != null && next <= now && subscriber.deliveredAt !== undefined && next <= subscriber.deliveredAt;
        subscriber.next = told ? null : next;
      }
      if (subscriber.next != null && (at === null || subscriber.next < at)) at = subscriber.next;
    }
    if (at === scheduledAt && (at === null || at > now)) return;
    if (handle !== null) timers.clearTimeout(handle);
    handle = null;
    scheduledAt = at;
    if (at !== null) handle = timers.setTimeout(fire, Math.max(0, at - now));
  };

  const reschedule = () => schedule(timers.now());

  // A wake reads the clock once, so the boundaries it keeps and the time the
  // listeners see agree. Collect the due subscribers and their boundaries
  // first, arm the next timer before telling anyone, then deliver in order: a
  // listener that throws reaches the caller, but the clock is already armed.
  const wake = (due: (subscriber: Subscriber, now: number) => boolean) => {
    const now = timers.now();
    const delivered: Subscriber[] = [];
    for (const subscriber of subscribers) {
      if (!due(subscriber, now)) continue;
      subscriber.next = null;
      subscriber.deliveredAt = now;
      delivered.push(subscriber);
    }
    schedule(now);
    for (const subscriber of delivered) subscriber.listener(now);
  };
  const notify = () => wake(() => true);
  const fire = () => {
    handle = null;
    scheduledAt = null;
    // A boundary renders only the controls due by now; an early timer renders none.
    wake((subscriber, now) => subscriber.next != null && subscriber.next <= now);
  };

  const subscribe = (listener: (now: number) => void, nextAt: (now: number) => number | null) => {
    const subscriber = { listener, nextAt };
    subscribers.add(subscriber);
    reschedule();
    return () => {
      if (subscribers.delete(subscriber)) reschedule();
    };
  };

  return { subscribe, reschedule, notify, now: () => timers.now() };
}

export const sharedClock: SharedClock = createSharedClock(systemClockTimers);
