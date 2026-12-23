// The desktop app's start (tests/e2e/desktop-start.mjs): which startup errors
// count, when Retry is clicked, and how a start ends. Driven by a scripted
// screen, whose errors are objects known by identity as the app's are.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AppNotReady, awaitDesktopReady } from './e2e/desktop-start.mjs';
import { waitFor } from './simulation/scope.mjs';
import { drainer } from './support/drained.ts';
import { held } from './support/gate.ts';
import { anInstanceOf, sameAs } from './support/same.ts';
import { cleanupScope } from './support/scope.ts';
import { fakeTimers } from './support/timers.ts';
import { trackedWorks } from './support/tracked.ts';

const READY = { ready: true }, SPLASH = {};
const failed = () => ({ error: { text: 'The local server failed to start' } });
const POLLS = 1000;

// A start on a screen that shows `showing` and, after each click, the next of
// `after`. `clicks` are the errors clicked.
function setup({ showing, after = [], diagnose = async () => ({}) }) {
  const timers = fakeTimers();
  const controller = new AbortController();
  const works = trackedWorks({ note: failure => assert.fail(failure.error), clock: timers });
  const screen = {
    now: showing, clicks: [],
    observe: async () => screen.now,
    same: async (one, other) => one === other,
    async retry(error) {
      if (screen.now.error !== error) return false;
      screen.clicks.push(error);
      screen.now = after[screen.clicks.length - 1] ?? screen.now;
      return true;
    },
  };
  const errors = [];
  const { signal } = controller;
  const start = awaitDesktopReady(screen, { launch: 2, retries: 3, errors, diagnose, signal,
    until: read => waitFor(read, 'desktop app ready', Infinity, { clock: timers, signal, owner: works }) });
  const outcome = { settled: false };
  start.then(() => Object.assign(outcome, { settled: true }), error => Object.assign(outcome, { settled: true, error }));
  return { timers, controller, screen, errors, start, outcome };
}
const spent = errors => errors.map(({ attempt, clicked }) => [attempt, clicked]);

test('a start that is ready clicks nothing', async () => {
  const { start, screen, errors } = setup({ showing: READY });
  await start;
  assert.deepEqual([screen.clicks, errors], [[], []]);
});

test('the last retry\'s success is a success', async () => {
  const { start, timers, screen, errors } = setup({ showing: failed(), after: [failed(), failed(), READY] });
  await timers.jump(POLLS);
  await start;
  assert.equal(screen.clicks.length, 3);
  assert.deepEqual(spent(errors), [[1, true], [2, true], [3, true]]);
});

test('an error after the last retry fails the start, after exactly the allowed clicks', async () => {
  const { start, timers, screen, errors } = setup({ showing: failed(), after: [failed(), failed(), failed()] });
  const rejected = assert.rejects(start, sameAs(anInstanceOf(AppNotReady, { launch: 2, retries: 3 })));
  await timers.jump(POLLS);
  await rejected;
  assert.equal(screen.clicks.length, 3);
  assert.deepEqual(spent(errors), [[1, true], [2, true], [3, true], [4, false]]);
});

test('an error that stays after its retry is one error, until the start itself ends', async () => {
  const drained = drainer();
  const { controller, timers, screen, errors, outcome } = setup({ showing: failed() });
  await timers.jump(90_000);
  await drained();
  assert.deepEqual([outcome.settled, screen.clicks.length], [false, 1]);
  const deadline = new Error('the start\'s limit');
  controller.abort(deadline);
  await drained();
  assert.equal(outcome.error, deadline);
  assert.deepEqual(spent(errors), [[1, true]]);
});

test('an error that left and came back is a new one, though it is the same element', async () => {
  const again = failed();
  const { start, timers, screen } = setup({ showing: again, after: [SPLASH, READY] });
  await timers.jump(POLLS);
  assert.equal(screen.clicks.length, 1);
  screen.now = again;
  await timers.jump(POLLS);
  await start;
  assert.deepEqual(screen.clicks, [again.error, again.error]);
});

test('an error replaced or gone before the click is not clicked and spends no retry', async () => {
  const other = failed();
  const swap = [() => other, () => READY];
  const { start, timers, screen, errors } = setup({ showing: failed(), after: [SPLASH],
    diagnose: async () => { screen.now = swap.shift()?.() ?? screen.now; return {}; } });
  await timers.jump(POLLS);
  await start;
  assert.deepEqual(screen.clicks, []);
  assert.deepEqual(spent(errors), [[1, false], [2, false]]);
});

test('a start that ends while an error is being recorded clicks nothing more', async (t) => {
  const drained = drainer();
  const shot = held(cleanupScope(t));
  const { controller, screen, outcome } = setup({ showing: failed(), diagnose: () => shot.promise });
  await drained();
  const deadline = new Error('the start\'s limit');
  controller.abort(deadline);
  shot.resolve({});
  await drained();
  assert.equal(outcome.error, deadline);
  assert.deepEqual(screen.clicks, []);
});
