import assert from 'node:assert/strict';
import { test } from 'node:test';
import { writeFile, utimes } from 'node:fs/promises';
import { join } from 'node:path';
import { cleanupScope } from '../../tests/support/scope';
import { createCacheReader, transcriptTtl, type CacheRequest } from './cache';
import { systemFiles } from '../runtime/files';

const now = Date.parse('2026-10-22T00:00:00Z');
const row = (five: number, hour: number, extra = {}) => JSON.stringify({
  type: 'assistant', sessionId: 'session', timestamp: new Date(now).toISOString(),
  message: { id: 'msg_1', model: 'claude-sonnet-4-6', usage: { input_tokens: 100, output_tokens: 18,
    cache_read_input_tokens: 100, cache_creation_input_tokens: five + hour,
    cache_creation: { ephemeral_1h_input_tokens: hour, ephemeral_5m_input_tokens: five } } }, ...extra,
}) + '\n';
const request: CacheRequest = { startedAt: now - 100, model: 'claude-sonnet-4-6',
  policy: { ttl: null, source: 'default' } };

test('native transcript usage with cache reads still provides one-hour TTL; mixed writes use the shorter TTL', () => {
  assert.equal(transcriptTtl(row(0, 10), 'session', request.model, now)?.ttlMinutes, 60);
  assert.equal(transcriptTtl(row(10, 0), 'session', request.model, now)?.ttlMinutes, 5);
  const mixed = transcriptTtl(row(1, 10), 'session', request.model, now);
  assert.equal(mixed?.ttlMinutes, 5); assert.equal(mixed?.mixed, true);
});

test('transcript parsing excludes other sessions, sidechains, old context and malformed partial tails', () => {
  assert.equal(transcriptTtl(row(0, 10, { sessionId: 'other' }), 'session', request.model, now), null);
  assert.equal(transcriptTtl(row(0, 10, { isSidechain: true }), 'session', request.model, now), null);
  assert.equal(transcriptTtl(row(0, 10), 'session', 'other-model', now), null);
  assert.equal(transcriptTtl(row(0, 10, { timestamp: new Date(now - 3_600_001).toISOString() }), 'session', request.model, now), null);
  assert.equal(transcriptTtl(row(0, 10) + '{"type":"system","subtype":"compact_boundary"}\n', 'session', request.model, now), null);
  assert.equal(transcriptTtl('partial row\n' + row(0, 10) + '{incomplete', 'session', request.model, now)?.ttlMinutes, 60);
});

test('missing TTL uses a disclosed one-hour default; settings and actual transcript override it without blocking 50/55m', async (t) => {
  const dir = await cleanupScope(t).folder('compact-ttl-');
  const path = join(dir, 'session.jsonl'), read = createCacheReader(systemFiles);
  const fallback = await read(request, path, 'session', now, now);
  assert.equal(fallback?.source, 'default'); assert.equal(fallback?.ttlMinutes, 60);
  for (const delay of [50, 55]) assert(fallback.deadline > now + delay * 60_000 + 30_000);
  await writeFile(path, row(0, 10));
  const observed = await read(request, path, 'session', now, now);
  assert.equal(observed?.source, 'transcript'); assert.equal(observed?.ttlMinutes, 60);
  // Re-read changed metadata even after a previous one-hour observation.
  // Same-size rewrites can share an mtime tick on Windows.
  await writeFile(path, row(12, 0));
  await utimes(path, new Date(now + 1_000), new Date(now + 1_000));
  assert.equal((await read(request, path, 'session', now, now))?.ttlMinutes, 5);
  assert.equal((await read({ ...request, policy: { ttl: '5m', source: 'settings' } }, null, 'session', now, now))?.source, 'settings');
});

test('a transcript whose newest write is mixed gives the cache window its five-minute TTL from the transcript', async (t) => {
  const dir = await cleanupScope(t).folder('compact-ttl-mixed-');
  const path = join(dir, 'session.jsonl');
  await writeFile(path, row(1, 10));
  for (const policy of [{ ttl: null, source: 'default' }, { ttl: '1h', source: 'settings' }] as const)
    assert.deepEqual(await createCacheReader(systemFiles)({ ...request, policy }, path, 'session', now, now),
      { ttlMinutes: 5, observedAt: now, mixed: true, source: 'transcript', deadline: request.startedAt + 5 * 60_000 },
      `stated policy ${policy.ttl}`);
});

