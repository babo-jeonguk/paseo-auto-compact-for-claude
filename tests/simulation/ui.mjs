import { failureOf } from '../../shared/wait-all.ts';
import { MissingDependency } from './scope.mjs';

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
//
// Each approval the handler starts is a work `owner` tracks (Table D of the
// run's design). The function Playwright calls always resolves: it awaits a
// classification that never rejects. An approval that fails while the session
// is active joins the session's outcome; one that fails after the session
// ended, with the page live, rejects its tracked work, so the owner notes it;
// one that fails once the page or browser is gone is `evidence`
// (`{ gone: true, error }`) and settles; a removal failure once the page is
// gone is evidence too. Both `owner` and `evidence` (a list) are required.
// The close, crash and disconnect listeners stay attached until the last
// approval of the session settles.
export async function withUiSession(page, fn, { owner, evidence } = {}) {
  if (!owner) throw new MissingDependency('withUiSession', 'owner', 'the owner of its approvals');
  if (!Array.isArray(evidence)) throw new MissingDependency('withUiSession', 'evidence', 'the list for evidence of approvals that fail after the session');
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
  let listening = true;
  const stopListening = () => {
    if (!listening) return;
    listening = false;
    if (hasPageEvents) {
      page.off('close', markGone);
      page.off('crash', markGone);
    }
    if (hasBrowserEvents) browser.off('disconnected', markGone);
  };

  // Whether the session still takes approvals, whether it has ended, its
  // approvals' failures while active, and how many approvals are in flight.
  let admitted = true, ended = false, inFlight = 0;
  const approvalFailures = [];
  const allow = typeof page.addLocatorHandler === 'function'
    ? page.getByTestId('plugin-execution-approval-allow')
    : null;
  const canRemove = typeof page.removeLocatorHandler === 'function';
  let removableRegistered = false;

  // One approval's failure, by when it happened: what the tracked work then
  // rejects with, or null.
  const classify = error => {
    if (isGone()) {
      evidence.push({ gone: true, error });
      return null;
    }
    if (!ended) {
      approvalFailures.push(error);
      return null;
    }
    return new PluginApprovalError(error);
  };
  const approve = async () => {
    if (!admitted) return;
    inFlight += 1;
    const classified = (async () => {
      try {
        await allow.click();
        // Playwright 1.44+ waits for the trigger locator to hide by default
        // (noWaitAfter: false). Earlier 1.42-1.43 drivers (which also lack
        // removeLocatorHandler) do not, so wait explicitly before returning
        // so a retried action cannot click the fading button again.
        if (!canRemove) await allow.waitFor({ state: 'hidden' });
        return null;
      } catch (error) {
        return classify(error);
      } finally {
        inFlight -= 1;
        if (ended && inFlight === 0) stopListening();
      }
    })();
    owner.track('plugin approval', async () => {
      const failure = await classified;
      if (failure) throw failure;
    });
    await classified;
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
    // The session ends here: no approval is admitted after it, and one still
    // in flight is classified as after the end.
    admitted = false;
    ended = true;
    if (slot.current === approve) slot.current = null;
    try {
      if (removableRegistered) {
        try {
          await page.removeLocatorHandler(allow);
        } catch (error) {
          if (isGone()) evidence.push({ gone: true, error });
          else cleanupError = error;
        }
      }
    } finally {
      slot.active = false;
      if (!slot.registered) sessions.delete(page);
      if (inFlight === 0) stopListening();
    }
  }

  // Approvals first (the foreground failure rides along in them), then the
  // foreground failure alone when no approval failed, then the removal failure.
  const failures = [];
  if (approvalFailures.length > 0) {
    failures.push(new PluginApprovalError(failureOf(approvalFailures), foregroundFailed ? foregroundError : undefined));
  } else if (foregroundFailed) {
    failures.push(foregroundError);
  }
  if (cleanupError !== null) failures.push(cleanupError);
  if (failures.length > 0) throw failureOf(failures);
  return result;
}
