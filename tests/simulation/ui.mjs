export class PluginApprovalError extends Error {
  constructor(cause, foregroundError) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    super(detail ? `Plugin execution approval failed: ${detail}` : 'Plugin execution approval failed', { cause });
    this.name = 'PluginApprovalError';
    this.code = 'plugin_approval_failed';
    if (foregroundError !== undefined) this.foregroundError = foregroundError;
  }
}

export class UiSessionActiveError extends Error {
  constructor() {
    super('A UI session is already active on this page');
    this.name = 'UiSessionActiveError';
    this.code = 'ui_session_already_active';
  }
}

// Tracks per-page session ownership, and (for Playwright 1.42-1.43 without
// removeLocatorHandler) the single forwarding handler slot bound to each page.
const sessions = new WeakMap();

// Paseo 0.19+ prompts once per (host, plugin) before mounting a plugin's client
// bundle inside the desktop or web app. Scope approval registration to an awaited
// session so approval failures have one owner and can never be ignored or escape
// Playwright's EventEmitter dispatch as unhandled rejections.
//
// Triggering directly on `plugin-execution-approval-allow` with Playwright's
// default `noWaitAfter: false` delegates fade-out dismissal to Playwright itself
// (all isolated harnesses install only this plugin). Close/crash/disconnect
// lifecycle events classify teardown deterministically without sniffing
// Playwright's unexported TargetClosedError.
export async function withUiSession(page, fn) {
  const existing = sessions.get(page);
  if (existing?.active) throw new UiSessionActiveError();

  const slot = existing ?? { active: false, registered: false, current: null };
  slot.active = true;
  sessions.set(page, slot);

  let gone = false;
  const markGone = () => { gone = true; };
  const browser = typeof page.context === 'function' ? page.context()?.browser?.() ?? null : null;
  const isGone = () => gone ||
    (typeof page.isClosed === 'function' && page.isClosed()) ||
    (typeof browser?.isConnected === 'function' && !browser.isConnected());

  const hasPageEvents = typeof page.on === 'function' && typeof page.off === 'function';
  const hasBrowserEvents = typeof browser?.on === 'function' && typeof browser?.off === 'function';
  if (hasPageEvents) {
    page.on('close', markGone);
    page.on('crash', markGone);
  }
  if (hasBrowserEvents) browser.on('disconnected', markGone);

  const scope = { active: true, error: null };
  const allow = typeof page.addLocatorHandler === 'function'
    ? page.getByTestId('plugin-execution-approval-allow')
    : null;
  const canRemove = typeof page.removeLocatorHandler === 'function';
  let removableRegistered = false;

  const approve = async () => {
    try {
      await allow.click();
      // Playwright 1.44+ waits for the trigger locator to hide by default
      // (noWaitAfter: false). Earlier 1.42-1.43 drivers (which also lack
      // removeLocatorHandler) do not, so wait explicitly before returning
      // so a retried action cannot click the fading button again.
      if (!canRemove) await allow.waitFor({ state: 'hidden' });
    } catch (error) {
      if (!scope.active || isGone()) return;
      if (scope.error === null) scope.error = error;
    }
  };

  let result;
  let foregroundFailed = false;
  let foregroundError;
  let cleanupError = null;
  try {
    if (allow) {
      if (canRemove) {
        await page.addLocatorHandler(allow, approve);
        removableRegistered = true;
      } else {
        if (!slot.registered) {
          await page.addLocatorHandler(allow, async () => {
            if (!slot.current) return;
            await slot.current();
          });
          slot.registered = true;
        }
        slot.current = approve;
      }
    }
    try {
      result = await fn(page);
    } catch (error) {
      foregroundFailed = true;
      foregroundError = error;
    }
  } finally {
    scope.active = false;
    if (slot.current === approve) slot.current = null;
    try {
      if (removableRegistered) {
        try {
          await page.removeLocatorHandler(allow);
        } catch (error) {
          if (!isGone()) cleanupError = error;
        }
      }
    } finally {
      slot.active = false;
      if (!slot.registered) sessions.delete(page);
      if (hasPageEvents) {
        page.off('close', markGone);
        page.off('crash', markGone);
      }
      if (hasBrowserEvents) browser.off('disconnected', markGone);
    }
  }

  if (scope.error !== null) {
    throw new PluginApprovalError(scope.error, foregroundFailed ? foregroundError : undefined);
  }
  if (foregroundFailed) throw foregroundError;
  if (cleanupError !== null) throw cleanupError;
  return result;
}
