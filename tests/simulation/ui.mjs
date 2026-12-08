// Paseo 0.19+ prompts once per (host, plugin) before mounting a plugin's client
// bundle inside the desktop or web app. Approve any queued plugin modal whenever
// Playwright encounters it blocking an action or wait.
export function allowPluginInApp(page) {
  const modal = page.getByTestId('plugin-execution-approval');
  const allow = page.getByTestId('plugin-execution-approval-allow');
  const snapshot = () => page.evaluate(() => {
    const root = window.document.querySelector('[data-testid="plugin-execution-approval"]');
    if (!root || root.getClientRects().length === 0) return null;
    const text = id => window.document.querySelector(`[data-testid="${id}"]`)?.textContent ?? '';
    return {
      plugin: text('plugin-execution-approval-plugin'),
      host: text('plugin-execution-approval-host'),
      progress: text('plugin-execution-approval-progress'),
    };
  });
  return page.addLocatorHandler(modal, async () => {
    for (;;) {
      const before = await snapshot();
      if (!before) break;
      await allow.click();
      await page.waitForFunction(prev => {
        const root = window.document.querySelector('[data-testid="plugin-execution-approval"]');
        if (!root || root.getClientRects().length === 0) return true;
        const text = id => window.document.querySelector(`[data-testid="${id}"]`)?.textContent ?? '';
        return text('plugin-execution-approval-plugin') !== prev.plugin ||
          text('plugin-execution-approval-host') !== prev.host ||
          text('plugin-execution-approval-progress') !== prev.progress;
      }, before);
    }
  });
}
