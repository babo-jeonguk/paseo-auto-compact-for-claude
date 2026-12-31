import { readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { present } from "./present";
import { readManifest, readRequest as readStoredRequest } from "./stored-files";

// The files of the one launch the plugin under test prepared in `home`, as a
// running Claude session writes them: a ledger of an idle session, and the
// receipts a test gives.
export async function observerFiles(home: string, now?: () => number) {
  const parent = join(home, "plugin-data/auto-compact-for-claude/observers",
    (await readdir(join(home, "plugin-data/auto-compact-for-claude/observers")))[0]);
  const manifest = await readManifest(parent);
  const recordedAt = now ?? (() => present(manifest.preparedAt, "the manifest's preparedAt"));
  const directory = join(parent, manifest.launchId);
  const ledger = {
    version: 1, launchId: manifest.launchId, generation: "gen-1", sessionId: "native-a",
    updatedAt: recordedAt(), revision: 2, activeTurns: [] as string[], pendingInputs: 0,
    ordinaryEndedAt: recordedAt(), ordinaryRevision: 2, clockEpoch: 0, transcriptPath: null,
    cacheRequest: { startedAt: recordedAt(), model: "claude-sonnet-4-6", policy: { ttl: "1h", source: "settings" } },
    compact: null as Record<string, unknown> | null, closed: false,
  };
  const saveLedger = () => writeFile(join(directory, "ledger.json"), JSON.stringify({ ...ledger, updatedAt: recordedAt() }));
  await saveLedger();
  const readRequest = () => readStoredRequest(directory);
  const writeReceipt = (id: string, value: Record<string, unknown>) =>
    writeFile(join(parent, "receipts", `${encodeURIComponent(id)}.json`), JSON.stringify(value));
  return {
    home, parent, directory, launchId: manifest.launchId, ledger,
    saveLedger, readRequest, writeReceipt,
  };
}
