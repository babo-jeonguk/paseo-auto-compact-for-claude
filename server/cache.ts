import { MINUTE_MS, SECOND_MS } from '../shared/units';
import { isRecord } from '../shared/records';
import type { Files } from './files';

// Claude's two cache-write lifetimes.
const SHORT_TTL_MINUTES = 5;
const LONG_TTL_MINUTES = 60;
// No write older than the longest TTL can still be live.
const TRANSCRIPT_LOOKBACK_MS = LONG_TTL_MINUTES * MINUTE_MS;
// Claude stamps the transcript on its own clock, which may run slightly ahead
// of or behind the observer's and the server's.
const TRANSCRIPT_CLOCK_TOLERANCE_MS = SECOND_MS;

export type CacheSource = 'transcript' | 'settings' | 'environment' | 'default';
export interface CacheWindow {
  ttlMinutes: number;
  source: CacheSource;
  deadline: number;
  observedAt?: number;
  mixed?: boolean;
}
export interface CacheRequest {
  startedAt: number;
  model: string | null;
  policy: { ttl: '5m' | '1h' | null; source: 'settings' | 'environment' | 'default' };
}
interface Evidence { ttlMinutes: number; observedAt: number; mixed: boolean }
// A failure of the file system itself, which carries a string code (ENOENT,
// EACCES, EISDIR, …), as opposed to a defect in the code reading it.
const fileSystemError = (error: unknown) =>
  error instanceof Error && 'code' in error && typeof error.code === 'string';

// A container that is not a record reads as having no fields.
const fields = (value: unknown): Record<string, unknown> => isRecord(value) ? value : {};
const count = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

// Inspired by claude-cache's transcript approach. Keep metadata only, and stop
// at a compact boundary instead of inheriting a TTL from discarded context.
export function transcriptTtl(text: string, sessionId: string, model: string | null, now: number): Evidence | null {
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    let row: unknown;
    // Claude appends to the transcript, so its last line can be partial; a
    // line that is not JSON is skipped, and anything else is a defect.
    try { row = JSON.parse(lines[i]); } catch (error) {
      if (error instanceof SyntaxError) continue;
      throw error;
    }
    if (!isRecord(row)) continue;
    if (row.isSidechain || (row.sessionId && row.sessionId !== sessionId)) continue;
    if (row.isCompactSummary || row.compactMetadata || row.subtype === 'compact_boundary') break;
    if (row.type !== 'assistant') continue;
    const message = fields(row.message);
    if (model && message.model !== model) continue;
    if (typeof row.timestamp !== 'string') continue;
    const at = Date.parse(row.timestamp);
    if (!Number.isFinite(at) || at > now + TRANSCRIPT_CLOCK_TOLERANCE_MS || now - at > TRANSCRIPT_LOOKBACK_MS) continue;
    const creation = fields(fields(message.usage).cache_creation);
    const five = creation.ephemeral_5m_input_tokens, hour = creation.ephemeral_1h_input_tokens;
    if (five !== undefined && !count(five)) continue;
    if (hour !== undefined && !count(hour)) continue;
    const fivePositive = five !== undefined && five > 0;
    const hourPositive = hour !== undefined && hour > 0;
    if (fivePositive || hourPositive)
      return { ttlMinutes: fivePositive ? SHORT_TTL_MINUTES : LONG_TTL_MINUTES, observedAt: at, mixed: fivePositive && hourPositive };
    // Read-only responses refresh a previously observed prefix. Continue to its
    // latest write in the same context/model; absence falls back to policy.
  }
  return null;
}

export function createCacheReader(files: Files) {
  const entries = new Map<string, { size: number; mtime: number; text: string }>();
  // The transcript's bounded tail, or null when Claude's transcript cannot be
  // read as a file: a missing or unsupported transcript keeps the default
  // assumption and normal scheduling. Only a file system error means that; any
  // other failure, and a failure to close the file, is the caller's fault.
  async function tail(path: string): Promise<string | null> {
    let file;
    try { file = await files.open(path, 'r'); } catch (error) {
      if (fileSystemError(error)) return null;
      throw error;
    }
    try {
      let stat;
      try { stat = await file.stat(); } catch (error) {
        if (fileSystemError(error)) return null;
        throw error;
      }
      if (!stat.isFile()) return null;
      let cached = entries.get(path);
      if (!cached || cached.size !== stat.size || cached.mtime !== stat.mtimeMs) {
        const buffer = Buffer.alloc(Math.min(stat.size, 512 * 1024));
        let bytesRead;
        try { ({ bytesRead } = await file.read(buffer, 0, buffer.length, Math.max(0, stat.size - buffer.length))); }
        catch (error) {
          if (fileSystemError(error)) return null;
          throw error;
        }
        cached = { size: stat.size, mtime: stat.mtimeMs, text: buffer.subarray(0, bytesRead).toString('utf8') };
        // Bound memory even when many old sessions have been opened.
        if (entries.size >= 64) {
          const oldest = entries.keys().next();
          if (!oldest.done) entries.delete(oldest.value);
        }
        entries.set(path, cached);
      }
      return cached.text;
    } finally {
      await file.close();
    }
  }
  return async function cacheWindow(request: CacheRequest | null, transcriptPath: string | null,
    sessionId: string, endedAt: number | null, now: number): Promise<CacheWindow | null> {
    const startedAt = request?.startedAt ?? endedAt;
    if (startedAt === null || startedAt > now) return null;
    let evidence: Evidence | null = null;
    const text = transcriptPath ? await tail(transcriptPath) : null;
    if (text !== null) evidence = transcriptTtl(text, sessionId, request?.model ?? null, now);
    const policy = request?.policy;
    // Current writes describe what happened. An explicit policy takes priority
    // over an old write when the latest request only reports cache reads.
    const current = evidence && (evidence.observedAt >= startedAt - TRANSCRIPT_CLOCK_TOLERANCE_MS || !policy?.ttl)
      ? evidence : null;
    const ttlMinutes = current ? current.ttlMinutes
      : policy?.ttl === '5m' ? SHORT_TTL_MINUTES : LONG_TTL_MINUTES;
    const source: CacheSource = current ? 'transcript' : policy?.ttl ? policy.source : 'default';
    const deadline = startedAt + ttlMinutes * MINUTE_MS;
    return { ...(current ?? { ttlMinutes }), source, deadline };
  };
}
