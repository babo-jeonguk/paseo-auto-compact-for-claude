import type { ModFault } from "../../shared/observer";
import type { Reporter } from "../runtime/report";

// A fault the Claude observer (the Mod) recorded in a launch's ledger, as the
// intake below reports it: once per launch and
// fault ID. Its message names the launch, stage, kind, the Mod's own message,
// the fault ID and `called`, so two faults never share a reporter signature.
export class ObserverModFault extends Error {
  readonly launchId: string;
  readonly generation: string;
  readonly faultId: string;
  readonly stage: string;
  readonly kind: string;
  readonly at: number;
  declare readonly operationId?: string;
  declare readonly preparation?: string;
  declare readonly called?: boolean;
  constructor(launchId: string, fault: ModFault) {
    // The launch comes from the folder, not the fault, so the same fault under
    // two launches gets two messages and the reporter keeps both.
    const called = fault.called === undefined ? "" : `, called: ${fault.called}`;
    super(`Claude observer fault in launch ${launchId}: ${fault.stage} ${fault.kind}: ${fault.message} (fault ${fault.id}${called})`);
    this.launchId = launchId;
    this.generation = fault.generation;
    this.faultId = fault.id;
    this.stage = fault.stage;
    this.kind = fault.kind;
    this.at = fault.at;
    if (fault.operationId !== undefined) this.operationId = fault.operationId;
    if (fault.preparation !== undefined) this.preparation = fault.preparation;
    if (fault.called !== undefined) this.called = fault.called;
  }
}
// The Mod dropped faults past its limit: `increase` more than the intake had
// reported for the count the generation `since` started, `total` in all.
export class ObserverModFaultsDropped extends Error {
  constructor(readonly launchId: string, readonly since: string, readonly increase: number, readonly total: number) {
    super(`Claude observer dropped ${increase} of ${total} faults in launch ${launchId} since generation ${since}`);
  }
}
// A launch's ledger carries a fault list that is not valid, found by the
// server's reader or by the Mod's own restore.
export class ObserverFaultRecordInvalid extends Error {
  constructor(readonly launchId: string) {
    super(`Claude observer fault record in launch ${launchId} is invalid`);
  }
}

// What a ledger read hands the intake as soon as the ledger decodes (design
// 2.4): the launch the folder names, the ledger's generation, its faults and
// dropped count, and whether its fault list failed the schema.
export type ModFaultSnapshot = {
  launchId: string;
  // The ledger's generation, or null when it names none.
  generation: string | null;
  faults: ModFault[];
  faultsDropped: number;
  faultsDroppedSince: string | null;
  invalid: boolean;
};

export interface ModFaultIntake {
  take(subject: string, snapshot: ModFaultSnapshot): void;
  forget(launchId: string): void;
}

// What one launch's reads have reported so far: the fault IDs already reported,
// the highest dropped count reported for each generation that started a count,
// and whether the invalid-record report went out. A launch has few distinct
// faults, and a bound would let a delayed read re-report one, so nothing here
// is capped within the launch's life.
type LaunchState = {
  reported: Set<string>;
  dropped: Map<string, number>;
  invalidReported: boolean;
};

// Design table I, one row per condition. Overlapping and out-of-order ledger
// reads cannot interleave inside a call, so each fault, count and invalid list
// is reported at most once per launch.
export function createModFaultIntake({ reporter }: { reporter: Reporter }): ModFaultIntake {
  const launches = new Map<string, LaunchState>();
  // A launch pruning removed stays forgotten for the process's life, so a read
  // of its ledger that was already under way reports nothing (I1, I8).
  const forgotten = new Set<string>();
  const stateOf = (launchId: string): LaunchState => {
    let state = launches.get(launchId);
    if (state === undefined) {
      state = { reported: new Set(), dropped: new Map(), invalidReported: false };
      launches.set(launchId, state);
    }
    return state;
  };
  return {
    take(subject, { launchId, faults, faultsDropped, faultsDroppedSince, invalid }) {
      if (forgotten.has(launchId)) return;
      const state = stateOf(launchId);
      for (const fault of faults) {
        if (state.reported.has(fault.id)) continue;
        state.reported.add(fault.id);
        // An invalid fault list is the launch's one invalid-record report, not
        // a fault of its own; its ID is marked either way (I6, I7).
        if (fault.kind === "invalid_faults") {
          if (state.invalidReported) continue;
          state.invalidReported = true;
          reporter.report(subject, new ObserverFaultRecordInvalid(launchId));
          continue;
        }
        reporter.report(subject, new ObserverModFault(launchId, fault));
      }
      // A count is compared with the highest already reported for the
      // generation that started it, so an older read reports nothing and an
      // inherited count continues where an earlier generation left it (I4, I5).
      if (faultsDropped > 0 && faultsDroppedSince !== null) {
        const highest = state.dropped.get(faultsDroppedSince) ?? 0;
        if (faultsDropped > highest) {
          state.dropped.set(faultsDroppedSince, faultsDropped);
          reporter.report(subject,
            new ObserverModFaultsDropped(launchId, faultsDroppedSince, faultsDropped - highest, faultsDropped));
        }
      }
      if (invalid && !state.invalidReported) {
        state.invalidReported = true;
        reporter.report(subject, new ObserverFaultRecordInvalid(launchId));
      }
    },
    forget(launchId) {
      launches.delete(launchId);
      forgotten.add(launchId);
    },
  };
}
