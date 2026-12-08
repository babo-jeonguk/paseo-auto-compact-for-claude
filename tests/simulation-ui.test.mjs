import assert from 'node:assert/strict';
import { test } from 'node:test';
import { allowPluginInApp } from './simulation/ui.mjs';
import { cleanupScope } from './support/scope.ts';

function fakeApprovalDocument(state) {
  return {
    querySelector(selector) {
      const current = state.current;
      if (!current) return null;
      if (selector === '[data-testid="plugin-execution-approval"]') {
        return { getClientRects: () => [{ width: 400, height: 300 }] };
      }
      if (selector === '[data-testid="plugin-execution-approval-plugin"]') return { textContent: current.plugin };
      if (selector === '[data-testid="plugin-execution-approval-host"]') return { textContent: current.host };
      if (selector === '[data-testid="plugin-execution-approval-progress"]') return { textContent: current.progress };
      return null;
    },
  };
}

test('allowPluginInApp stays passive on Playwright drivers without addLocatorHandler', async () => {
  const legacyPage = {
    getByTestId() {
      throw new Error('legacy driver must not register a locator handler');
    },
  };
  await allowPluginInApp(legacyPage);
});

test('allowPluginInApp waits out delayed dismissal and ignores async display-name updates', async (t) => {
  const scope = cleanupScope(t);
  const state = {
    current: { plugin: 'auto-compact-for-claude', host: 'srv_1', progress: '1 of 2' },
    remainingFadeReads: 0,
    phase: 0,
  };
  const hadWindow = 'window' in globalThis;
  const previousWindow = globalThis.window;
  scope.defer(() => {
    if (hadWindow) globalThis.window = previousWindow;
    else delete globalThis.window;
  });
  globalThis.window = { document: fakeApprovalDocument(state) };

  const clicks = [];
  let pauses = 0;
  let clock = 0;
  let registeredLocator = null;
  let registeredHandler = null;
  const page = {
    getByTestId(id) {
      return {
        id,
        async click() {
          assert.equal(id, 'plugin-execution-approval-allow');
          assert.equal(state.remainingFadeReads, 0, 'must not click Allow again while previous prompt is fading out');
          clicks.push(state.current?.plugin);
          if (state.phase === 0) {
            // Simulate delayed transition to plugin 2 after 2 transition reads,
            // with an async display-name update during the transition.
            state.phase = 1;
            state.remainingFadeReads = 2;
          } else if (state.phase === 2) {
            // Simulate Paseo's exit animation: prompt stays mounted for 2 reads,
            // and both plugin and host display names resolve before unmount.
            state.phase = 3;
            state.remainingFadeReads = 2;
          } else {
            throw new Error(`unexpected click in phase ${state.phase}`);
          }
        },
      };
    },
    async evaluate(fn) {
      if (state.remainingFadeReads > 0) {
        state.remainingFadeReads--;
        if (state.phase === 1 && state.remainingFadeReads === 1) {
          state.current = { plugin: 'Auto Compact for Claude (auto-compact-for-claude)', host: 'localhost (srv_1)', progress: '1 of 2' };
        } else if (state.phase === 1 && state.remainingFadeReads === 0) {
          state.phase = 2;
          state.current = { plugin: 'other-plugin', host: 'localhost (srv_1)', progress: '2 of 2' };
        } else if (state.phase === 3 && state.remainingFadeReads === 1) {
          state.current = { plugin: 'Other Plugin (other-plugin)', host: 'localhost (srv_1)', progress: '2 of 2' };
        } else if (state.phase === 3 && state.remainingFadeReads === 0) {
          state.phase = 4;
          state.current = null;
        }
      }
      return fn();
    },
    async addLocatorHandler(locator, handler) {
      registeredLocator = locator;
      registeredHandler = handler;
    },
  };

  await allowPluginInApp(page, {
    pause: async () => { pauses++; clock += 100; },
    now: () => clock,
  });
  assert.equal(registeredLocator?.id, 'plugin-execution-approval');
  assert.equal(typeof registeredHandler, 'function');
  await registeredHandler();
  assert.deepEqual(clicks, ['auto-compact-for-claude', 'other-plugin']);
  assert.equal(state.current, null);
  assert.equal(pauses, 2);
});

test('allowPluginInApp propagates page-closed errors immediately without polling to timeout', async (t) => {
  const scope = cleanupScope(t);
  const state = {
    current: { plugin: 'Auto Compact for Claude (auto-compact-for-claude)', host: 'localhost (srv_1)', progress: '' },
  };
  const hadWindow = 'window' in globalThis;
  const previousWindow = globalThis.window;
  scope.defer(() => {
    if (hadWindow) globalThis.window = previousWindow;
    else delete globalThis.window;
  });
  globalThis.window = { document: fakeApprovalDocument(state) };

  const closedError = Object.assign(new Error('Target page, context or browser has been closed'), { code: 'TARGET_CLOSED' });
  let reads = 0;
  let pauses = 0;
  let registeredHandler = null;
  const page = {
    getByTestId(id) {
      return {
        id,
        async click() {
          assert.equal(id, 'plugin-execution-approval-allow');
        },
      };
    },
    async evaluate(fn) {
      reads++;
      if (reads === 2) throw closedError;
      return fn();
    },
    async addLocatorHandler(_locator, handler) {
      registeredHandler = handler;
    },
  };

  await allowPluginInApp(page, { pause: async () => { pauses++; }, now: () => 0 });
  await assert.rejects(() => registeredHandler(), error => error === closedError);
  assert.equal(reads, 2);
  assert.equal(pauses, 0);
});
