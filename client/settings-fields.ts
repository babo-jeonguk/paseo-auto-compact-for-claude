// The settings screen's bounds, out-of-range texts and Reset hint, taken from
// the settings contract so the screen holds no number of its own.
import {
  DEFAULT_SETTINGS,
  IDLE_MINUTES_MAX,
  IDLE_MINUTES_MIN,
  THRESHOLD_MAX,
  THRESHOLD_MIN,
} from "../shared/settings";
import { formatTokenThreshold } from "./format";

export type NumberField = {
  min: number;
  max: number;
  readonly keyboardType: "default" | "number-pad";
  readonly outOfRange: string;
  format(value: number): string;
  parse(text: string): number | null;
};
const notImplemented = {
  keyboardType: "default" as const,
  format(_value: number): string { throw new TypeError("not implemented"); },
  parse(_text: string): number | null { throw new TypeError("not implemented"); },
};

export function settingsFields(): { threshold: NumberField; idleMinutes: NumberField; resetHint: string } {
  // Why en-US: the screen is English, and a fixed locale gives the same text
  // on every device.
  const threshold = { ...notImplemented, min: THRESHOLD_MIN, max: THRESHOLD_MAX };
  const idleMinutes = { ...notImplemented, min: IDLE_MINUTES_MIN, max: IDLE_MINUTES_MAX };
  return {
    threshold: {
      ...threshold,
      outOfRange: `Use 200k or 1.5m (${formatTokenThreshold(threshold.min)}–${formatTokenThreshold(threshold.max)}).`,
    },
    idleMinutes: {
      ...idleMinutes,
      outOfRange: `Enter a number from ${idleMinutes.min.toLocaleString("en-US")} to ${idleMinutes.max.toLocaleString("en-US")}.`,
    },
    resetHint: `${DEFAULT_SETTINGS.threshold.toLocaleString("en-US")} tokens · ${DEFAULT_SETTINGS.idleMinutes} min`,
  };
}
