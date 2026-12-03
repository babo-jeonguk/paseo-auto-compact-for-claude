import { settleable } from "./gate";

// A fake calls `changed()` whenever it records something a test may wait for:
// a stored state, a call it received. `until(done)` resolves once `done` holds,
// checked at once and again at every change, so a test waits for the state it
// needs instead of counting event-loop turns. A change that never comes fails
// at the test runner's bound. The condition is read at the change itself, so a
// state that holds only briefly is not missed.
export function changes() {
  type Waiter = { done: () => boolean; resolve: () => void; reject: (error: unknown) => void };
  const waiting = new Set<Waiter>();
  // Reads a wait's condition, at once and at every change alike, and says
  // whether the wait has ended.
  const check = (waiter: Waiter) => {
    let done: boolean;
    // A broken condition fails the waiting test, not the fake's caller.
    try { done = waiter.done(); } catch (error) { waiting.delete(waiter); waiter.reject(error); return true; }
    if (done) { waiting.delete(waiter); waiter.resolve(); }
    return done;
  };
  return {
    changed() {
      for (const waiter of waiting) check(waiter);
    },
    until(done: () => boolean): Promise<void> {
      const waiter = settleable<void>();
      const entry = { done, resolve: waiter.resolve, reject: waiter.reject };
      // Registered only if it has not ended at once, so a condition that
      // reports a change of its own does not read itself again.
      if (!check(entry)) waiting.add(entry);
      return waiter.promise;
    },
  };
}
