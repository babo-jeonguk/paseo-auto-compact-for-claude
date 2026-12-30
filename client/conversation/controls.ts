// The suites find the popover controls by these test IDs and the composer pill
// by this title, so the client and the suites read one source.
export const PILL_TITLE = "Auto Compact";

export const CONTROL_IDS = Object.freeze({
  header: "auto-compact-header",
  readOnly: "auto-compact-read-only",
  toggle: "auto-compact-toggle",
  skip: "auto-compact-skip",
  undoSkip: "auto-compact-undo-skip",
  compactNow: "auto-compact-now",
  confirmCompact: "auto-compact-confirm",
} as const);
