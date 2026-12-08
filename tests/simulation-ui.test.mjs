import assert from 'node:assert/strict';
import { test } from 'node:test';
import { allowPluginInApp } from './simulation/ui.mjs';
import { cleanupScope } from './support/scope.ts';

function fakeApprovalDocument(queue) {
  return {
    querySelector(selector) {
      const current = queue[0];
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

test('allowPluginInApp approves single and multi-plugin queued approval modals', async (t) => {
  const scope = cleanupScope(t);
  const queue = [
    { plugin: 'Auto Compact for Claude', host: 'localhost (srv_1)', progress: '1 of 2' },
    { plugin: 'Other Plugin', host: 'localhost (srv_1)', progress: '2 of 2' },
  ];
  const hadWindow = 'window' in globalThis;
  const previousWindow = globalThis.window;
  scope.defer(() => {
    if (hadWindow) globalThis.window = previousWindow;
    else delete globalThis.window;
  });
  globalThis.window = { document: fakeApprovalDocument(queue) };

  const approved = [];
  let registeredLocator = null;
  let registeredHandler = null;
  const page = {
    getByTestId(id) {
      return {
        id,
        async click() {
          assert.equal(id, 'plugin-execution-approval-allow');
          const next = queue.shift();
          assert.ok(next, 'allow click requires an active approval item');
          approved.push(next.plugin);
        },
      };
    },
    async evaluate(fn) {
      return fn();
    },
    async addLocatorHandler(locator, handler) {
      registeredLocator = locator;
      registeredHandler = handler;
    },
  };

  await allowPluginInApp(page);
  assert.equal(registeredLocator?.id, 'plugin-execution-approval');
  assert.equal(typeof registeredHandler, 'function');
  await registeredHandler();
  assert.deepEqual(approved, ['Auto Compact for Claude', 'Other Plugin']);
  assert.equal(queue.length, 0);
});
