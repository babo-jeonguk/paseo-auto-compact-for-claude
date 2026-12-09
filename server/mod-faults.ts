import type { ModFault } from "../shared/observer";
import type { Reporter } from "./report";

// What a ledger read hands the intake as soon as the ledger decodes (design
// 2.4): the launch the folder names, the ledger's generation, its faults and
// dropped count, and whether its fault list failed the schema.
export type ModFaultSnapshot = {
  launchId: string;
  generation: string;
  faults: ModFault[];
  faultsDropped: number;
  faultsDroppedSince: string | null;
  invalid: boolean;
};

export interface ModFaultIntake {
  take(subject: string, snapshot: ModFaultSnapshot): void;
  forget(launchId: string): void;
}

// Stub for Slice 4a: the worker implements table I.
export function createModFaultIntake(_options: { reporter: Reporter }): ModFaultIntake {
  return { take() {}, forget() {} };
}
