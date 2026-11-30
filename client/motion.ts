import type { ClientReport } from "./report";

// The platform's reduce-motion setting, as React Native's AccessibilityInfo
// offers it. Subscribing returns nothing on a browser without media queries.
export interface ReduceMotionPort {
  isReduceMotionEnabled(): Promise<boolean>;
  addEventListener(event: "reduceMotionChanged", handler: (reduced: boolean) => void): { remove(): void } | undefined;
}

// Tells `set` the reduce-motion setting and each change of it; returns its stop.
export function watchReducedMotion(_port: ReduceMotionPort, _set: (reduced: boolean) => void,
  _report: ClientReport): () => void {
  throw new Error("not implemented");
}

// Starts an animation and returns what stops it, for an effect's cleanup.
export function playWhileMounted(_animation: { start(): void; stop(): void }): () => void {
  throw new Error("not implemented");
}
