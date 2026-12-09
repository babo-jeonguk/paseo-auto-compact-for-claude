import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { PluginApprovalError, UiSessionActiveError, withUiSession } from './simulation/ui.mjs';
import { changes } from './support/changes.ts';
import { drainer } from './support/drained.ts';
import { gate, held } from './support/gate.ts';
import { anInstanceOf, sameAs } from './support/same.ts';
import { cleanupScope } from './support/scope.ts';

function fakePlaywrightPage({
  withAdd = true,
  withRemove = true,
  onAllowClick = async () => {},
  onWaitHidden = async () => {},
  onRegister = async () => {},
  onRemove = async () => {},
  withBrowser = true,
} = {}) {
  const pageEvents = new EventEmitter();
  const browserEvents = new EventEmitter();
  const channel = new EventEmitter();
  const observed = changes();
  const handlers = new Map();
  let closed = false;
  let connected = true;
  let nextUid = 0;
  let clicks = 0;
  let settled = 0;

  // Mirrors Playwright 1.58.2 client/page.js:90 & 291-306: EventEmitter dispatches
  // the async listener without catching rejections, so any escaping rejection
  // becomes an unhandledRejection in Node.
  channel.on('locatorHandlerTriggered', ({ uid }) => {
    const entry = handlers.get(uid);
    if (!entry) return;
    entry.handler(entry.locator).then(() => {
      settled++;
      observed.changed();
    });
  });

  const browser = withBrowser
    ? {
      isConnected: () => connected,
      on: (event, fn) => browserEvents.on(event, fn),
      off: (event, fn) => browserEvents.off(event, fn),
    }
    : null;

  const page = {
    isClosed: () => closed,
    on: (event, fn) => pageEvents.on(event, fn),
    off: (event, fn) => pageEvents.off(event, fn),
    context: () => ({ browser: () => browser }),
    getByTestId(id) {
      return {
        id,
        async click() {
          assert.equal(id, 'plugin-execution-approval-allow');
          clicks++;
          observed.changed();
          await onAllowClick();
        },
        async waitFor(options) {
          assert.equal(id, 'plugin-execution-approval-allow');
          assert.deepEqual(options, { state: 'hidden' });
          await onWaitHidden();
        },
      };
    },
  };

  if (withAdd) {
    page.addLocatorHandler = async (locator, handler) => {
      await onRegister(locator);
      const uid = ++nextUid;
      handlers.set(uid, { locator, handler });
    };
  }
  if (withAdd && withRemove) {
    page.removeLocatorHandler = async (locator) => {
      await onRemove(locator);
      for (const [uid, entry] of handlers) {
        if (entry.locator.id === locator.id) handlers.delete(uid);
      }
    };
  }

  return {
    page,
    clickCount: () => clicks,
    settledCount: () => settled,
    handlerCount: () => handlers.size,
    pageListeners: event => pageEvents.listenerCount(event),
    browserListeners: event => browserEvents.listenerCount(event),
    until: observed.until,
    triggerApproval() {
      const first = handlers.keys().next();
      assert.equal(first.done, false, 'expected an active locator handler');
      channel.emit('locatorHandlerTriggered', { uid: first.value });
    },
    emitClose() {
      closed = true;
      pageEvents.emit('close');
    },
    emitCrash() {
      // Real Playwright 1.58.2 does not flip isClosed() on crash.
      pageEvents.emit('crash');
    },
    emitDisconnect() {
      connected = false;
      browserEvents.emit('disconnected');
    },
  };
}

test('withUiSession stays passive on Playwright drivers without addLocatorHandler and rejects nested calls', async () => {
  const { page, pageListeners, browserListeners } = fakePlaywrightPage({ withAdd: false, withBrowser: false });

  const value = await withUiSession(page, async (p) => {
    assert.equal(p, page);
    await assert.rejects(() => withUiSession(page, async () => 'nested'),
      sameAs(anInstanceOf(UiSessionActiveError, { code: 'ui_session_already_active' })));
    return 'ok';
  });
  assert.equal(value, 'ok');
  assert.equal(pageListeners('close'), 0);
  assert.equal(pageListeners('crash'), 0);
  assert.equal(browserListeners('disconnected'), 0);
});

