// Matches Playwright's default action timeout; bounds waiting for the modal to
// close or advance after clicking Allow while letting page-close errors fail at once.
const APPROVAL_TRANSITION_TIMEOUT_MS = 30_000;
// Polling cadence while waiting for Paseo's modal fade-out or queue transition.
const APPROVAL_POLL_MS = 100;

const defaultPause = () => new Promise(resolve => setTimeout(resolve, APPROVAL_POLL_MS));

function readApproval(page) {
  return page.evaluate(() => {
    const root = window.document.querySelector('[data-testid="plugin-execution-approval"]');
    if (!root || root.getClientRects().length === 0) return null;
    const text = id => window.document.querySelector(`[data-testid="${id}"]`)?.textContent ?? '';
    // Paseo renders either the raw id or "<Display Name> (<id>)". Extracting the
    // stable id keeps an async display-name update during fade-out from looking like a new prompt.
    const stableId = value => value.match(/\(([^()]+)\)$/)?.[1] ?? value;
    return {
      pluginId: stableId(text('plugin-execution-approval-plugin')),
      hostId: stableId(text('plugin-execution-approval-host')),
      progress: text('plugin-execution-approval-progress'),
    };
  });
}

function isPageClosed(page, error) {
  return (typeof page.isClosed === 'function' && page.isClosed()) || error?.name === 'TargetClosedError';
}

function transitionTimeoutError(pluginId) {
  return Object.assign(
    new Error(`Timed out waiting for plugin execution approval modal to close or advance (${pluginId})`),
    { code: 'approval_transition_timeout', pluginId },
  );
}

// Paseo 0.19+ prompts once per (host, plugin) before mounting a plugin's client
// bundle inside the desktop or web app. Approve any queued plugin modal whenever
// Playwright encounters it blocking an action or wait. Older caller-supplied
// Playwright drivers without `addLocatorHandler` stay passive (0.16-0.18 never
// show this modal; 0.19+ fails visibly at the blocked action).
//
// Playwright dispatches locator-handler callbacks from an EventEmitter listener
// without catching rejections, so the callback never rejects: closed-page errors
// stop polling cleanly (the awaited foreground Playwright action rejects with
// TargetClosedError), and any other failure is handed to `onError` so harness
// cleanup and report writes still run.
export async function allowPluginInApp(page, {
  onError = error => { console.error(error); },
  pause = defaultPause,
  now = Date.now,
} = {}) {
  if (typeof page.addLocatorHandler !== 'function') return;
  const modal = page.getByTestId('plugin-execution-approval');
  const allow = page.getByTestId('plugin-execution-approval-allow');
  await page.addLocatorHandler(modal, async () => {
    try {
      for (;;) {
        const before = await readApproval(page);
        if (!before) return;
        await allow.click();
        const deadline = now() + APPROVAL_TRANSITION_TIMEOUT_MS;
        for (;;) {
          if (now() >= deadline) {
            onError(transitionTimeoutError(before.pluginId));
            return;
          }
          const after = await readApproval(page);
          if (!after) return;
          if (now() >= deadline) {
            onError(transitionTimeoutError(before.pluginId));
            return;
          }
          if (after.pluginId !== before.pluginId ||
            after.hostId !== before.hostId ||
            after.progress !== before.progress) break;
          await pause();
        }
      }
    } catch (error) {
      if (isPageClosed(page, error)) return;
      onError(error);
    }
  });
}
