import { waitFor } from './fixture.mjs';

function readApproval(page) {
  return page.evaluate(() => {
    const root = window.document.querySelector('[data-testid="plugin-execution-approval"]');
    if (!root || root.getClientRects().length === 0) return null;
    const text = id => window.document.querySelector(`[data-testid="${id}"]`)?.textContent ?? '';
    return {
      plugin: text('plugin-execution-approval-plugin'),
      host: text('plugin-execution-approval-host'),
      progress: text('plugin-execution-approval-progress'),
    };
  });
}

// Paseo 0.19+ prompts once per (host, plugin) before mounting a plugin's client
// bundle inside the desktop or web app. Approve any queued plugin modal whenever
// Playwright encounters it blocking an action or wait. Older caller-supplied
// Playwright drivers without `addLocatorHandler` stay passive (0.16-0.18 never
// show this modal; 0.19+ fails visibly at the blocked action).
export async function allowPluginInApp(page) {
  if (typeof page.addLocatorHandler !== 'function') return;
  const modal = page.getByTestId('plugin-execution-approval');
  const allow = page.getByTestId('plugin-execution-approval-allow');
  await page.addLocatorHandler(modal, async () => {
    for (;;) {
      const before = await readApproval(page);
      if (!before) break;
      await allow.click();
      await waitFor(async () => {
        const after = await readApproval(page);
        return !after ||
          after.plugin !== before.plugin ||
          after.host !== before.host ||
          after.progress !== before.progress;
      }, 'plugin execution approval modal to close or advance');
    }
  });
}
