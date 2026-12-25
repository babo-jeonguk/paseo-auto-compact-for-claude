import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { MissingDependency } from '../simulation/scope.mjs';
import { PluginApprovalError, UiSessionActiveError, withUiSession } from '../simulation/ui.mjs';
import { changes } from '../support/changes.ts';
import { drainer } from '../support/drained.ts';
import { gate, held } from '../support/gate.ts';
import { anInstanceOf, assertSame, sameAs } from '../support/same.ts';
import { cleanupScope } from '../support/scope.ts';
import { fakeTimers } from '../support/timers.ts';
import { trackedWorks } from '../support/tracked.ts';

// An owner of approvals that records what it was noted, for a test that
// expects a note (a cleanup scope fails the test on one).
function recordingOwner() {
  const notes = [];
  const works = trackedWorks({ note: failure => { notes.push(failure); }, clock: fakeTimers() });
  return { notes, owner: { start: works.start, track: works.track } };
}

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

test('withUiSession stays passive on Playwright drivers without addLocatorHandler and rejects nested calls', async (t) => {
  const { page, pageListeners, browserListeners } = fakePlaywrightPage({ withAdd: false, withBrowser: false });

  const value = await withUiSession(page, async (p) => {
    assert.equal(p, page);
    await assert.rejects(() => withUiSession(page, async () => 'nested', { owner: cleanupScope(t), evidence: [] }),
      sameAs(anInstanceOf(UiSessionActiveError, { code: 'ui_session_already_active' })));
    return 'ok';
  }, { owner: cleanupScope(t), evidence: [] });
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
  }, { owner: cleanupScope(t), evidence: [] });
  await removeHold.reached;
  // While removeLocatorHandler is still in flight, a second session on the same page is rejected.
  await assert.rejects(() => withUiSession(modern.page, async () => 'overlap', { owner: cleanupScope(t), evidence: [] }),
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
  assert.equal(await withUiSession(modern.page, async () => 'second-done', { owner: cleanupScope(t), evidence: [] }), 'second-done');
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
  }, { owner: cleanupScope(t), evidence: [] });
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
  }, { owner: cleanupScope(t), evidence: [] }), error => error === crashError);
  assert.equal(registrations, 1);
  assert.equal(legacy.clickCount(), 2);
  assert.equal(legacy.pageListeners('close'), 0);
  assert.equal(legacy.pageListeners('crash'), 0);
  assert.equal(legacy.browserListeners('disconnected'), 0);
});

test('withUiSession fails with PluginApprovalError even if foreground succeeds, and preserves foregroundError', async (t) => {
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
  }, { owner: cleanupScope(t), evidence: [] }), sameAs(anInstanceOf(PluginApprovalError, { code: 'plugin_approval_failed', cause: clickError })));

  const foregroundTimeout = new Error('foreground timed out');
  const both = fakePlaywrightPage({
    onAllowClick: async () => { throw clickError; },
  });
  await assert.rejects(() => withUiSession(both.page, async () => {
    both.triggerApproval();
    await drained();
    throw foregroundTimeout;
  }, { owner: cleanupScope(t), evidence: [] }), sameAs(anInstanceOf(PluginApprovalError, {
    code: 'plugin_approval_failed',
    cause: clickError,
    foregroundError: foregroundTimeout,
  })));
});

test('D4: an approval that fails once the page or browser is gone is evidence, and the listeners go with the session', async (t) => {
  const scope = cleanupScope(t);
  const drained = drainer();

  for (const kind of ['close', 'crash', 'disconnect']) {
    const clickHold = held(scope);
    const teardownError = new Error(`Target closed (${kind})`);
    const approvals = [];
    const driver = fakePlaywrightPage({
      onAllowClick: async () => { await clickHold.promise; },
    });
    // Keep foreground active across the rejection so only live teardown detection can classify it.
    await assert.rejects(() => withUiSession(driver.page, async () => {
      driver.triggerApproval();
      await driver.until(() => driver.clickCount() >= 1);
      if (kind === 'close') driver.emitClose();
      else if (kind === 'crash') driver.emitCrash();
      else driver.emitDisconnect();
      clickHold.reject(teardownError);
      await drained();
      throw teardownError;
    }, { owner: scope, evidence: approvals }), error => error === teardownError);
    assertSame(approvals, [{ gone: true, error: teardownError }]);
    assert.equal(driver.pageListeners('close'), 0);
    assert.equal(driver.pageListeners('crash'), 0);
    assert.equal(driver.browserListeners('disconnected'), 0);
  }
});

test('D3, D6: an approval that fails after the session ended, with the page live, is noted to the owner; the listeners stay until it settles', async (t) => {
  const { owner, notes } = recordingOwner();
  const drained = drainer();
  const approvals = [];
  const orphanedClick = held(cleanupScope(t));
  const driver = fakePlaywrightPage({
    onAllowClick: async () => { await orphanedClick.promise; },
  });
  const foregroundError = new Error('foreground failed first');
  await assert.rejects(() => withUiSession(driver.page, async () => {
    driver.triggerApproval();
    await driver.until(() => driver.clickCount() >= 1);
    throw foregroundError;
  }, { owner, evidence: approvals }), error => error === foregroundError);
  assert.equal(driver.pageListeners('crash'), 1, 'still watching while an approval is in flight');
  const late = new Error('late orphaned click failure');
  orphanedClick.reject(late);
  await drained();
  assertSame(notes.map(({ phase, name, error }) => ({ phase, name, error })),
    [{ phase: 'tracked', name: 'plugin approval', error: anInstanceOf(PluginApprovalError, { cause: late }) }]);
  assert.equal(driver.pageListeners('crash'), 0);
  // It does not poison the next session.
  assert.equal(await withUiSession(driver.page, async () => 'next-session-ok', { owner, evidence: approvals }), 'next-session-ok');
  assertSame(approvals, []);
});

