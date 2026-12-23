// The desktop app's start as a user sees it: it becomes ready, or shows a
// startup error whose Retry the run clicks a few times. `awaitDesktopReady` is
// the rule and `desktopScreen` reads and clicks the released app's window.
import { SECOND_MS } from '../../shared/units.ts';

// How long the click on a visible Retry may take.
const CLICK_MS = 30 * SECOND_MS;

// The app showed another startup error after its last allowed retry.
export class AppNotReady extends Error {
  name = 'AppNotReady';

  constructor(launch, retries) {
    super(`Launch ${launch} of the desktop app did not become ready after ${retries} retries`);
    Object.assign(this, { launch, retries });
  }
}

// Resolves once the app is ready, and rejects with AppNotReady when an error
// follows the last of `retries` clicks. An error counts once: it is a new one
// when it is another error than the one last clicked, or when that one was seen
// gone before it; the same words are no sign of either. `until(read)` polls
// `read` for a value; the start's own limit ends it, so an error that never
// leaves is that limit's failure and spends no retry. `diagnose(error)` gives
// what the report keeps of each error in `errors`.
export async function awaitDesktopReady(screen, { launch, retries, errors, until, diagnose, signal }) {
  let clicks = 0;
  let attempt = 0;
  let clicked = null;
  for (;;) {
    const seen = await until(async () => {
      const now = await screen.observe();
      if (now.ready) return now;
      if (!now.error) {
        clicked = null;
        return null;
      }
      return clicked && await screen.same(clicked, now.error) ? null : now;
    });
    if (seen.ready) return;
    const entry = { launch, attempt: ++attempt, clicked: false };
    errors.push(entry);
    Object.assign(entry, await diagnose(seen.error, entry));
    if (clicks === retries) throw new AppNotReady(launch, retries);
    signal.throwIfAborted();
    // An error that left before the click spends no retry.
    if (!await screen.retry(seen.error)) continue;
    entry.clicked = true;
    clicks += 1;
    clicked = seen.error;
  }
}

// The app's window. An error is known by its own Retry button, the element
// itself: the app takes the error screen away as a retry starts and builds
// another for the next error, and an element, unlike a locator, never comes to
// mean the next one.
export function desktopScreen(page) {
  const ready = page.getByText('New workspace', { exact: true }).first();
  const buttons = page.getByRole('button', { name: 'Retry', exact: true });
  return {
    async observe() {
      if (await ready.isVisible()) return { ready: true };
      for (const button of await buttons.elementHandles())
        if (await button.isVisible()) return { error: button };
      return {};
    },
    same: (one, other) => page.evaluate(([a, b]) => a === b, [one, other]),
    // Clicks this error's Retry, and says whether it was still there to click.
    async retry(button) {
      try {
        await button.click({ timeout: CLICK_MS });
        return true;
      } catch (error) {
        if (await button.evaluate(element => element.isConnected)) throw error;
        return false;
      }
    },
  };
}
