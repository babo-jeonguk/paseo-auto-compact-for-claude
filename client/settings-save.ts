import type { Settings } from "../shared/settings";
import type { ClientReport } from "./report";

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

function changedSettings(settings: ReadySettings, change: SettingChange): Settings {
  if (change.key === "enabled") return { ...settings.values, enabled: change.value };
  if (change.key === "provider") {
    const others = settings.values.disabledProviders.filter(id => id !== change.id);
    return { ...settings.values,
      disabledProviders: change.value ? others : [...others, change.id].sort() };
  }
  return { ...settings.values, [change.key]: change.value };
}

function noticeFor(change: SettingChange): string {
  switch (change.key) {
    case "enabled":
      return `Auto compact turned ${change.value ? "on" : "off"}`;
    case "provider":
      return `${change.label} turned ${change.value ? "on" : "off"}`;
    case "threshold":
    case "idleMinutes":
      return `${change.label} updated`;
  }
}

export function changeSetting(settings: ReadySettings, change: SettingChange, toast: SuccessToast,
  report: ClientReport): void {
  (async () => {
    const next = changedSettings(settings, change);
    const editor = "editor" in change ? change.editor : undefined;
    editor?.setSaving(true);
    const saved = await settings.save(next, settings.revision);
    editor?.setSaving(false);
    if (saved) {
      editor?.setEditing(false);
      toast.show(noticeFor(change), { variant: "success" });
    } else {
      editor?.setError("Couldn’t save. Try again.");
    }
  })().catch(error => report("settings save", error));
}