test('withUiSession registers and removes the allow handler, and keeps session ownership through removal', async (t) => {
  const scope = cleanupScope(t);
  const drained = drainer();
  const removeHold = gate(scope);
  let waitHiddenCalls = 0;
  const modern = fakePlaywrightPage({
    onWaitHidden: async () => { waitHiddenCalls++; },
    onRemove: () => removeHold.pass(),
  });

  const firstSession = withUiSession(modern.page, async () => {
    assert.equal(modern.handlerCount(), 1);
    modern.triggerApproval();
    await drained();
    return 'first-done';
  });
  await removeHold.reached;
  // While removeLocatorHandler is still in flight, a second session on the same page is rejected.
  await assert.rejects(() => withUiSession(modern.page, async () => 'overlap'),
    sameAs(anInstanceOf(UiSessionActiveError, { code: 'ui_session_already_active' })));
  removeHold.release();
  assert.equal(await firstSession, 'first-done');
  assert.equal(modern.clickCount(), 1);
  // Playwright 1.44+ waits for hidden natively via noWaitAfter: false.
  assert.equal(waitHiddenCalls, 0);
  assert.equal(modern.handlerCount(), 0);
  assert.equal(modern.pageListeners('close'), 0);
  assert.equal(modern.browserListeners('disconnected'), 0);

  // After removal completes, a new session on the same page is allowed.
  assert.equal(await withUiSession(modern.page, async () => 'second-done'), 'second-done');
});

test('withUiSession on Playwright 1.42-1.43 reuses one slot, waits for fade-out before retry, and uses per-session crash listeners', async (t) => {
  const scope = cleanupScope(t);
  const drained = drainer();
  let registrations = 0;
  let allowVisible = true;
  const fadeOut = held(scope);
  let crashHold = null;

  const legacy = fakePlaywrightPage({
    withRemove: false,
    onRegister: async () => { registrations++; },
    onAllowClick: async () => {
      if (crashHold) await crashHold.promise;
    },
    onWaitHidden: async () => {
      await fadeOut.promise;
      allowVisible = false;
    },
  });

  // Models Playwright 1.42-1.43: retries the foreground action immediately when the
  // handler returns without waiting for the trigger locator to hide.
  const runActionWithRetry = async () => {
    const first = legacy.settledCount() + 1;
    legacy.triggerApproval();
    await legacy.until(() => legacy.settledCount() >= first);
    if (allowVisible) {
      const retry = legacy.settledCount() + 1;
      legacy.triggerApproval();
      await legacy.until(() => legacy.settledCount() >= retry);
    }
    return allowVisible ? 'retried-while-visible' : 'action-completed';
  };

  let actionDone = false;
  await withUiSession(legacy.page, async () => {
    const action = runActionWithRetry().then(value => {
      actionDone = true;
      return value;
    });
    await legacy.until(() => legacy.clickCount() >= 1);
    await drained();
    // Handler must still be waiting for the fading button to hide before Playwright retries.
    assert.equal(legacy.clickCount(), 1);
    assert.equal(actionDone, false);
    fadeOut.resolve();
    assert.equal(await action, 'action-completed');
  });
  assert.equal(legacy.clickCount(), 1);

  // Triggering between sessions on 1.42-1.43 stays a no-op.
  legacy.triggerApproval();
  await drained();
  assert.equal(legacy.clickCount(), 1);

  // Session 2 uses its own lifecycle listeners so a crash while Session 2 is active is suppressed.
  crashHold = held(scope);
  const crashError = new Error('Target crashed');
  await assert.rejects(() => withUiSession(legacy.page, async () => {
    legacy.triggerApproval();
    await legacy.until(() => legacy.clickCount() >= 2);
    legacy.emitCrash();
    crashHold.reject(crashError);
    // Keep the session active until the handler catches and classifies the crash.
    await drained();
    throw crashError;
  }), error => error === crashError);
  assert.equal(registrations, 1);
  assert.equal(legacy.clickCount(), 2);
  assert.equal(legacy.pageListeners('close'), 0);
  assert.equal(legacy.pageListeners('crash'), 0);
  assert.equal(legacy.browserListeners('disconnected'), 0);
});

