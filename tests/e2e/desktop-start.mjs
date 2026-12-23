// The desktop app's start as a user sees it: it becomes ready, or shows a
// startup error whose Retry the run clicks a few times. `awaitDesktopReady` is
// the rule and `desktopScreen` looks at the released app's window.
import { randomUUID } from 'node:crypto';

// The app showed another startup error after its last allowed retry.
export class AppNotReady extends Error {
  name = 'AppNotReady';

  constructor(launch, retries) {
    super(`Launch ${launch} of the desktop app did not become ready after ${retries} retries`);
    Object.assign(this, { launch, retries });
  }
}

// Resolves once the app is ready, and rejects with AppNotReady when an error
// that follows the last of `retries` clicks is still shown once it is recorded.
// An error counts once: it is a new one when it is another error than the one
// last clicked, or when that one was seen gone before it; the same words are no
// sign of either. `until(read)` polls `read` for a value; the start's own limit
// ends it, so an error that never leaves is that limit's failure and spends no
// retry. `diagnose(error)` gives what the report keeps of each error in
// `errors`. Its `clicked` is null while a click has no answer: one that is lost
// fails the start with its own error, as the app may have acted on it.
export async function awaitDesktopReady(screen, { launch, retries, errors, until, diagnose, signal }) {
  // Nothing is done or recorded once the start has ended, whatever it awaited.
  const live = async (answer) => {
    const value = await answer;
    signal.throwIfAborted();
    return value;
  };
  let clicks = 0;
  let attempt = 0;
  let clicked = null;
  for (;;) {
    const seen = await live(until(async () => {
      const now = await screen.look();
      if (now.ready) return now;
      if (!now.error) clicked = null;
      return now.error && now.error !== clicked ? now : null;
    }));
    if (seen.ready) return;
    clicked = null;
    const entry = { launch, attempt: ++attempt, clicked: false };
    errors.push(entry);
    Object.assign(entry, await live(diagnose(seen.error, entry)));
    // The screen may have changed while the error was recorded, so it is looked
    // at again: only this error, still shown, is clicked or ends the start.
    const last = clicks === retries;
    if (!last) entry.clicked = null;
    const now = await live(screen.look(last ? {} : { click: seen.error }));
    entry.clicked = now.clicked === true;
    if (now.ready) return;
    if (now.error !== seen.error) continue;
    if (last) throw new AppNotReady(launch, retries);
    clicks += 1;
    clicked = seen.error;
  }
}

// Runs in the app's window: what it shows, and the click on the error `click`
// if that is the one shown, in one turn of the page, so nothing changes between
// the two. An error is known by its own Retry button, the element itself: the
// app takes the error screen away as a retry starts and builds another for the
// next error. `fresh` names an element not seen before.
function lookAt({ click, fresh }) {
  const { document, XPathResult } = window;
  const shown = (path) => {
    const found = document.evaluate(path, document, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
    for (let i = 0; i < found.snapshotLength; i++)
      if (found.snapshotItem(i).checkVisibility({ visibilityProperty: true })) return found.snapshotItem(i);
    return null;
  };
  if (shown('//body//*[text()[normalize-space()="New workspace"]]')) return { ready: true };
  const button = shown('//body//*[@role="button" or self::button][normalize-space()="Retry"]');
  if (!button) return {};
  const names = window[Symbol.for('startup errors seen')] ??= new WeakMap();
  if (!names.has(button)) names.set(button, fresh);
  const error = names.get(button);
  if (error !== click) return { error };
  button.click();
  return { error, clicked: true };
}

// The app's window: `look()` gives `{ ready: true }`, `{ error }` with the
// shown error's name, or `{}` for neither. `look({ click: error })` also clicks
// that error's Retry if it is the one shown, and then says `clicked: true`.
export const desktopScreen = page => ({
  look: ({ click } = {}) => page.evaluate(lookAt, { click, fresh: randomUUID() }),
});
