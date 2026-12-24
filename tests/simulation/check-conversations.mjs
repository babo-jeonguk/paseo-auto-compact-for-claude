// Which conversations a failed check has to explain: each one it created, as
// the fixture that created it says, and each earlier one it takes, as the
// check itself says. They belong to that check alone. Node's async scope
// carries them, so a check that creates two conversations at once needs no
// argument for it, and work it left behind reaches no later check.
import { AsyncLocalStorage } from 'node:async_hooks';

const checks = new AsyncLocalStorage();

// Runs one check's work, its diagnosis included, with a list of its own.
export async function withinCheckConversations(work) {
  const check = { ids: new Set() };
  try {
    return await checks.run(check, work);
  } finally {
    check.ids = null;
  }
}

// Adds conversations to the running check, in the order first named. Outside a
// check, as in a run's setup, it does nothing; an ID an earlier check never
// got to is skipped. Nothing is read here.
export function useConversations(...ids) {
  const named = checks.getStore()?.ids;
  if (!named) return;
  for (const id of ids) if (id) named.add(id);
}

// The `diagnose` of the runners whose checks are about conversations: each
// one's row and last reply, or the error that kept them from being read, which
// hides no other conversation. A check about none gives nothing.
export async function diagnoseConversations({ fixture }) {
  const ids = [...checks.getStore()?.ids ?? []];
  if (ids.length === 0) return undefined;
  const conversations = [];
  for (const id of ids) {
    try {
      const row = await fixture.row(id);
      const lastAssistant = (await fixture.timeline(id)).findLast(entry => entry.item.type === 'assistant_message')?.item.text;
      conversations.push({ id, row, lastAssistant });
    } catch (error) {
      conversations.push({ id, error });
    }
  }
  return { conversations };
}
