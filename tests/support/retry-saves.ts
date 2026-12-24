import assert from "node:assert/strict";
import type { State } from "../../server/state/model";
import type { Call, TestClock } from "./test-clock";

// A retry's save, as a fixture notes it when the state it lands commits: the
// saved time and when the save committed, on the clock's elapsed time, and
// where the call record stood then, so what the worker did after the save is
// told apart from what it did before by record order, not by time alone.
export type RetrySave = { at: number; committedAt: number; anchor: number };

// The retry saves of the operations the scheduler's worker runs, and the check
// of a retry's wake-up from its save, for the scheduler and the worker fixtures
// alike. A fixture calls `note` with the state before and after each commit.
export function retrySaves(clock: TestClock, calls: Call[]) {
  const saves = new Map<string, RetrySave[]>();
  const savesOf = (id: string) => saves.get(id) ?? [];
  return {
    // Notes each operation whose saved retry time this commit changed.
    note(before: State, after: State) {
      for (const operation of after.operations) {
        const was = before.operations.find(entry => entry.id === operation.id)?.nextAttemptAt;
        if (operation.nextAttemptAt === undefined || operation.nextAttemptAt === was) continue;
        saves.set(operation.id, [...savesOf(operation.id), { at: clock.elapsedAt(operation.nextAttemptAt),
          committedAt: clock.timers.now(), anchor: calls.length }]);
      }
    },
    // Operation `id`'s `nth` retry save, once it has committed.
    async saved(id: string, nth = 0) {
      await clock.until(() => savesOf(id).length > nth);
      return savesOf(id)[nth];
    },
    // A retry's wake-up, from its save. The first `attempt` call recorded after
    // the save starts at the saved time, checked a millisecond before and at
    // it, or at once at the unchanged clock when the save committed after that
    // time. The state reads (`read`) the wake-up's own work makes are a
    // fixture's fact: `reads.beforeAttempt` between the save and that attempt,
    // and `reads.inTurn` in all once that moment's work has run. Every one is
    // at the saved time, so a scan before it, a second scan at it, or one
    // queued after the attempt fails.
    async wakesAt(save: RetrySave, attempt: string, reads: { beforeAttempt: number; inTurn: number }) {
      const due = Math.max(save.at, save.committedAt);
      const since = () => calls.slice(save.anchor);
      const attempted = clock.watch(clock.until(() => since().some(call => call.name === attempt)));
      if (due > clock.timers.now()) await clock.endsAt(attempted, due, `the retry's attempt, at its saved time ${due}`);
      else {
        await clock.to(due);
        assert.equal(attempted.at, due, `the retry's attempt, at once at ${due}, the save having landed after its time`);
      }
      const after = since();
      const readsUntil = (until: number) => after.slice(0, until).filter(call => call.name === "read").map(call => call.startedAt);
      assert.deepEqual(readsUntil(after.findIndex(call => call.name === attempt)), Array(reads.beforeAttempt).fill(due),
        "the wake-up's pass reads the state at the retry's time, none earlier and no other pass");
      assert.deepEqual(readsUntil(after.length), Array(reads.inTurn).fill(due), "no other pass reads the state in that turn");
    },
  };
}