test('D7: a crash after the session ended, with an approval in flight, makes its failure evidence', async (t) => {
  const { owner, notes } = recordingOwner();
  const drained = drainer();
  const click = held(cleanupScope(t));
  const approvals = [];
  const driver = fakePlaywrightPage({ onAllowClick: async () => { await click.promise; } });
  await withUiSession(driver.page, async () => {
    driver.triggerApproval();
    await driver.until(() => driver.clickCount() >= 1);
  }, { owner, evidence: approvals });
  driver.emitCrash();
  const crashed = new Error('Target crashed');
  click.reject(crashed);
  await drained();
  assertSame(approvals, [{ gone: true, error: crashed }]);
  assertSame(notes, []);
});

test('D13: several approvals that fail while the session is active all join its outcome', async (t) => {
  const drained = drainer();
  const first = new Error('allow detached'), second = new Error('allow covered');
  const failures = [first, second];
  const driver = fakePlaywrightPage({ onAllowClick: async () => { throw failures.shift(); } });
  await assert.rejects(() => withUiSession(driver.page, async () => {
    driver.triggerApproval();
    await drained();
    driver.triggerApproval();
    await drained();
  }, { owner: cleanupScope(t), evidence: [] }), sameAs(anInstanceOf(PluginApprovalError, { cause: anInstanceOf(AggregateError, { errors: [first, second] }) })));
});

test('D10: once the session ended, its handler admits no approval, even when its removal failed', async (t) => {
  const removeError = new Error('removeLocatorHandler failed');
  const driver = fakePlaywrightPage({ onRemove: async () => { throw removeError; } });
  await assert.rejects(() => withUiSession(driver.page, async () => 'ok', { owner: cleanupScope(t), evidence: [] }), error => error === removeError);
  driver.triggerApproval();
  await driver.until(() => driver.settledCount() >= 1);
  assert.equal(driver.clickCount(), 0);
});

// Each missing dependency on its own, the other given: the session is not
// taken, nothing runs, and the failure names the one it lacks.
for (const missing of ['owner', 'evidence']) {
  test(`withUiSession takes no session without its ${missing}`, async (t) => {
    const { page } = fakePlaywrightPage();
    let ran = false;
    const given = { owner: cleanupScope(t), evidence: [] };
    delete given[missing];
    await assert.rejects(() => withUiSession(page, async () => { ran = true; }, given),
      sameAs(anInstanceOf(MissingDependency, { dependency: missing })));
    assert.equal(ran, false);
  });
}

test('withUiSession releases listeners and session lock when handler registration or cleanup fails', async (t) => {
  const drained = drainer();
  const registerError = new Error('protocol rejected registration');
  const regDriver = fakePlaywrightPage({
    onRegister: async () => { throw registerError; },
  });
  await assert.rejects(() => withUiSession(regDriver.page, async () => 'unreachable', { owner: cleanupScope(t), evidence: [] }), error => error === registerError);
  assert.equal(regDriver.pageListeners('close'), 0);
  assert.equal(regDriver.pageListeners('crash'), 0);
  assert.equal(regDriver.browserListeners('disconnected'), 0);
  assert.equal(regDriver.handlerCount(), 0);

  const removeError = new Error('removeLocatorHandler failed');
  const liveCleanup = fakePlaywrightPage({ onRemove: async () => { throw removeError; } });
  await assert.rejects(() => withUiSession(liveCleanup.page, async () => 'ok', { owner: cleanupScope(t), evidence: [] }), error => error === removeError);
  assert.equal(liveCleanup.pageListeners('close'), 0);

  const foregroundError = new Error('foreground failed');
  const maskedByFg = fakePlaywrightPage({ onRemove: async () => { throw removeError; } });
  await assert.rejects(() => withUiSession(maskedByFg.page, async () => { throw foregroundError; }, { owner: cleanupScope(t), evidence: [] }),
    sameAs(anInstanceOf(AggregateError, { errors: [foregroundError, removeError] })));

  const clickError = new Error('allow failed');
  const maskedByApproval = fakePlaywrightPage({
    onAllowClick: async () => { throw clickError; },
    onRemove: async () => { throw removeError; },
  });
  await assert.rejects(() => withUiSession(maskedByApproval.page, async () => {
    maskedByApproval.triggerApproval();
    await drained();
  }, { owner: cleanupScope(t), evidence: [] }), sameAs(anInstanceOf(AggregateError, { errors: [
    anInstanceOf(PluginApprovalError, { code: 'plugin_approval_failed', cause: clickError }),
    removeError,
  ] })));

  const approvalAndForeground = fakePlaywrightPage({
    onAllowClick: async () => { throw clickError; },
    onRemove: async () => { throw removeError; },
  });
  await assert.rejects(() => withUiSession(approvalAndForeground.page, async () => {
    approvalAndForeground.triggerApproval();
    await drained();
    throw foregroundError;
  }, { owner: cleanupScope(t), evidence: [] }), sameAs(anInstanceOf(AggregateError, { errors: [
    anInstanceOf(PluginApprovalError, { code: 'plugin_approval_failed', cause: clickError, foregroundError }),
    removeError,
  ] })));

  const closedCleanup = fakePlaywrightPage({ onRemove: async () => { throw removeError; } });
  const closedEvidence = [];
  const closedResult = await withUiSession(closedCleanup.page, async () => {
    closedCleanup.emitClose();
    return 'closed-cleanly';
  }, { owner: cleanupScope(t), evidence: closedEvidence });
  assert.equal(closedResult, 'closed-cleanly');
  assertSame(closedEvidence, [{ gone: true, error: removeError }]);
});
