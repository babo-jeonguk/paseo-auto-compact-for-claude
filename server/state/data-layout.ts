// Where Paseo's home is and where the plugin keeps its files under it.
import { join } from "node:path";

// `variable` is PASEO_HOME as the process has it. An empty one is unset, as
// Paseo reads it, so an empty PASEO_HOME gives the user's .paseo, not a path
// relative to the working folder; a set one is used as it is.
export function paseoHome(variable: string | undefined, userHome: string): string {
  return variable || join(userHome, ".paseo");
}

export function dataLayout(home: string): { state: string; observers: string } {
  const data = join(home, "plugin-data", "auto-compact-for-claude");
  return { state: join(data, "state.json"), observers: join(data, "observers") };
}