test('read-only replies refresh a recent same-model observation; explicit changed policy overrides an old write', async (t) => {
  const dir = await cleanupScope(t).folder('compact-ttl-read-');
  const path = join(dir, 'session.jsonl'), read = createCacheReader(systemFiles);
  await writeFile(path, row(0, 10) + row(0, 0, { timestamp: new Date(now + 60_000).toISOString() }));
  const later = { ...request, startedAt: now + 59_000 };
  const inherited = await read(later, path, 'session', now + 60_000, now + 60_000);
  assert.equal(inherited?.source, 'transcript');
  assert.equal(inherited?.deadline, later.startedAt + 3_600_000);
  const changed = await read({ ...later, policy: { ttl: '5m', source: 'environment' } }, path, 'session', now + 60_000, now + 60_000);
  assert.equal(changed?.source, 'environment'); assert.equal(changed?.ttlMinutes, 5);
});

// Each case below is the newest line of a transcript whose older line is a
// one-hour write. A row the scan skips leaves that write (60); a row it took
// would give its own five-minute write (5); a scan that stopped gives null.
const older = row(0, 10, { timestamp: new Date(now - 1_000).toISOString() });
const newest = (change: Record<string, unknown>) => row(10, 0, change);
const usage = (cacheCreation: unknown) => ({ message: { model: 'claude-sonnet-4-6', usage: { cache_creation: cacheCreation } } });

test('a transcript line with a malformed field is skipped, and the scan goes on to older lines', () => {
  for (const [why, line] of [
    ['not a record', 'null\n'], ['a number', '42\n'], ['a string', '"assistant"\n'], ['a list', '[1]\n'],
    ['a sidechain', newest({ isSidechain: 1 })],
    ['another session', newest({ sessionId: 'other' })],
    ['not an assistant row', newest({ type: 'user' })],
    ['a number for a timestamp', newest({ timestamp: now })],
    ['a timestamp inside a list', newest({ timestamp: [new Date(now).toISOString()] })],
    ['an unreadable timestamp', newest({ timestamp: 'yesterday' })],
    ['no timestamp', newest({ timestamp: undefined })],
    ['a timestamp past the clock tolerance', newest({ timestamp: new Date(now + 1_001).toISOString() })],
    ['a message that is not a record', newest({ message: 'claude-sonnet-4-6' })],
    ['a negative token count', newest(usage({ ephemeral_5m_input_tokens: -1 }))],
    ['a negative token count beside a positive one', newest(usage({ ephemeral_5m_input_tokens: 10, ephemeral_1h_input_tokens: -1 }))],
    ['a fraction of a token', newest(usage({ ephemeral_5m_input_tokens: 1.5 }))],
    ['a token count written as text', newest(usage({ ephemeral_5m_input_tokens: '10' }))],
    ['an unsafe token count', newest(usage({ ephemeral_5m_input_tokens: 10, ephemeral_1h_input_tokens: 2 ** 53 }))],
  ] as const) assert.equal(transcriptTtl(older + line, 'session', request.model, now)?.ttlMinutes, 60, why);
});

test('a container that is not a record reads as one with no fields', () => {
  for (const [why, change] of [
    ['usage', { message: { model: 'claude-sonnet-4-6', usage: 'none' } }],
    ['cache creation', usage(5)],
    ['no usage', { message: { model: 'claude-sonnet-4-6' } }],
  ] as const) assert.equal(transcriptTtl(older + newest(change), 'session', request.model, now)?.ttlMinutes, 60, why);
});

test('a compact marker stops the scan whatever its other fields hold', () => {
  const readOnly = row(0, 0);
  for (const [why, marker] of [
    ['a summary without a timestamp', { isCompactSummary: true }],
    ['metadata with an unreadable timestamp', { compactMetadata: {}, timestamp: 'yesterday' }],
    ['a boundary of another type', { type: 'assistant', subtype: 'compact_boundary', timestamp: 5 }],
  ] as const) assert.equal(transcriptTtl(older + JSON.stringify(marker) + '\n' + readOnly, 'session', request.model, now), null, why);
});

test('a row with no session, an absent token count or no requested model is read as it is', () => {
  for (const sessionId of ['', null, undefined])
    assert.equal(transcriptTtl(row(0, 10, { sessionId }), 'session', request.model, now)?.ttlMinutes, 60, `session ${sessionId}`);
  assert.equal(transcriptTtl(newest(usage({ ephemeral_1h_input_tokens: 10 })), 'session', request.model, now)?.ttlMinutes, 60,
    'an absent five-minute count');
  const unnamed = newest({ message: { usage: { cache_creation: { ephemeral_5m_input_tokens: 10 } } } });
  assert.equal(transcriptTtl(unnamed, 'session', null, now)?.ttlMinutes, 5, 'no model requested: any model is read');
  assert.equal(transcriptTtl(unnamed, 'session', request.model, now), null, 'a requested model needs that model');
});
