import assert from "node:assert/strict";
import { test } from "node:test";
import type { Observation, State } from "../state/model";
import { createObservedReplies } from "./observed-replies";

const ENDED_AT = 1_000;
const emptyState = (): State => ({ version: 1, disabled: [], jobs: [], operations: [] });
// A conversation whose native reply `reply` ended at `endedAt`.
const finished = (agentId: string, reply = 1, endedAt = ENDED_AT): Observation => ({
  agentId, title: null, workspace: "w", provider: "claude", revision: new Date(0).toISOString(), tokens: 1,
  eligible: true, idle: true, sessionId: `session-${agentId}`, activityKey: `launch:generation:${reply}`, observedEndedAt: endedAt,
});
// The same conversation while Claude works: no finished reply to record.
const busy = (agentId: string): Observation => ({ ...finished(agentId), idle: false, activityKey: null, observedEndedAt: null });
const recorded = (state: State) => state.jobs.map(({ agentId, activityKey }) => [agentId, activityKey]);

test("a reply read before a newer read of its conversation is not recorded, whichever read is the pass", () => {
  for (const older of ["pass", "status"] as const) {
    const replies = createObservedReplies(), state = emptyState();
    let turns;
    if (older === "pass") {
      const pass = replies.beginPass(), status = replies.beginStatus("a");
      turns = pass([finished("a"), finished("b")]);
      assert.deepEqual(status(busy("a")), []);
      assert.equal(replies.apply(state, turns), true);
      assert.deepEqual(recorded(state), [["b", "launch:generation:1"]], "the other conversation is still recorded");
    } else {
      const status = replies.beginStatus("a"), pass = replies.beginPass();
      turns = status(finished("a"));
      assert.deepEqual(pass([busy("a")]), []);
      assert.equal(replies.apply(state, turns), false);
      assert.deepEqual(recorded(state), []);
    }
  }
});

test("a newer read that found no conversation does not outdate an older one", () => {
  const replies = createObservedReplies(), state = emptyState();
  const pass = replies.beginPass(), status = replies.beginStatus("a");
  const turns = pass([finished("a")]);
  assert.deepEqual(status(null), []);
  assert.equal(replies.apply(state, turns), true);
  assert.deepEqual(recorded(state), [["a", "launch:generation:1"]]);
});

test("one pass applies its replies in order, each on what the one before it left", () => {
  const replies = createObservedReplies(), state = emptyState();
  const turns = replies.beginPass()([finished("a", 1), finished("b"), finished("a", 2), finished("a", 1)]);
  assert.equal(replies.apply(state, turns), true);
  assert.deepEqual(recorded(state), [["b", "launch:generation:1"], ["a", "launch:generation:2"]]);
});

test("a reply that ended at time zero is a finished reply", () => {
  const replies = createObservedReplies(), state = emptyState();
  assert.equal(replies.apply(state, replies.beginPass()([finished("a", 1, 0)])), true);
  assert.equal(state.jobs[0]?.endedAt, 0);
});

test("a reply already recorded is still handed over, and applying it changes nothing", () => {
  const replies = createObservedReplies(), state = emptyState();
  replies.apply(state, replies.beginPass()([finished("a")]));
  const again = replies.beginStatus("a")(finished("a"));
  assert.equal(again.length, 1, "the caller reads the state again for it");
  assert.equal(replies.apply(state, again), false);
});

test("a turn reported without a read is recorded after a newer read, and changes no read's order", () => {
  const replies = createObservedReplies(), state = emptyState();
  const pass = replies.beginPass();
  replies.beginStatus("b")(busy("b"));
  const outdated = finished("b", 2);
  assert.equal(replies.apply(state, [{ agent: finished("a"), endedAt: ENDED_AT }, { agent: finished("b"), endedAt: ENDED_AT }]), true);
  assert.deepEqual(recorded(state), [["a", "launch:generation:1"], ["b", "launch:generation:1"]]);
  assert.equal(replies.apply(state, pass([finished("a", 2), outdated])), true);
  assert.deepEqual(recorded(state), [["b", "launch:generation:1"], ["a", "launch:generation:2"]]);
});