test('withUiSession fails with PluginApprovalError even if foreground succeeds, and preserves foregroundError', async () => {
  const drained = drainer();
  const clickError = new Error('allow button detached');
  const live = fakePlaywrightPage({
    onAllowClick: async () => { throw clickError; },
  });

  await assert.rejects(() => withUiSession(live.page, async () => {
    live.triggerApproval();
    await drained();
    // Even if the page closes later before exit, an already-recorded approval error stays fatal.
    live.emitClose();
    return 'foreground-ok';
  }), sameAs(anInstanceOf(PluginApprovalError, { code: 'plugin_approval_failed', cause: clickError })));

  const foregroundTimeout = new Error('foreground timed out');
  const both = fakePlaywrightPage({
    onAllowClick: async () => { throw clickError; },
  });
  await assert.rejects(() => withUiSession(both.page, async () => {
    both.triggerApproval();
    await drained();
    throw foregroundTimeout;
  }), sameAs(anInstanceOf(PluginApprovalError, {
    code: 'plugin_approval_failed',
    cause: clickError,
    foregroundError: foregroundTimeout,
  })));
});

test('withUiSession suppresses handler errors on live page close, crash, browser disconnect, and after exit', async (t) => {
  const scope = cleanupScope(t);
  const drained = drainer();

  for (const kind of ['close', 'crash', 'disconnect']) {
    const clickHold = held(scope);
    const teardownError = new Error(`Target closed (${kind})`);
    const driver = fakePlaywrightPage({
      onAllowClick: async () => { await clickHold.promise; },
    });
    // Keep foreground active across the rejection so only live teardown detection can suppress it.
    await assert.rejects(() => withUiSession(driver.page, async () => {
      driver.triggerApproval();
      await driver.until(() => driver.clickCount() >= 1);
      if (kind === 'close') driver.emitClose();
      else if (kind === 'crash') driver.emitCrash();
      else driver.emitDisconnect();
      clickHold.reject(teardownError);
      await drained();
      throw teardownError;
    }), error => error === teardownError);
    assert.equal(driver.pageListeners('close'), 0);
    assert.equal(driver.pageListeners('crash'), 0);
    assert.equal(driver.browserListeners('disconnected'), 0);
  }

  // An orphaned click settling after withUiSession exited stays quiet and does not poison the next session.
  const orphanedClick = held(scope);
  const driver = fakePlaywrightPage({
    onAllowClick: async () => { await orphanedClick.promise; },
  });
  const foregroundError = new Error('foreground failed first');
  await assert.rejects(() => withUiSession(driver.page, async () => {
    driver.triggerApproval();
    await driver.until(() => driver.clickCount() >= 1);
    throw foregroundError;
  }), error => error === foregroundError);
  orphanedClick.reject(new Error('late orphaned click failure'));
  await drained();
  assert.equal(await withUiSession(driver.page, async () => 'next-session-ok'), 'next-session-ok');
});

test('withUiSession releases listeners and session lock when handler registration or cleanup fails', async () => {
  const drained = drainer();
  const registerError = new Error('protocol rejected registration');
  const regDriver = fakePlaywrightPage({
    onRegister: async () => { throw registerError; },
  });
  await assert.rejects(() => withUiSession(regDriver.page, async () => 'unreachable'), error => error === registerError);
  assert.equal(regDriver.pageListeners('close'), 0);
  assert.equal(regDriver.pageListeners('crash'), 0);
  assert.equal(regDriver.browserListeners('disconnected'), 0);
  assert.equal(regDriver.handlerCount(), 0);

  const removeError = new Error('removeLocatorHandler failed');
  const liveCleanup = fakePlaywrightPage({ onRemove: async () => { throw removeError; } });
  await assert.rejects(() => withUiSession(liveCleanup.page, async () => 'ok'), error => error === removeError);
  assert.equal(liveCleanup.pageListeners('close'), 0);

  const foregroundError = new Error('foreground failed');
  const maskedByFg = fakePlaywrightPage({ onRemove: async () => { throw removeError; } });
  await assert.rejects(() => withUiSession(maskedByFg.page, async () => { throw foregroundError; }),
    error => error === foregroundError);

  const clickError = new Error('allow failed');
  const maskedByApproval = fakePlaywrightPage({
    onAllowClick: async () => { throw clickError; },
    onRemove: async () => { throw removeError; },
  });
  await assert.rejects(() => withUiSession(maskedByApproval.page, async () => {
    maskedByApproval.triggerApproval();
    await drained();
  }), sameAs(anInstanceOf(PluginApprovalError, { code: 'plugin_approval_failed', cause: clickError })));

  const closedCleanup = fakePlaywrightPage({ onRemove: async () => { throw removeError; } });
  const closedResult = await withUiSession(closedCleanup.page, async () => {
    closedCleanup.emitClose();
    return 'closed-cleanly';
  });
  assert.equal(closedResult, 'closed-cleanly');
});
