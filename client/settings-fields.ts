// The settings screen's bounds, out-of-range texts and Reset hint, taken from
// the settings contract so the screen holds no number of its own.
import {
  DEFAULT_SETTINGS,
  IDLE_MINUTES_MAX,
  IDLE_MINUTES_MIN,
  THRESHOLD_MAX,
  THRESHOLD_MIN,
} from "../shared/settings";
import { formatTokenThreshold, parseTokenThreshold } from "./format";

export type NumberField = {
  readonly keyboardType: "default" | "number-pad";
  readonly outOfRange: string;
  format(value: number): string;
  parse(text: string): number | null;
};

function within(min: number, max: number, value: number | null): number | null {
  return value !== null && Number.isSafeInteger(value) && value >= min && value <= max ? value : null;
}

export function settingsFields(): { threshold: NumberField; idleMinutes: NumberField; resetHint: string } {
  // Why en-US: the screen is English, and a fixed locale gives the same text
  // on every device.
  return {
    threshold: {
      keyboardType: "default",
      format: formatTokenThreshold,
      parse: text => within(THRESHOLD_MIN, THRESHOLD_MAX, parseTokenThreshold(text)),
      outOfRange: `Use 200k or 1.5m (${formatTokenThreshold(THRESHOLD_MIN)}–${formatTokenThreshold(THRESHOLD_MAX)}).`,
    },
    idleMinutes: {
      keyboardType: "number-pad",
      format: String,
      parse: text => within(IDLE_MINUTES_MIN, IDLE_MINUTES_MAX,
        /^\d+$/.test(text) ? Number(text) : null),
      outOfRange: `Enter a number from ${IDLE_MINUTES_MIN.toLocaleString("en-US")} to ${IDLE_MINUTES_MAX.toLocaleString("en-US")}.`,
    },
    resetHint: `${DEFAULT_SETTINGS.threshold.toLocaleString("en-US")} tokens · ${DEFAULT_SETTINGS.idleMinutes} min`,
  };
}
