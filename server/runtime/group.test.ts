import assert from "node:assert/strict";
import { test } from "node:test";
import { createGroup, failureOf, waitAll } from "./group";
import { HostTimeout, LocalTimeout, Stopped, WindowEnded } from "./deadline";
import { Refusal } from "../state/model";
import { gate, held } from "../../tests/support/gate";
import { assertSame } from "../../tests/support/same";
import { drainer } from "../../tests/support/drained";
import { cleanupScope } from "../../tests/support/scope";

// A child that only loads one small module and crashes on its first rejection.
const CHILD_MS = 15_000;

test("tracking work gives the caller the work's own value and rejection", async () => {
  const group = createGroup();
  assert.equal(await group.track(Promise.resolve("value")), "value");
  const failure = new Error("tracked work failed");
  const rejected = group.track(Promise.reject(failure)).then(() => null, (error: unknown) => error);
  assert.equal(await rejected, failure, "the caller's view rejects with the work's own error");
});

test("idle resolves once every tracked task has settled, including ones tracked while waiting, and never rejects", async (t) => {
  const scope = cleanupScope(t);
  const group = createGroup();
  const drained = drainer();
  assert.equal(group.busy(), false);
  assert.equal(await group.idle(), undefined, "an empty group is idle");
  const fail = held<never>(scope);
  const failing = group.track(fail.promise)
    .then(() => null, (error: unknown) => error);
  const passed = gate(scope);
  const passing = group.track(passed.pass());
  assert.equal(group.busy(), true);
  let idle = false;
  const waiting = group.idle().then(() => { idle = true; });
  const failure = new Error("one task failed");
  fail.reject(failure);
  assert.equal(await failing, failure);
  await passed.reached;
  const finish = held<void>(scope);
  const late = group.track(finish.promise);
  passed.release();
  await passing;
  await drained();
  assert.equal(idle, false, "work tracked while waiting holds idle too");
  assert.equal(group.busy(), true);
  finish.resolve();
  await late;
  await waiting;
  assert.equal(idle, true);
  assert.equal(group.busy(), false);
});

test("a tracked rejection the caller drops is an unhandled rejection", async (t) => {
  const scope = cleanupScope(t);
  // A file URL, which imports the same on every OS.
  const module = new URL("./group.ts", import.meta.url).href;
  const loader = new URL("../../tests/support/loader.mjs", import.meta.url).href;
  // The caller drops the promise `track` returns; nothing in the group may
  // mark its rejection handled.
  const program = `import { createGroup } from ${JSON.stringify(module)};\n` +
    `const group = createGroup();\n` +
    `group.track(Promise.reject(new Error("dropped-sentinel")));\n` +
    `await group.idle();\n`;
  const outcome = await scope.run(process.execPath,
    ["--import", loader, "--unhandled-rejections=strict", "--input-type=module", "--eval", program], { timeout: CHILD_MS })
    .then(() => null, (error: { code?: number; stderr?: string }) => error);
  assert.ok(outcome, "the child does not exit cleanly");
  assert.notEqual(outcome.code, 0);
  assert.match(outcome.stderr ?? "", /Error: dropped-sentinel/, "the child fails on the dropped rejection itself");
});

const rejection = (work: Promise<unknown>) => work.then(
  value => assert.fail(`expected a rejection, got ${String(value)}`), (error: unknown) => error);

test("waitAll resolves with every work's value in the order given", async (t) => {
  const scope = cleanupScope(t);
  const first = held<string>(scope), second = held<number>(scope);
  const all = waitAll([first.promise, second.promise, Promise.resolve(true)] as const);
  second.resolve(2);
  first.resolve("one");
  assert.deepEqual(await all, ["one", 2, true]);
  assert.deepEqual(await waitAll([]), [], "an empty list resolves at once");
});

test("waitAll delivers a single failure as itself, whatever its type", async (t) => {
  const scope = cleanupScope(t);
  for (const failure of [new Refusal("refused", "session_changed"), new Stopped(), new HostTimeout("agent"), new LocalTimeout("state"), new WindowEnded(), new TypeError("defect")]) {
    const passing = held<string>(scope);
    const all = rejection(waitAll([passing.promise, Promise.reject(failure)]));
    passing.resolve("value");
    assert.equal(await all, failure, `${failure.name} arrives as itself`);
  }
});

test("waitAll delivers several failures as one group in the order given, including one that fails after another", async (t) => {
  const scope = cleanupScope(t);
  const early = held<never>(scope), late = held<never>(scope), passing = held<string>(scope);
  const all = rejection(waitAll([late.promise, passing.promise, early.promise]));
  const first = new Error("fails first"), second = new Error("fails later");
  early.reject(first);
  passing.resolve("value");
  late.reject(second);
  const error = await all;
  assert.ok(error instanceof AggregateError, "several failures are one group");
  assertSame(error.errors, [second, first], "in the order the works were given, not the order they failed");
});

test("waitAll settles only once every work has ended", async (t) => {
  const scope = cleanupScope(t);
  const drained = drainer();
  const failing = held<never>(scope), pending = held<string>(scope);
  let settled = false;
  const all = rejection(waitAll([failing.promise, pending.promise])).finally(() => { settled = true; });
  const failure = new Error("fails first");
  failing.reject(failure);
  await drained();
  assert.equal(settled, false, "a failure does not end the wait while another work runs");
  pending.resolve("value");
  assert.equal(await all, failure);
  assert.equal(settled, true);
});

test("failureOf gives the only failure as itself and several as one group", () => {
  const one = new Error("one"), two = new Error("two");
  assert.equal(failureOf([one]), one);
  const group = failureOf([one, two]);
  assert.ok(group instanceof AggregateError);
  assertSame(group.errors, [one, two]);
});
