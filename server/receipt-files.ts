import { z } from 'zod';
import type { Files } from './files';
import type { StoredOperation } from './model';

export const RECEIPTS_DIRECTORY = 'receipts' as const;
export const PreparedIdentitySchema = z.object({
  launchId: z.string(), generation: z.string(), sessionId: z.string().nullable(),
  revision: z.number().int(),
});
export const ReceiptSchema = z.object({
  id: z.string(), launchId: z.string(), generation: z.string(), sessionId: z.string().nullable(),
  revision: z.number().int(), status: z.enum(['completed', 'failed', 'unknown']),
  reason: z.string().nullable(), observedAt: z.number(),
  refusal: z.string().nullable().optional(),
  preparation: z.string().optional(),
  prepared: PreparedIdentitySchema.nullable().optional(),
});
type Receipt = z.output<typeof ReceiptSchema>;

export function createReceiptFiles(_options: {
  files: Files;
  observers: string;
  conversationDirectory: (agentId: string) => string;
}) {
  return {
    async directoryForOpen(_parent: string): Promise<string> { throw new TypeError('not implemented'); },
    async reserve(_parent: string, _id: string): Promise<void> { throw new TypeError('not implemented'); },
    async read(_parent: string, _id: string): Promise<Receipt | null> { throw new TypeError('not implemented'); },
    async remove(_agentId: string, _operationId: string): Promise<void> { throw new TypeError('not implemented'); },
    async sweep(_retained: readonly Readonly<Pick<StoredOperation, 'agentId' | 'id'>>[], _cutoff: number): Promise<void> {
      throw new TypeError('not implemented');
    },
  };
}
