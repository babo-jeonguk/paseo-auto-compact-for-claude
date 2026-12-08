import assert from 'node:assert/strict';
import { test } from 'node:test';
import { allowPluginInApp } from './simulation/ui.mjs';
import { cleanupScope } from './support/scope.ts';

function fakeApprovalDocument(readCurrent) {
  return {
    querySelector(selector) {
      const current = readCurrent();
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

function installFakeWindow(scope, readCurrent) {
  const hadWindow = 'window' in globalThis;
  const previousWindow = globalThis.window;
  scope.defer(() => {
    if (hadWindow) globalThis.window = previousWindow;
    else delete globalThis.window;
  });
  globalThis.window = { document: fakeApprovalDocument(readCurrent) };
}

test('allowPluginInApp stays passive on Playwright drivers without addLocatorHandler', async () => {
  const legacyPage = {
    getByTestId() {
      throw new Error('legacy driver must not register a locator handler');
    },
  };
  await allowPluginInApp(legacyPage);
});

test('allowPluginInApp waits out clock-driven delayed dismissal and ignores async display-name updates', async (t) => {
  const scope = cleanupScope(t);
  let clock = 0;
  let firstClickedAt = null;
  let secondClickedAt = null;

  // Modal state depends only on fake clock time and clicks, never on read count,
  // so an extra read or missing stable-id extraction triggers a stale duplicate click.
  const currentModal = () => {
    if (firstClickedAt === null) {
      return { plugin: 'auto-compact-for-claude', host: 'srv_1', progress: '1 of 2' };
    }
    if (clock < firstClickedAt + 200) {
      return clock < firstClickedAt + 100
        ? { plugin: 'auto-compact-for-claude', host: 'srv_1', progress: '1 of 2' }
        : { plugin: 'Auto Compact for Claude (auto-compact-for-claude)', host: 'localhost (srv_1)', progress: '1 of 2' };
    }
    if (secondClickedAt === null) {
      return { plugin: 'other-plugin', host: 'localhost (srv_1)', progress: '2 of 2' };
    }
    if (clock < secondClickedAt + 200) {
      return clock < secondClickedAt + 100
        ? { plugin: 'other-plugin', host: 'localhost (srv_1)', progress: '2 of 2' }
        : { plugin: 'Other Plugin (other-plugin)', host: 'my-host (srv_1)', progress: '2 of 2' };
    }
    return null;
  };
  installFakeWindow(scope, currentModal);

  const clicks = [];
  const errors = [];
  let registeredLocator = null;
  let registeredHandler = null;
  const page = {
    isClosed: () => false,
    getByTestId(id) {
      return {
        id,
        async click() {
          assert.equal(id, 'plugin-execution-approval-allow');
          const shown = currentModal();
          assert.ok(shown, 'allow click requires a visible modal');
          if (firstClickedAt === null) {
            firstClickedAt = clock;
          } else if (clock < firstClickedAt + 200) {
            throw new Error(`stale duplicate click on first prompt at t=${clock}`);
          } else if (secondClickedAt === null) {
            secondClickedAt = clock;
          } else {
            throw new Error(`stale duplicate click on second prompt at t=${clock}`);
          }
          clicks.push(shown.plugin);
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

  await allowPluginInApp(page, {
    onError: error => { errors.push(error); },
    pause: async () => { clock += 100; },
    now: () => clock,
  });
  assert.equal(registeredLocator?.id, 'plugin-execution-approval');
  assert.equal(typeof registeredHandler, 'function');
  await registeredHandler();
  assert.deepEqual(clicks, ['auto-compact-for-claude', 'other-plugin']);
  assert.equal(currentModal(), null);
  assert.deepEqual(errors, []);
});

test('allowPluginInApp stops cleanly on closed page without throwing an unhandled rejection', async (t) => {
  const scope = cleanupScope(t);
  let closed = false;
  installFakeWindow(scope, () => ({ plugin: 'Auto Compact for Claude (auto-compact-for-claude)', host: 'localhost (srv_1)', progress: '' }));

  const closedError = Object.assign(new Error('Target page, context or browser has been closed'), { name: 'TargetClosedError' });
  const errors = [];
  let reads = 0;
  let pauses = 0;
  let registeredHandler = null;
  const page = {
    isClosed: () => closed,
    getByTestId(id) {
      return {
        id,
        async click() {
          assert.equal(id, 'plugin-execution-approval-allow');
          closed = true;
        },
      };
    },
    async evaluate(fn) {
      reads++;
      if (closed) throw closedError;
      return fn();
    },
    async addLocatorHandler(_locator, handler) {
      registeredHandler = handler;
    },
  };

  await allowPluginInApp(page, {
    onError: error => { errors.push(error); },
    pause: async () => { pauses++; },
    now: () => 0,
  });
  // Resolves cleanly (never throws into Playwright's EventEmitter); foreground action owns TargetClosedError.
  await registeredHandler();
  assert.equal(reads, 2);
  assert.equal(pauses, 0);
  assert.deepEqual(errors, []);
});

test('allowPluginInApp reports transition timeout to onError and stops without clicking past the deadline', async (t) => {
  const scope = cleanupScope(t);
  let clock = 0;
  let current = { plugin: 'auto-compact-for-claude', host: 'srv_1', progress: '1 of 2' };
  installFakeWindow(scope, () => current);

  const clicks = [];
  const errors = [];
  let registeredHandler = null;
  const page = {
    isClosed: () => false,
    getByTestId(id) {
      return {
        id,
        async click() {
          assert.equal(id, 'plugin-execution-approval-allow');
          clicks.push(current.plugin);
        },
      };
    },
    async evaluate(fn) {
      // Simulate a slow evaluate() that returns a second prompt after the 30s deadline.
      if (clicks.length === 1) {
        clock += 31_000;
        current = { plugin: 'other-plugin', host: 'srv_1', progress: '2 of 2' };
      }
      return fn();
    },
    async addLocatorHandler(_locator, handler) {
      registeredHandler = handler;
    },
  };

  await allowPluginInApp(page, {
    onError: error => { errors.push(error); },
    pause: async () => { clock += 100; },
    now: () => clock,
  });
  await registeredHandler();
  assert.deepEqual(clicks, ['auto-compact-for-claude']);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].code, 'approval_transition_timeout');
  assert.equal(errors[0].pluginId, 'auto-compact-for-claude');
});
