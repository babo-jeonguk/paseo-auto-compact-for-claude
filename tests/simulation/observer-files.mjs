// The observer's files of one conversation, where the suites expect them. The
// layout is written out here instead of taken from the plugin: the plugin
// under test may be an earlier release, and a file it moved must fail a check
// rather than move the check with it. Each read is one read of what is there
// now: no waiting, no cache, no schema, and every error as it came.
import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

const parsed = async path => JSON.parse(await readFile(path, 'utf8'));

export function suiteObserverFiles(home) {
  function observerFiles(agentId) {
    const folderKey = createHash('sha256').update(agentId).digest('hex');
    const folder = join(home, 'plugin-data/auto-compact-for-claude/observers', folderKey);
    const current = () => parsed(join(folder, 'current.json'));
    const ledgerOf = launchId => parsed(join(folder, launchId, 'ledger.json'));
    return {
      folderKey, current, ledgerOf,
      // The ledger of the launch that is current at this read.
      async currentLedgerOnce() { return ledgerOf((await current()).launchId); },
      // The request of one launch, which a scenario also overwrites: `text` is
      // what `value` was parsed from.
      requestFile(launchId) {
        const path = join(folder, launchId, 'request.json');
        return { path, async read() {
          const text = await readFile(path, 'utf8');
          return { text, value: JSON.parse(text) };
        } };
      },
      receiptPath: operationId => join(folder, 'receipts', `${encodeURIComponent(operationId)}.json`),
      entries: () => readdir(folder),
      // No receipts folder is a conversation without receipts.
      async receiptNames() {
        try {
          return await readdir(join(folder, 'receipts'));
        } catch (error) {
          if (error.code === 'ENOENT') return [];
          throw error;
        }
      },
    };
  }
  return { observerFiles, receipt: async (agentId, operationId) => parsed(observerFiles(agentId).receiptPath(operationId)) };
}
