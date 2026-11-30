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
  /** Notify every subscriber now (e.g. the app returned to the foreground), then reschedule. */
  notify(): void;
  now(): number;
}

type Subscriber = {
  listener: (now: number) => void;
  nextAt: (now: number) => number | null;
  next?: number | null;
};

export const systemClockTimers: ClockTimers = {
  now: () => Date.now(),
  setTimeout: (callback, ms) => globalThis.setTimeout(callback, ms),
  clearTimeout: handle => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export function createSharedClock(timers: Partial<ClockTimers> = {}): SharedClock {
  const clock: ClockTimers = { ...systemClockTimers, ...timers };
  const subscribers = new Set<Subscriber>();
  let handle: unknown = null;
  let scheduledAt: number | null = null;

  // Recompute each boundary and arm one timer for the earliest, all at `now`.
  // A subscriber told in this wake may report a boundary already at or before
  // `now` until it renders, so that boundary is dropped instead of armed again.
  const schedule = (now: number, delivered?: ReadonlySet<Subscriber>) => {
    let at: number | null = null;
    for (const subscriber of subscribers) {
      if (delivered?.has(subscriber)) {
        const next = subscriber.nextAt(now);
        subscriber.next = next !== null && next > now ? next : null;
      } else if (subscriber.next == null || subscriber.next > now) {
        // An overdue boundary is still undelivered: keep it so the timer runs at once.
        subscriber.next = subscriber.nextAt(now);
      }
      if (subscriber.next !== null && (at === null || subscriber.next < at)) at = subscriber.next;
    }
    if (at === scheduledAt && (at === null || at > now)) return;
    if (handle !== null) clock.clearTimeout(handle);
    handle = null;
    scheduledAt = at;
    if (at !== null) handle = clock.setTimeout(fire, Math.max(0, at - now));
  };

  const reschedule = () => schedule(clock.now());

  // A wake reads the clock once, so the boundaries it keeps and the time the
  // listeners see agree. Collect the due subscribers and their boundaries
  // first, arm the next timer before telling anyone, then deliver in order: a
  // listener that throws reaches the caller, but the clock is already armed.
  const wake = (due: (subscriber: Subscriber, now: number) => boolean) => {
    const now = clock.now();
    const delivered: Subscriber[] = [];
    for (const subscriber of subscribers) {
      if (!due(subscriber, now)) continue;
      subscriber.next = null;
      delivered.push(subscriber);
    }
    schedule(now, new Set(delivered));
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

  return { subscribe, reschedule, notify, now: () => clock.now() };
}

export const sharedClock: SharedClock = createSharedClock();
