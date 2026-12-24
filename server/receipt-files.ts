import { join } from 'node:path';
import { z } from 'zod';
import type { Files } from './files';
import { filesystemErrorCode, missing, ObserverFileFault, type StoredOperation } from './model';
import { readObserverFile } from './observer-file';
import { failureOf } from './group';

// The one entry of a conversation's folder that is not a launch.
export const RECEIPTS_DIRECTORY = 'receipts';
// The observer a request was prepared for, as a receipt and the ledger name it.
export const PreparedIdentitySchema = z.object({
  launchId: z.string(), generation: z.string(), sessionId: z.string().nullable(),
  revision: z.number().int(),
});
// A receipt as the server reads it; the observer's tests read every value the
// Mod writes with this.
export const ReceiptSchema = z.object({
  id: z.string(), launchId: z.string(), generation: z.string(), sessionId: z.string().nullable(),
  revision: z.number().int(), status: z.enum(['completed', 'failed', 'unknown']),
  reason: z.string().nullable(), observedAt: z.number(),
  refusal: z.string().nullable().optional(),
  preparation: z.string().optional(),
  prepared: PreparedIdentitySchema.nullable().optional(),
});
type Receipt = z.output<typeof ReceiptSchema>;

// At most this many removals per pass; the next pass goes on.
const SWEEP_REMOVAL_LIMIT = 100;
const receiptReadOptions = { inPlace: true, placeholder: true };

// The receipt files of every conversation under `observers`. `parent` is a
// conversation's own folder. What a receipt proves is its reader's decision.
export function createReceiptFiles(options: {
  files: Files;
  observers: string;
  conversationDirectory: (agentId: string) => string;
}) {
  const { files, observers, conversationDirectory } = options;
  const receiptName = (id: string) => encodeURIComponent(id) + '.json';
  const receiptPath = (agentId: string, id: string) =>
    join(conversationDirectory(agentId), RECEIPTS_DIRECTORY, receiptName(id));
  async function receiptDirectory(parent: string) {
    // Never traverse a linked agent/receipt directory during cleanup.
    for (const path of [observers, parent, join(parent, RECEIPTS_DIRECTORY)]) {
      try {
        const info = await files.lstat(path);
        if (!info.isDirectory() || info.isSymbolicLink())
          throw new ObserverFileFault('Unsafe observer receipt directory', path, { code: 'not_a_directory' });
      } catch (error) {
        if (missing(error)) return null;
        throw error;
      }
    }
    return join(parent, RECEIPTS_DIRECTORY);
  }
  return {
    async directoryForOpen(parent: string): Promise<string> {
      // Before anything is created: a link here would make the observer
      // write through it, so the open fails alone. A missing or non-folder
      // path falls through to mkdir, whose failure is the open's alone.
      for (const path of [observers, parent, join(parent, RECEIPTS_DIRECTORY)]) {
        try {
          if ((await files.lstat(path)).isSymbolicLink())
            throw new ObserverFileFault('Unsafe observer folder', path, { code: 'not_a_directory' });
        } catch (error) {
          if (error instanceof ObserverFileFault) throw error;
          const code = filesystemErrorCode(error);
          if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
        }
      }
      const receipts = join(parent, RECEIPTS_DIRECTORY);
      await files.mkdir(receipts, { recursive: true, mode: 0o700 });
      return receipts;
    },
    async reserve(parent: string, id: string): Promise<void> {
      await files.mkdir(join(parent, RECEIPTS_DIRECTORY), { recursive: true, mode: 0o700 });
      // Pre-create the file for the Mod filesystem capability. Never erase a receipt.
      await files.writeFile(join(parent, RECEIPTS_DIRECTORY, receiptName(id)), '{}', { mode: 0o600, flag: 'wx' })
        .catch(error => { if (filesystemErrorCode(error) !== 'EEXIST') throw error; });
    },
    async read(parent: string, id: string): Promise<Receipt | null> {
      const file = await readObserverFile(files, join(parent, RECEIPTS_DIRECTORY, receiptName(id)), ReceiptSchema,
        receiptReadOptions);
      return file.kind === 'value' ? file.value : null;
    },
    async remove(agentId: string, operationId: string): Promise<void> {
      const directory = await receiptDirectory(conversationDirectory(agentId));
      if (directory) await files.rm(join(directory, receiptName(operationId)), { force: true });
    },
    async sweep(retained: readonly Readonly<Pick<StoredOperation, 'agentId' | 'id'>>[], cutoff: number): Promise<void> {
      // Retained records protect even empty/partial receipts and old pending
      // work. This also finds receipts orphaned before the native checkpoint,
      // or recreated by a late save from an already-open older observer.
      const protectedFiles = new Set(retained.map(operation => receiptPath(operation.agentId, operation.id)));
      const parents = await files.readdir(observers, { withFileTypes: true }).catch((error: unknown) => {
        if (missing(error)) return [];
        throw error;
      });
      // A fault (a link, an oversized or unreadable file) is collected so the
      // other orphans still go; the sweep hands every failure over at its end.
      const failures: unknown[] = [];
      let removed = 0;
      sweep: for (const parent of parents) {
        if (!parent.isDirectory() || !/^[a-f0-9]{64}$/.test(parent.name)) continue;
        // A folder that cannot be checked or listed is delivered like a
        // receipt that cannot be read, and the other folders are still swept.
        let directory: string | null, names: string[];
        try {
          directory = await receiptDirectory(join(observers, parent.name));
          if (!directory) continue;
          names = await files.readdir(directory);
        } catch (error) { failures.push(error); continue; }
        for (const name of names) {
          if (!name.endsWith('.json')) continue;
          const path = join(directory, name);
          if (protectedFiles.has(path)) continue;
          let receipt;
          try { receipt = await readObserverFile(files, path, ReceiptSchema, receiptReadOptions); }
          catch (error) { failures.push(error); continue; }
          // A placeholder, torn or misnamed receipt has only its file's time.
          const timestamp = receipt.kind === 'value' && receiptName(receipt.value.id) === name
            ? receipt.value.observedAt : receipt.kind === 'absent' ? null : receipt.modifiedAt;
          if (timestamp === null || timestamp > cutoff) continue;
          try { await files.rm(path, { force: true }); }
          catch (error) {
            if (!missing(error)) failures.push(error);
            continue;
          }
          if (++removed >= SWEEP_REMOVAL_LIMIT) break sweep;
        }
      }
      if (failures.length) throw failureOf(failures);
    },
  };
}
