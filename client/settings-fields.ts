// The settings screen's bounds, out-of-range texts and Reset hint, taken from
// the settings contract so the screen holds no number of its own.

export type NumberField = { min: number; max: number; outOfRange: string };

export function settingsFields(): { threshold: NumberField; idleMinutes: NumberField; resetHint: string } {
  throw new TypeError("settingsFields is not written yet");
}
