import assert from "node:assert/strict";
import { test } from "node:test";
import { playWhileMounted, watchReducedMotion } from "./motion.ts";
import { changes } from "../../tests/support/changes.ts";
import { held } from "../../tests/support/gate.ts";
import { cleanupScope } from "../../tests/support/scope.ts";
import { assertSame } from "../../tests/support/same.ts";
import { drainer } from "../../tests/support/drained.ts";

// The platform's reduce-motion setting: a read the test settles, and change
// events it sends. `subscribes: false` is a browser without media queries,
// where subscribing returns nothing. The read is held through the test's scope.
function platform(t, { subscribes = true } = {}) {
  const signal = changes();
  const read = held(cleanupScope(t));
  const handlers = new Set();
  const set = [], reports = [];
  return {
    signal, read, set, reports, handlers,
    port: {
      isReduceMotionEnabled: () => read.promise,
      addEventListener: (event, handler) => {
        assert.equal(event, "reduceMotionChanged");
        if (!subscribes) return undefined;
        handlers.add(handler);
        return { remove: () => { handlers.delete(handler); } };
      },
    },
    change(reduced) { for (const handler of handlers) handler(reduced); },
    setReduced: reduced => { set.push(reduced); signal.changed(); },
    report: (subject, error) => { reports.push({ subject, error }); signal.changed(); },
  };
}

test("the reduce-motion read sets the switch's motion", async (t) => {
  const motion = platform(t);
  watchReducedMotion(motion.port, motion.setReduced, motion.report);
  motion.read.resolve(true);
  await motion.signal.until(() => motion.set.length === 1);
  assert.deepEqual(motion.set, [true]);
});

test("a platform without the reduce-motion module keeps motion on and reports nothing", async (t) => {
  const drained = drainer();
  const motion = platform(t);
  const stop = watchReducedMotion(motion.port, motion.setReduced, motion.report);
  // React Native rejects the read with null when its native module is absent.
  motion.read.reject(null);
  await drained();
  assert.deepEqual(motion.set, [], "the default, motion on, stays");
  assertSame(motion.reports, []);
  stop();
});

test("a reduce-motion read that fails for another reason is reported", async (t) => {
  const motion = platform(t);
  watchReducedMotion(motion.port, motion.setReduced, motion.report);
  const failure = new Error("native module failed");
  motion.read.reject(failure);
  await motion.signal.until(() => motion.reports.length === 1);
  assertSame(motion.reports, [{ subject: "reduce motion", error: failure }]);
  assert.deepEqual(motion.set, []);
});

test("a change event beats a read that answers after it", async (t) => {
  const drained = drainer();
  const motion = platform(t);
  const stop = watchReducedMotion(motion.port, motion.setReduced, motion.report);
  motion.change(true);
  motion.read.resolve(false);
  await drained();
  stop();
  assert.deepEqual(motion.set, [true], "the newer setting wins");
});

test("nothing is set once the switch is gone, and its subscription is removed", async (t) => {
  const drained = drainer();
  const motion = platform(t);
  const stop = watchReducedMotion(motion.port, motion.setReduced, motion.report);
  stop();
  assert.equal(motion.handlers.size, 0);
  motion.read.resolve(true);
  await drained();
  assert.deepEqual(motion.set, []);
});

test("a browser without media queries has no subscription to remove", async (t) => {
  const motion = platform(t, { subscribes: false });
  const stop = watchReducedMotion(motion.port, motion.setReduced, motion.report);
  motion.read.resolve(false);
  await motion.signal.until(() => motion.set.length === 1);
  assert.doesNotThrow(stop);
});

test("the switch's animation is stopped when its effect is cleaned up", () => {
  const calls = [];
  const stop = playWhileMounted({ start: () => calls.push("start"), stop: () => calls.push("stop") });
  assert.deepEqual(calls, ["start"]);
  stop();
  assert.deepEqual(calls, ["start", "stop"]);
});
