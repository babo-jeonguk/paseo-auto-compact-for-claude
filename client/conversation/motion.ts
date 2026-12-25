import type { ClientReport } from "../common/report";

// The platform's reduce-motion setting, as React Native's AccessibilityInfo
// offers it. Subscribing returns nothing on a browser without media queries.
export interface ReduceMotionPort {
  isReduceMotionEnabled(): Promise<boolean>;
  addEventListener(event: "reduceMotionChanged", handler: (reduced: boolean) => void): { remove(): void } | undefined;
}

// Tells `set` the reduce-motion setting and each change of it; returns its stop.
export function watchReducedMotion(port: ReduceMotionPort, set: (reduced: boolean) => void,
  report: ClientReport): () => void {
  let overtaken = false;
  let stopped = false;
  const subscription = port.addEventListener("reduceMotionChanged", reduced => {
    overtaken = true;
    set(reduced);
  });
  // `.catch` also owns whatever `set` throws, so one handler sees every outcome.
  port.isReduceMotionEnabled()
    .then(reduced => {
      if (overtaken || stopped) return;
      set(reduced);
    })
    .catch(reason => {
      // React Native rejects with null when its native module is absent; motion stays on.
      if (reason === null) return;
      report("reduce motion", reason);
    });
  return () => {
    stopped = true;
    subscription?.remove();
  };
}

// Starts an animation and returns what stops it, for an effect's cleanup.
export function playWhileMounted(animation: { start(): void; stop(): void }): () => void {
  animation.start();
  return () => animation.stop();
}
