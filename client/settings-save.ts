import type { ClientReport } from "./report";

// What a Settings control does around one save. `saving` and `refused` are
// for a control that keeps that state itself; Paseo shows a refused save's
// own error on the screen.
export interface SaveSteps {
  save(): Promise<boolean>;
  saved(): void;
  refused?(): void;
  saving?(on: boolean): void;
}

// Saves one setting and tells the control how it ended.
export function saveSetting(_steps: SaveSteps, _report: ClientReport): void {
  throw new Error("not implemented");
}
