import type { Settings } from "../shared/settings";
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
export function saveSetting(steps: SaveSteps, report: ClientReport): void {
  (async () => {
    steps.saving?.(true);
    const saved = await steps.save();
    steps.saving?.(false);
    if (saved) steps.saved();
    else steps.refused?.();
  })().catch(error => report("settings save", error));
}

// The settings as one render of the screen has them: a change made there is
// saved against these values and this revision.
export interface ReadySettings {
  readonly values: Settings;
  readonly revision: string;
  save(values: Settings, revision: string): Promise<boolean>;
}
export type NumberKey = "threshold" | "idleMinutes";
// The open number field, which shows its own saving and refusal. A switch has
// neither: Paseo shows a refused save's error on the screen.
export interface NumberEditor {
  setSaving(on: boolean): void;
  setEditing(on: boolean): void;
  setError(message: string): void;
}
export type SettingChange =
  | { key: "enabled"; value: boolean }
  | { key: "provider"; id: string; label: string; value: boolean }
  | { key: NumberKey; value: number; label: string; editor: NumberEditor };
export interface SuccessToast {
  show(message: string, options: { variant: "success" }): void;
}

export function changeSetting(_settings: ReadySettings, _change: SettingChange, _toast: SuccessToast,
  _report: ClientReport): void {
  throw new TypeError("not implemented");
}
