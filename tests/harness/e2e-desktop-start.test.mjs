// The desktop app's start (tests/e2e/desktop-start.mjs): which startup errors
// count, when Retry is clicked, and how a start ends. Driven by a scripted
// screen, whose errors are known by name as the app's are.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AppNotReady, awaitDesktopReady } from '../e2e/desktop-start.mjs';
import { waitFor } from '../simulation/scope.mjs';
import { drainer } from '../support/drained.ts';
import { held } from '../support/gate.ts';
import { anInstanceOf, sameAs } from '../support/same.ts';
import { cleanupScope } from '../support/scope.ts';
import { fakeTimers } from '../support/timers.ts';
import { trackedWorks } from '../support/tracked.ts';
import { SECOND_MS } from '../../shared/units.ts';

const READY = { ready: true }, SPLASH = {};
let shownErrors = 0;
const failed = () => ({ error: `error ${++shownErrors}` });
// Longer than a few polls of the screen take.
const A_WHILE_MS = SECOND_MS;

// A start on a screen that shows `showing` and, after each click, the next of
// `after`. `clicks` are the errors clicked, and `answer` gives a click's answer
// once the app has acted on it.
function setup({ showing, after = [], diagnose = async () => ({}), answer = async () => {} }) {
  const timers = fakeTimers();
  const controller = new AbortController();
  const works = trackedWorks({ note: failure => assert.fail(failure.error), clock: timers });
  const screen = {
    now: showing, clicks: [],
    async look({ click } = {}) {
      const { now } = screen;
      if (!now.error || now.error !== click) return now;
      screen.clicks.push(click);
      screen.now = after[screen.clicks.length - 1] ?? now;
      await answer();
      return { ...now, clicked: true };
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
  await timers.jump(A_WHILE_MS);
  await start;
  assert.equal(screen.clicks.length, 3);
  assert.deepEqual(spent(errors), [[1, true], [2, true], [3, true]]);
});

test('an error after the last retry fails the start, after exactly the allowed clicks', async () => {
  const { start, timers, screen, errors } = setup({ showing: failed(), after: [failed(), failed(), failed()] });
  const rejected = assert.rejects(start, sameAs(anInstanceOf(AppNotReady, { launch: 2, retries: 3 })));
  await timers.jump(A_WHILE_MS);
  await rejected;
  assert.equal(screen.clicks.length, 3);
  assert.deepEqual(spent(errors), [[1, true], [2, true], [3, true], [4, false]]);
});

test('an error that stays after its retry is one error, until the start itself ends', async () => {
  const drained = drainer();
  const { controller, timers, screen, errors, outcome } = setup({ showing: failed() });
  await timers.jump(90 * SECOND_MS);
  await drained();
  assert.deepEqual([outcome.settled, screen.clicks.length], [false, 1]);
  const deadline = new Error('the start\'s limit');
  controller.abort(deadline);
  await drained();
  assert.equal(outcome.error, deadline);
  assert.deepEqual(spent(errors), [[1, true]]);
});

test('an error that left and came back is a new one, though it has the same name', async () => {
  const again = failed();
  const { start, timers, screen } = setup({ showing: again, after: [SPLASH, READY] });
  await timers.jump(A_WHILE_MS);
  assert.equal(screen.clicks.length, 1);
  screen.now = again;
  await timers.jump(A_WHILE_MS);
  await start;
  assert.deepEqual(screen.clicks, [again.error, again.error]);
});

test('an error replaced or gone before the click is not clicked and spends no retry', async () => {
  const other = failed();
  const swap = [() => other, () => READY];
  const { start, timers, screen, errors } = setup({ showing: failed(), after: [SPLASH],
    diagnose: async () => { screen.now = swap.shift()?.() ?? screen.now; return {}; } });
  await timers.jump(A_WHILE_MS);
  await start;
  assert.deepEqual(screen.clicks, []);
  assert.deepEqual(spent(errors), [[1, false], [2, false]]);
});

test('an error after the last retry fails the start only if it is still shown once it is recorded', async (t) => {
  for (const later of [READY, SPLASH]) {
    const drained = drainer();
    const shot = held(cleanupScope(t));
    const { start, timers, screen, errors, outcome } = setup({ showing: failed(), after: [failed(), failed(), failed()],
      diagnose: (error, { attempt }) => attempt === 4 ? shot.promise : {} });
    await timers.jump(A_WHILE_MS);
    await drained();
    assert.deepEqual([errors.length, outcome.settled], [4, false]);
    screen.now = later;
    shot.resolve({});
    await drained();
    screen.now = READY;
    await timers.jump(A_WHILE_MS);
    await start;
    assert.deepEqual([screen.clicks.length, errors.length], [3, 4]);
  }
});

test('a screen seen ready once an error is recorded ends the start there, before the last retry and after it', async () => {
  for (const [at, after] of [[1, []], [4, [failed(), failed(), failed()]]]) {
    let seenReady = 0;
    const { start, timers, screen, errors } = setup({ showing: failed(), after,
      diagnose: async (error, { attempt }) => { if (attempt === at) screen.now = READY; return {}; } });
    const { look } = screen;
    screen.look = async (...args) => {
      const now = await look(...args);
      if (now.ready) seenReady += 1;
      assert(seenReady <= 1, 'the ready screen was looked at again');
      return now;
    };
    await timers.jump(A_WHILE_MS);
    await start;
    assert.equal(seenReady, 1);
    assert.deepEqual([screen.clicks.length, errors.length, errors.at(-1).clicked], [at - 1, at, false]);
  }
});

test('a click whose answer is lost fails the start with that failure, and is not made again', async () => {
  const lost = new Error('the window closed its connection');
  const { start, screen, errors } = setup({ showing: failed(), after: [SPLASH], answer: async () => { throw lost; } });
  await assert.rejects(start, sameAs(lost));
  assert.equal(screen.clicks.length, 1);
  assert.deepEqual(spent(errors), [[1, null]]);
});

test('a start that ends while an error is recorded, the last one too, or while a click is answered does nothing more', async (t) => {
  for (const [what, at, clicks, recorded] of [['the first error', 1, 0, [[1, false]]],
    ['the error after the last retry', 4, 3, [[1, true], [2, true], [3, true], [4, false]]]]) {
    const drained = drainer();
    const shot = held(cleanupScope(t));
    const { controller, timers, screen, errors, outcome } = setup({ showing: failed(), after: [failed(), failed(), failed()],
      diagnose: (error, { attempt }) => attempt === at ? shot.promise : {} });
    await timers.jump(A_WHILE_MS);
    await drained();
    const deadline = new Error('the start\'s limit');
    controller.abort(deadline);
    shot.resolve({ message: 'too late' });
    await drained();
    assert.equal(outcome.error, deadline, what);
    assert.equal(screen.clicks.length, clicks, what);
    assert.deepEqual(spent(errors), recorded, what);
    assert.equal(errors.at(-1).message, undefined, what);
  }
  const drained = drainer();
  const answer = held(cleanupScope(t));
  const { controller, screen, errors, outcome } = setup({ showing: failed(), after: [READY], answer: () => answer.promise });
  await drained();
  const deadline = new Error('the start\'s limit');
  controller.abort(deadline);
  answer.resolve();
  await drained();
  assert.equal(outcome.error, deadline);
  assert.equal(screen.clicks.length, 1);
  assert.deepEqual(spent(errors), [[1, null]]);
});
