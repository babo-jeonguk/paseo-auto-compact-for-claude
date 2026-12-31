import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chmod, mkdir, readFile, readdir, rename, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { basename, join, delimiter, dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createObserver } from './observer';
import { ObserverStarting } from './native-requests';
import { CACHE_DEADLINE_MARGIN_MS, CLOCK_STEP_TOLERANCE_MS, InvalidObserverRequest, parseObserverRequest,
  OBSERVER_FILE_MAX_BYTES, QUERY_RESTARTED_REFUSAL, type ModFault } from '../../shared/observer';
import { MINUTE_MS } from '../../shared/units';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { observerAsset } from './observer-assets.generated';
import type { PluginSessionOpenRequest } from '@getpaseo/plugin/server';
import type { Observation } from '../state/model';
import { cleanupScope, type CleanupScope } from '../../tests/support/scope';
import { createDurableWrites } from '../runtime/durable';
import { systemFiles, type Files } from '../runtime/files';
import { diskOf } from '../../tests/support/recorded-files';
import { createGateway } from '../paseo/gateway';
import { waitAll } from '../runtime/group';
import { ObserverFileFault, Refusal } from '../state/model';
import { ObserverFaultRecordInvalid, ObserverModFault, ObserverModFaultsDropped } from './mod-faults';
import { Stopped } from '../runtime/deadline';
import { heldFiles } from '../../tests/support/files';
import { gate } from '../../tests/support/gate';
import { fakeTimers } from '../../tests/support/timers';
import { modRuntime } from '../../tests/support/mod';
import { testReporter } from '../../tests/support/report';
import { executionOf } from '../../tests/support/requests';
import { createModFaultIntake } from './mod-faults';
import { testClock } from '../../tests/support/test-clock';
import { drainer } from '../../tests/support/drained';
import { failuresOf } from '../../tests/support/failures';
import { changes } from '../../tests/support/changes';
import { present } from '../../tests/support/present';
import { claudeOpenRequest } from '../../tests/support/open-request';
import { anInstanceOf, assertSame, sameAs } from '../../tests/support/same';
import type { GatewayAgent } from '../paseo/host';
import { emptyQueue, paseoHost } from '../../tests/support/plugin-host';
import { storedOperation } from '../../tests/support/builders';
import { manifestFile, parseLedger, parseRequest, readManifest, readRequest, requestFile } from '../../tests/support/stored-files';

// Orders delivered failures by the file each concerns, for checks whose folders
// the file system lists in no fixed order. Where a file system error and the
// fault for the same file are both delivered, the file system error comes first.
const pathConcerned = (failure: unknown) =>
  failure instanceof Error && 'path' in failure && typeof failure.path === 'string' ? failure.path : '';
const byPath = ([, left]: readonly [unknown, unknown], [, right]: readonly [unknown, unknown]) =>
  pathConcerned(left).localeCompare(pathConcerned(right)) ||
  Number(left instanceof ObserverFileFault) - Number(right instanceof ObserverFileFault);
// Expected entries in the same order, each listed beside the path it concerns.
const inPathOrder = <T>(entries: [string, T][]) =>
  entries.sort(([left], [right]) => left.localeCompare(right)).map(([, entry]) => entry);

// What a status read sees: the observation carries what reading the observer
// found, a fault included, as the gateway hands it over.
const ready = async (observer: ReturnType<typeof createObserver>, agent: Observation, dueAt?: number) =>
  observer.readiness({ ...agent, observer: await observer.read(agent.agentId)
    .catch((error: unknown) => ({ kind: 'fault' as const, error })) }, dueAt);
const kindOf = async (observer: ReturnType<typeof createObserver>, agentId = 'a') => (await observer.read(agentId)).kind;
// What a read says of the running observer, which the test requires.
async function factsOf(observer: ReturnType<typeof createObserver>, agentId = 'a') {
  const current = await observer.read(agentId);
  assert.ok(current.kind === 'live', `a running observer is read, not ${current.kind}`);
  return current.facts;
}

// A path the test makes unreadable for this process. POSIX permissions alone
// do that, so the case runs where they exist and the process is not root.
const unreadable = process.platform === 'win32' || process.getuid?.() === 0
  ? 'no permission bit chmod can clear here' : false;

async function fixture(scope: CleanupScope, files: Files = systemFiles) {
  const home = await scope.folder('compact-observer-');
  let time = 1_000_000;
  const writes = createDurableWrites(files);
  // One intake for the process: every instance a test makes shares it, as
  // each reports to this test's reporter.
  const reporter = testReporter(scope);
  const intake = createModFaultIntake({ reporter });
  const observer = createObserver({ home, now: () => time, files, writes, intake });
  // A complete session-open request, which the observer must preserve.
  const request = claudeOpenRequest(home, { labels: { retained: 'yes' },
    env: { CLAUDE_CODE_PLUGIN_DIRS: '/existing', OTHER: 'preserved' } });
  const { request: prepared } = await setUp(observer, request);
  const parent = join(home, 'plugin-data/auto-compact-for-claude/observers',
    (await readdir(join(home, 'plugin-data/auto-compact-for-claude/observers')))[0]);
  const manifest = await readManifest(parent);
  const directory = join(parent, manifest.launchId);
  const ledger = { version: 1, launchId: manifest.launchId, generation: 'generation-1', sessionId: 'native-a',
    updatedAt: time, revision: 1, activeTurns: [] as string[], pendingInputs: 0,
    ordinaryEndedAt: time as number | null, ordinaryRevision: 1, clockEpoch: 0, transcriptPath: join(home, 'native-a.jsonl'),
    cacheRequest: { startedAt: time, model: 'claude-sonnet-4-6', policy: { ttl: null, source: 'default' } } as object | null,
    compact: null as null | { id: string; revision: number; status: string }, closed: false,
    // Every observer build since the per-preparation check writes its checked state.
    checkedPreparation: null as string | null };
  const save = () => writeFile(join(directory, 'ledger.json'), JSON.stringify(ledger));
  await writeFile(ledger.transcriptPath, JSON.stringify({ type: 'assistant', sessionId: 'native-a',
    timestamp: new Date(time).toISOString(), message: { model: 'claude-sonnet-4-6', usage: {
      cache_read_input_tokens: 100, cache_creation: { ephemeral_1h_input_tokens: 10, ephemeral_5m_input_tokens: 0 } } } }) + '\n');
  await save();
  const agent: Observation = { agentId: 'a', title: null, workspace: home, provider: 'claude',
    revision: new Date(time).toISOString(), tokens: 210_000, eligible: true, idle: true, sessionId: 'native-a' };
  // Failures the writes hand over once closed, as the plugin's teardown would get them.
  const torndown: unknown[] = [];
  return { home, request, prepared, observer, agent, ledger, save, directory, parent, manifest, writes, torndown,
    reporter, intake,
    close: () => writes.close(error => { torndown.push(error); }),
    now: () => time, advance(ms: number) { time += ms; } };
}

// The worker's admission of the dispatch marker, for an attempt whose test does
// not look at it: admitted at once.
const admitted = async () => Infinity;

type Observer = ReturnType<typeof createObserver>;
// An interactive open as the plugin entry makes it: the open begins, then its
// session is prepared (design 2.4, table S).
const openSession = (observer: Observer, request: PluginSessionOpenRequest, eligible = true) =>
  observer.beginInteractiveOpen(request).prepare(eligible);
// The same open, which the test requires to set the observer up.
async function setUp(observer: Observer, request: PluginSessionOpenRequest) {
  const outcome = await openSession(observer, request);
  assert.ok(outcome.kind === 'opened', `the open set the observer up, not ${outcome.kind}`);
  return outcome;
}

test('observer session preparation preserves provider environment and ignores history/non-Claude sessions', async (t) => {
  const f = await fixture(cleanupScope(t));
  assert.equal(f.prepared.env.OTHER, 'preserved');
  assert.equal(f.prepared.title, 'Conversation');
  assert.deepEqual(f.prepared.labels, { retained: 'yes' });
  const launch = (await factsOf(f.observer)).launch;
  assert.equal(f.observer.startedHere('a', launch), true);
  assert.equal(createObserver({ intake: f.intake, home: f.home, now: () => 1_000_000, ...diskOf(systemFiles) }).startedHere('a', launch), false,
    'a later plugin instance did not start this launch');
  assert.equal(f.observer.startedHere('missing', launch), false);
  assert(f.prepared.env.CLAUDE_CODE_PLUGIN_DIRS.startsWith('/existing' + delimiter));
  assert.deepEqual(await openSession(f.observer, f.request, false), { kind: 'opened', request: f.request, reuseFaults: [] });
  assert.equal(await ready(f.observer, f.agent, 1_060_000), null);
  assert.equal((await ready(f.observer, f.agent, 4_600_000))?.reason, 'idle_delay_exceeds_cache');
  f.advance(61_000);
  assert.equal((await ready(f.observer, f.agent))?.reason, 'observer_missing');
});

// Observer builds that open sessions may still run: releases, and main for
// direct GitHub installs. Listing the current build here makes a change to the
// observer source fail the test below until its new build is added, and the
// build it replaces then stays checked as readable.
const READABLE_BUILDS = ['f8a02403e4f6c17e010ddda4d0385109fe8c480dfc379c9bb91d309671f87c7a',
  // v1.0.1
  '0b5ac1264243363bd6dddf6b942b2a166f952c69f2a7dd307e31d997b010bef2',
  '61a0e12639e417cd28f7a651c789c00e10606bf994d960276f1916914eb3e6d4',
  'af6c6639f8c3058a73d5e982e308b69f5572fc6439a0c8fea61c1ca629ef4239',
  '8a6c0217779bc4f83c7029c8170c35da8d2ed8028622019f4a09808491dff90f',
  '7d9c570c36bcad4db9ef816c0b704c5b0d01d12c7522b215cdfbbfc160c86648',
  '9fa0456c8d59db1297e540db98993d8d23e34dbfb4a487843334926447ece70b',
  'ece7bf8ce5445aedb974f30472983b78c7358b8feea99d15c1ef2369d88a26e4',
  // v1.2.1
  '134e83d3751cca2f86c2ccda713162c7e739827df129e2020ab88a039c564e63',
  // main after #23 (query-restart refusal), installed by direct GitHub updates
  '35dc721b4f7cd02d1618f04fb9b9f856513ba21d07dc6abcac291911d94e8509',
  // v1.2.2
  '61b60834478e92325dc73fdb2b9235805997f990fe5ab8664bfef7ccc8f06d61',
  // main after the lint cleanup: why-comments and a named heartbeat only
  '4ab2a02a0d279eb0db390fa1462b83db78aa1dea74c8e12af7f07174eb7789b5',
  // main after per-preparation /compact checks (#35)
  '5a63cf937b60c41787f011a1384a22e8cabb02a67249d86b17f22fa6c1f2afe6',
  // built from shared code (#78)
  '8133edd13facc417b236ef1a9b23fdd7189fdfc84e4180ac4edb5f09e4b4e628',
  // one module accounts for ordinary turns
  'da746dc46eb9932600c84b5bc80cfaf7cbcbc7a92576cbf5d4eeb7824b50b521'];

test('the current observer build is listed, so the build it replaces stays checked', () => {
  assert(READABLE_BUILDS.includes(observerAsset.version),
    `The observer source changed. Add its build ${observerAsset.version} to READABLE_BUILDS, and keep ` +
    'the build it replaces in compatibleBuilds in server/observer/observer-ledger.ts unless the ledger contract changed.');
});

test('the compatible pre-fix observer stays readable during rollout; unknown builds stay rejected', async (t) => {
  const f = await fixture(cleanupScope(t));
  const manifestPath = join(f.parent, 'current.json');
  for (const build of READABLE_BUILDS) {
    await writeFile(manifestPath, JSON.stringify({ ...f.manifest, build }));
    assert.equal(await kindOf(f.observer), 'live');
    f.ledger.pendingInputs = 1; await f.save();
    await assert.rejects(f.observer.prepare(f.agent, false, 1_030_000).ready, sameAs(anInstanceOf(Refusal, { code: 'claude_working' })));
  }
  await writeFile(manifestPath, JSON.stringify({ ...f.manifest, build: 'unknown-build' }));
  assert.equal(await kindOf(f.observer), 'none');
  // With no earlier launch to defer to, its ledger is not read at all.
  await rm(join(f.directory, 'ledger.json'));
  await mkdir(join(f.directory, 'ledger.json'));
  assert.equal(await kindOf(f.observer), 'none', 'a ledger that is not a file is never looked at');
});

test('observer rejects mismatched sessions, busy native work, default TTL fallback and changed generations', async (t) => {
  const f = await fixture(cleanupScope(t));
  assert.equal((await ready(f.observer, { ...f.agent, sessionId: 'other' }))?.reason, 'observer_missing');
  f.ledger.activeTurns = ['background']; await f.save();
  await assert.rejects(f.observer.prepare(f.agent, true, 1_030_000).ready, sameAs(anInstanceOf(Refusal, { code: 'claude_working' })));
  f.ledger.activeTurns = []; f.ledger.transcriptPath = '/missing-transcript'; await f.save();
  assert.equal(await ready(f.observer, f.agent, 1_000_000 + 55 * 60_000), null);
  assert.equal((await factsOf(f.observer)).cache?.source, 'default');
  const manual = await f.observer.prepare(f.agent, false, 1_030_000).ready;
  f.ledger.generation = 'reloaded'; await f.save();
  assert.equal(await f.observer.result('a', manual), null,
    'a generation change alone waits for a matching refusal or the observation deadline');
  const newer = await openAfterUpdate(f);
  await writeFile(join(newer, 'ledger.json'), JSON.stringify({ ...f.ledger, launchId: basename(newer), updatedAt: f.now() }));
  assert.equal((await f.observer.result('a', manual))?.status, 'unknown',
    'a different launch cannot read the old request file');
});

test('a ledger written just before a WSL clock step back stays readable; a far-future ledger does not', async (t) => {
  const f = await fixture(cleanupScope(t));
  // A heartbeat saved at 1_001_800, then the system clock stepped back 1.8 s.
  f.ledger.updatedAt = 1_001_800; await f.save();
  assert.equal(await kindOf(f.observer), 'live');
  assert.equal(await ready(f.observer, f.agent, 1_060_000), null);
  const manual = await f.observer.prepare(f.agent, false, 1_030_000).ready;
  assert.equal(manual.preparedAt, 1_000_000);
  f.ledger.updatedAt = 1_010_000; await f.save();
  assert.equal(await kindOf(f.observer), 'live', 'the tolerance is inclusive');
  f.ledger.updatedAt = 1_010_001; await f.save();
  assert.equal(await kindOf(f.observer), 'none');
});

// The Mod a session open installed, loaded from the launch folder's own
// register.mjs as Claude loads it, on the fake Mod runtime (tests/support/mod.ts)
// over copies of the launch's files. Its clock starts at the fixture's time.
async function installedObserver(f: Awaited<ReturnType<typeof fixture>>, scope: CleanupScope) {
  const module: unknown = await import(pathToFileURL(join(f.directory, 'mod', 'hooks', 'register.mjs')).href);
  const clock = testClock(f.now());
  const runtime = modRuntime(clock, scope);
  const ledgerPath = join(f.directory, 'ledger.json'), requestPath = join(f.directory, 'request.json');
  for (const path of [ledgerPath, requestPath]) runtime.files.set(path, await readFile(path, 'utf8'));
  // The launch's register.mjs exports register, which Claude calls with its runtime.
  const ModModule = z.object({ register: z.custom<(on: typeof runtime.on) => void>(value => typeof value === 'function') });
  ModModule.parse(module).register(runtime.on);
  await runtime.run('session.start', {}).answer;
  const ledger = () => parseLedger(present(runtime.files.get(ledgerPath), 'the ledger'));
  // Runs /compact against a request prepared on the Mod's current ledger with
  // `overrides`, and tells whether Claude's command ran.
  let preparations = 0;
  const compact = async (overrides: object) => {
    const state = ledger();
    runtime.files.set(requestPath, JSON.stringify({ id: 'operation',
      preparation: `preparation-${++preparations}`, launchId: state.launchId, generation: state.generation,
      sessionId: state.sessionId, revision: state.revision, preparedAt: clock.now(), expiresAt: clock.now() + 30_000,
      requireCache: false, cacheDeadline: null, clockEpoch: state.clockEpoch, status: 'prepared', ...overrides }));
    let ran = false;
    await runtime.run('command.run', { command: 'compact', args: '' }, async () => { ran = true; return {}; }).answer;
    await clock.drained();
    return ran;
  };
  return { wall: clock.now(), ledger, compact };
}

test('the installed observer applies the agreed clock-step tolerance, cache margin and query-restart refusal', async (t) => {
  // The agreed values, written out so a change to a shared value fails here.
  assert.equal(CLOCK_STEP_TOLERANCE_MS, 10_000);
  assert.equal(CACHE_DEADLINE_MARGIN_MS, 30_000);
  assert.equal(QUERY_RESTARTED_REFUSAL, 'query_restarted');
  const scope = cleanupScope(t);
  const mod = await installedObserver(await fixture(scope), scope);
  const wall = mod.wall;
  assert.equal(await mod.compact({ preparedAt: wall + 10_000 }), true,
    'a preparation stamped up to ten seconds ahead of the observer\'s clock is admitted');
  assert.equal(await mod.compact({ preparedAt: wall + 10_001 }), false, 'one stamped further ahead is refused');
  assert.equal(await mod.compact({ requireCache: true, cacheDeadline: wall + 30_001 }), true,
    'a cache deadline more than thirty seconds away admits the command');
  assert.equal(await mod.compact({ requireCache: true, cacheDeadline: wall + 30_000 }), false,
    'one thirty seconds away refuses it');
  assert.equal(await mod.compact({ generation: 'an earlier generation' }), false);
  assert.equal(present(mod.ledger().compact, 'the ledger compact').refusal, 'query_restarted',
    'a request prepared on an earlier generation of the launch is refused with the agreed code');
});

test('a request the server publishes or retires reads through the parser the observer uses', async (t) => {
  const f = await fixture(cleanupScope(t));
  const read = async () => parseObserverRequest(await readFile(join(f.directory, 'request.json'), 'utf8'));
  for (const requireCache of [true, false]) {
    const operation = await f.observer.prepare(f.agent, requireCache, 1_030_000, `operation-${requireCache}`).ready;
    assertSame(await read(), { kind: 'prepared', request: { id: operation.id, preparation: operation.preparation,
      launchId: operation.launchId, generation: operation.generation, sessionId: operation.sessionId,
      revision: operation.revision, preparedAt: operation.preparedAt, expiresAt: operation.expiresAt,
      clockEpoch: operation.clockEpoch, requireCache, cacheDeadline: operation.cacheDeadline } }, `requireCache ${requireCache}`);
    await f.observer.release('a', operation, requireCache);
    assertSame(await read(), { kind: requireCache ? 'cancelled' : 'settled', id: operation.id, preparation: operation.preparation },
      'a retirement leaves the identity it retired');
  }
});

test('a preparation takes the deadline the transcript gave when its launch was read, and holds it to the time it is made', async (t) => {
  const scope = cleanupScope(t);
  const cutoff = 5 * MINUTE_MS - CACHE_DEADLINE_MARGIN_MS;
  for (const [requireCache, elapsed] of [[true, cutoff - 1], [true, cutoff], [false, cutoff]] as const) {
    let ledgerRead = () => {};
    const files: Files = { ...systemFiles, lstat: new Proxy(systemFiles.lstat, {
      apply(lstat, _self, args: Parameters<Files['lstat']>) {
        if (String(args[0]).endsWith('ledger.json')) ledgerRead();
        return Reflect.apply(lstat, systemFiles, args);
      } }) };
    const f = await fixture(scope, files);
    const read = f.now(), later = read + elapsed;
    // The one-hour write is still to come when the launch is read.
    const wrote = (at: number, creation: object) => JSON.stringify({ type: 'assistant', sessionId: 'native-a',
      timestamp: new Date(at).toISOString(), message: { model: 'claude-sonnet-4-6', usage: { cache_creation: creation } } });
    await writeFile(f.ledger.transcriptPath,
      `${wrote(read, { ephemeral_5m_input_tokens: 10 })}\n${wrote(later, { ephemeral_1h_input_tokens: 10 })}\n`);
    ledgerRead = () => f.advance(later - f.now());
    const { ready } = f.observer.prepare(f.agent, requireCache, later + 30_000);
    if (requireCache && elapsed === cutoff) {
      await assert.rejects(ready, sameAs(anInstanceOf(Refusal, { code: 'cache_window_passed' })));
      continue;
    }
    const { cacheDeadline, preparedAt } = await ready;
    assert.deepEqual({ cacheDeadline, preparedAt }, { cacheDeadline: read + 5 * MINUTE_MS, preparedAt: later },
      `requireCache ${requireCache}, ${elapsed} ms later`);
  }
});

test('a transcript that fails to close is a fault of the state and of a preparation, and a native result never opens it', async (t) => {
  const failure = Object.assign(new Error('close EIO'), { code: 'EIO' });
  let transcript = '', opened = 0, broken = false;
  const files: Files = { ...systemFiles, async open(path, flags) {
    const file = await systemFiles.open(path, flags);
    if (path !== transcript) return file;
    opened++;
    return { stat: () => file.stat(), read: (...args) => file.read(...args),
      async close() { await file.close(); if (broken) throw failure; } };
  } };
  const f = await fixture(cleanupScope(t), files);
  transcript = f.ledger.transcriptPath;
  const operation = await f.observer.prepare(f.agent, false, 1_030_000).ready;
  broken = true;
  await assert.rejects(f.observer.read('a'), sameAs(failure));
  // The fault comes before any refusal: another session's, or a working Claude's.
  for (const pendingInputs of [0, 1]) {
    f.ledger.pendingInputs = pendingInputs; await f.save();
    for (const requireCache of [true, false]) for (const agent of [f.agent, { ...f.agent, sessionId: 'other' }])
      await assert.rejects(f.observer.prepare(agent, requireCache, 1_030_000).ready, sameAs(failure));
  }
  f.ledger.pendingInputs = 0;
  f.ledger.compact = { id: operation.id, revision: 1, status: 'completed' }; await f.save();
  opened = 0;
  assert.equal((await f.observer.result('a', operation))?.status, 'completed');
  assert.equal(opened, 0);
});

test('native receipt must match operation and revision; settling preserves subsequent manual compact', async (t) => {
  const f = await fixture(cleanupScope(t));
  const operation = await f.observer.prepare(f.agent, true, 1_030_000).ready;
  f.ledger.compact = { id: 'foreign', revision: 1, status: 'completed' }; await f.save();
  assert.equal(await f.observer.result('a', operation), null);
  f.ledger.compact = { id: operation.id, revision: 1, status: 'completed' }; await f.save();
  assert.equal((await f.observer.result('a', operation))?.status, 'completed');
  await f.observer.release('a', operation, true);
  assert.equal((await readRequest(f.directory)).kind, 'settled');
  // Input after the command advances the ledger; the operation's own record still decides.
  f.ledger.revision++; await f.save();
  assert.equal((await f.observer.result('a', operation))?.status, 'completed');
  f.ledger.compact = { id: operation.id, revision: 1, status: 'running' }; await f.save();
  assert.equal(await f.observer.result('a', operation), null, 'still running is no answer yet');
  f.ledger.compact = { id: operation.id, revision: 1, status: 'completed' }; f.ledger.revision--; await f.save();
  const next = await f.observer.prepare(f.agent, true, 1_030_000).ready;
  await f.observer.release('a', operation, true);
  assert.equal((await readRequest(f.directory, 'prepared')).request.id, next.id);
  // Once a durable receipt exists, release settles request.json even if later
  // activity replaced ledger.compact.
  await writeFile(join(f.parent, 'receipts', `${encodeURIComponent(next.id)}.json`), JSON.stringify({
    id: next.id, launchId: next.launchId, generation: 'generation-2', sessionId: next.sessionId,
    revision: 0, status: 'failed', reason: 'Claude query restarted before compaction ran',
    observedAt: 1_000_050, refusal: QUERY_RESTARTED_REFUSAL,
    prepared: { launchId: next.launchId, generation: next.generation, sessionId: next.sessionId, revision: next.revision },
  }));
  f.ledger.compact = null; await f.save();
  await f.observer.release('a', next, true);
  assert.equal((await readRequest(f.directory)).kind, 'settled');
});

test('release caught in the middle of a ledger write still retires the request', async (t) => {
  const f = await fixture(cleanupScope(t));
  const ledgerPath = join(f.directory, 'ledger.json');
  const status = async () => (await readRequest(f.directory)).kind;
  // Without a receipt, a sent request whose ledger cannot be read is cancelled,
  // as an unobserved send is.
  const unrecorded = await f.observer.prepare(f.agent, true, 1_030_000).ready;
  await writeFile(ledgerPath, '');
  await f.observer.release('a', unrecorded, true);
  assert.equal(await status(), 'cancelled');
  // A durable receipt alone proves Claude consumed the request.
  await f.save();
  const recorded = await f.observer.prepare(f.agent, true, 1_030_000).ready;
  await writeFile(join(f.parent, 'receipts', `${encodeURIComponent(recorded.id)}.json`), JSON.stringify({
    id: recorded.id, launchId: recorded.launchId, generation: recorded.generation, sessionId: recorded.sessionId,
    revision: recorded.revision, status: 'completed', reason: null, observedAt: 1_000_050,
  }));
  await writeFile(ledgerPath, '{"version":1,"launch');
  await f.observer.release('a', recorded, true);
  assert.equal(await status(), 'settled');
});

test('cleanup removes closed or long-idle launches, judges an unreadable one by its age, and keeps each active one', async (t) => {
  const f = await fixture(cleanupScope(t));
  const day = 24 * 60 * 60_000;
  // File times before 1970 are not applied on Windows; use a present-day time.
  const present = Date.UTC(2026, 0, 1);
  f.advance(present);
  const ago = (ms: number) => new Date(1_000_000 + present - ms);
  const launch = async (id: string, ledger: object | string, ageMs: number) => {
    const directory = join(f.parent, id);
    await mkdir(join(directory, 'mod'), { recursive: true });
    await writeFile(join(directory, 'ledger.json'), typeof ledger === 'string' ? ledger : JSON.stringify(ledger));
    await utimes(join(directory, 'ledger.json'), ago(ageMs), ago(ageMs));
  };
  await launch('closed', { ...f.ledger, closed: true }, 0);
  await launch('idle', { ...f.ledger }, day + 1);
  await launch('never-started', {}, day + 1);
  await launch('recent', { ...f.ledger }, day - 60_000);
  await launch('unreadable-old', 'null', day + 1);
  await launch('unreadable-recent', 'null', day - 60_000);
  await mkdir(join(f.parent, 'preparing'));
  await mkdir(join(f.parent, 'abandoned'));
  await utimes(join(f.parent, 'abandoned'), ago(day + 1), ago(day + 1));
  const { request: other } = await setUp(f.observer, { ...f.request, agentId: 'b' });
  await setUp(f.observer, f.request);
  assert.equal((await readManifest(f.parent)).launchId, f.manifest.launchId, 'the open kept the running launch');
  const everything = (await readdir(f.parent)).filter(name => name !== 'current.json').sort();
  assert(everything.includes('closed') && everything.includes('idle'), 'opening a session prunes nothing');
  const failure = await f.observer.pruneLaunches().then(() => null, (error: unknown) => error);
  const folder = `observer folder ${basename(f.parent)}`;
  const notALedger = (id: string) => anInstanceOf(ObserverFileFault,
    { path: join(f.parent, id, 'ledger.json'), cause: anInstanceOf(z.ZodError) });
  assertSame(failuresOf(failure).sort(byPath), [[folder, notALedger('unreadable-old')], [folder, notALedger('unreadable-recent')]],
    'each ledger that could not be read still reaches the cleanup\'s owner');
  const remaining = (await readdir(f.parent)).filter(name => name !== 'current.json').sort();
  assert.deepEqual(remaining, [f.manifest.launchId, 'preparing', 'receipts', 'recent', 'unreadable-recent'].sort(),
    'the active launch is kept; an old launch is pruned by its age even when its ledger cannot be read');
  assert(other.env.CLAUDE_CODE_PLUGIN_DIRS.includes('observers'));
  assert.equal((await readdir(join(f.home, 'plugin-data/auto-compact-for-claude/observers'))).length, 2);
});

test('a conversation whose active launch cannot be read is left alone, and its fault is delivered', async (t) => {
  const f = await fixture(cleanupScope(t));
  f.ledger.closed = true; await f.save();
  await setUp(f.observer, f.request);
  await writeFile(join(f.parent, 'current.json'), '{"launchId":');
  const failure = await f.observer.pruneLaunches().then(() => null, (error: unknown) => error);
  assertSame(failuresOf(failure), [[`observer folder ${basename(f.parent)}`, anInstanceOf(ObserverFileFault,
    { path: join(f.parent, 'current.json'), cause: anInstanceOf(SyntaxError) })]],
  'the fault comes back under its conversation\'s folder');
  assert((await readdir(f.parent)).includes(f.manifest.launchId), 'not knowing the active launch, nothing is removed');
});

test('a launch still being opened is never pruned, even once it reads as closed', async (t) => {
  const scope = cleanupScope(t);
  const { files, holdRename } = heldFiles(scope);
  const f = await fixture(cleanupScope(t), files);
  // After an update, so the open prepares a new launch.
  await writeFile(join(f.parent, 'current.json'), JSON.stringify({ ...f.manifest, build: OLDER_BUILD }));
  const held = holdRename(join(f.parent, 'current.json'));
  const opening = setUp(f.observer, f.request);
  await held.reached;
  // The publication's temp file sits beside `current.json` while its rename is held.
  const fresh = (await readdir(f.parent))
    .find(name => ![f.manifest.launchId, 'receipts'].includes(name) && !name.startsWith('current.json'));
  assert.ok(fresh, 'the new launch folder exists before its publication lands');
  await writeFile(join(f.parent, fresh, 'ledger.json'), JSON.stringify({ ...f.ledger, launchId: fresh, closed: true }));
  await f.observer.pruneLaunches();
  assert((await readdir(f.parent)).includes(fresh), 'the launch being published is kept');
  held.release();
  await opening;
});

test('launch folders that cannot be removed are delivered once pruning has gone on with the rest', { skip: unreadable }, async (t) => {
  const f = await fixture(cleanupScope(t));
  // An ended launch in a's folder, beside its newest one.
  const ended = join(f.parent, 'ended');
  await mkdir(ended);
  await writeFile(join(ended, 'ledger.json'), JSON.stringify({ ...f.ledger, launchId: 'ended', closed: true }));
  await setUp(f.observer, { ...f.request, agentId: 'b' });
  // b's folder can no longer have entries removed.
  const bParent = (await readdir(join(f.home, 'plugin-data/auto-compact-for-claude/observers')))
    .map(name => join(f.home, 'plugin-data/auto-compact-for-claude/observers', name)).find(path => path !== f.parent);
  assert.ok(bParent);
  const bLaunch = (await readManifest(bParent)).launchId;
  const stale = join(bParent, 'stale');
  await mkdir(stale);
  await writeFile(join(stale, 'ledger.json'), JSON.stringify({ ...f.ledger, launchId: 'stale', closed: true }));
  await chmod(bParent, 0o500);
  cleanupScope(t).defer(() => chmod(bParent, 0o700));
  const failure = await f.observer.pruneLaunches().then(() => null, (error: unknown) => error);
  assertSame(failuresOf(failure), [[`observer folder ${basename(bParent)}`,
    anInstanceOf(Error, { code: 'EACCES', syscall: 'rmdir', path: stale })]],
  'the removal failure comes back under b\'s folder, as the file system gave it');
  assert(!(await readdir(f.parent)).includes('ended'), 'a\'s closed launch was still removed');
  assert((await readdir(bParent)).includes(bLaunch));
});

test('a launch whose activity file and its file time cannot be read is judged by its folder\'s age, and the read fault is delivered', { skip: unreadable }, async (t) => {
  const scope = cleanupScope(t);
  const f = await fixture(scope);
  const day = 24 * 60 * 60_000;
  // File times before 1970 are not applied on Windows; use a fixed present-day clock.
  const present = Date.UTC(2026, 0, 1);
  f.advance(present);
  await setUp(f.observer, f.request);
  const sealed = async (id: string, ageMs: number) => {
    const directory = join(f.parent, id);
    await mkdir(directory);
    await writeFile(join(directory, 'ledger.json'), JSON.stringify({ ...f.ledger, launchId: id }));
    const at = new Date(present - ageMs);
    await utimes(directory, at, at);
    // Readable as a folder, but nothing inside it can be reached.
    await chmod(directory, 0o600);
    scope.defer(() => chmod(directory, 0o700));
    return directory;
  };
  await sealed('sealed-recent', 60_000);
  await sealed('sealed-old', day + 60_000);
  const failure = await f.observer.pruneLaunches().then(() => null, (error: unknown) => error);
  const folder = `observer folder ${basename(f.parent)}`;
  const denied = anInstanceOf(Error, { code: 'EACCES' });
  const unreadable = (id: string) => anInstanceOf(ObserverFileFault, { path: join(f.parent, id, 'ledger.json'), cause: denied });
  // The removal's own call, so a second probe of the ledger cannot stand in for it.
  const removal = anInstanceOf(Error, { code: 'EACCES', syscall: 'unlink', path: join(f.parent, 'sealed-old', 'ledger.json') });
  assertSame(failuresOf(failure).sort(byPath),
    [[folder, removal], [folder, unreadable('sealed-old')], [folder, unreadable('sealed-recent')]],
    'each ledger that could not be read and the old folder\'s removal reach the cleanup\'s owner as itself');
  assert((await readdir(f.parent)).includes('sealed-recent'), 'a young folder is kept');
});

test('a sweep delivers every folder\'s failure and still sweeps the other folders', async (t) => {
  const f = await fixture(cleanupScope(t));
  const old = { id: 'orphan', launchId: f.manifest.launchId, generation: 'generation-1', sessionId: 'native-a',
    revision: 1, status: 'completed', reason: null, observedAt: 100 };
  const folders = [];
  for (const agentId of ['b', 'c', 'd']) {
    await setUp(f.observer, { ...f.request, agentId });
  }
  const observers = join(f.home, 'plugin-data/auto-compact-for-claude/observers');
  for (const name of await readdir(observers)) folders.push(join(observers, name));
  // One conversation's receipts folder is a link, another holds a receipt that
  // is a link, and every folder holds a readable orphan.
  const [linked, faulty, ...rest] = folders;
  const external = join(f.home, 'external'); await mkdir(external);
  await rm(join(linked, 'receipts'), { recursive: true, force: true });
  await symlink(external, join(linked, 'receipts'), process.platform === 'win32' ? 'junction' : 'dir');
  await writeFile(join(f.home, 'elsewhere.json'), JSON.stringify({ ...old, id: 'linked' }));
  await symlink(join(f.home, 'elsewhere.json'), join(faulty, 'receipts', 'linked.json'));
  for (const folder of [faulty, ...rest]) await writeFile(join(folder, 'receipts', 'orphan.json'), JSON.stringify(old));
  const failure = await f.observer.sweepReceipts([], 1000).then(() => null, (error: unknown) => error);
  const linkedFile = join(faulty, 'receipts', 'linked.json'), linkedFolder = join(linked, 'receipts');
  assertSame(failuresOf(failure).sort(byPath), inPathOrder([
    [linkedFile, [null, anInstanceOf(ObserverFileFault, { path: linkedFile, code: 'not_a_file' })]],
    [linkedFolder, [null, anInstanceOf(ObserverFileFault, { path: linkedFolder, code: 'not_a_directory' })]],
  ]),
    'the unsafe folder and the unreadable receipt are both delivered');
  for (const folder of [faulty, ...rest])
    assert(!(await readdir(join(folder, 'receipts'))).includes('orphan.json'), 'every other folder is still swept');
});

test('durable receipts survive closed-launch pruning and require every native identity field', async (t) => {
  const f = await fixture(cleanupScope(t));
  const operation = await f.observer.prepare(f.agent, false, 1_030_000, 'caller-request').ready;
  assert.equal(operation.id, 'caller-request');
  const path = join(f.parent, 'receipts', 'caller-request.json');
  const receipt = { id: operation.id, launchId: operation.launchId, generation: operation.generation,
    sessionId: operation.sessionId, revision: operation.revision, status: 'completed', reason: null, observedAt: 1_000_001 };
  await writeFile(path, JSON.stringify(receipt));
  f.ledger.closed = true; await f.save();
  await setUp(f.observer, f.request);
  await f.observer.pruneLaunches();
  assert.equal((await f.observer.receipt('a', operation))?.status, 'completed');
  for (const patch of [{ id: 'foreign' }, { launchId: 'foreign' }, { generation: 'foreign' },
    { revision: operation.revision + 1 }, { sessionId: 'foreign' }]) {
    await writeFile(path, JSON.stringify({ ...receipt, ...patch }));
    assert.equal(await f.observer.receipt('a', operation), null);
  }
  await writeFile(path, '{partial');
  assert.equal(await f.observer.receipt('a', operation), null);
  await writeFile(path, JSON.stringify(receipt));
  assert.equal((await f.observer.receipt('a', operation))?.status, 'completed');
});

test('receipt cleanup protects retained work, collects old orphans and never follows directory links', async (t) => {
  const f = await fixture(cleanupScope(t));
  const receipts = join(f.parent, 'receipts');
  const old = { id: 'orphan', launchId: f.manifest.launchId, generation: 'generation-1', sessionId: 'native-a',
    revision: 1, status: 'completed', reason: null, observedAt: 100 };
  await writeFile(join(receipts, 'orphan.json'), JSON.stringify(old));
  await writeFile(join(receipts, 'pending.json'), '{}');
  await writeFile(join(receipts, 'partial.json'), '{');
  await writeFile(join(receipts, 'recent.json'), JSON.stringify({ ...old, id: 'recent', observedAt: 1001 }));
  for (const file of ['pending.json', 'partial.json']) await utimes(join(receipts, file), 0, 0);
  const retained = [storedOperation({ id: 'pending', agentId: 'a' })];
  await f.observer.sweepReceipts(retained, 1000);
  assert.deepEqual((await readdir(receipts)).sort(), ['pending.json', 'recent.json']);
  // A late save from an older observer is collected using observedAt, not its fresh mtime.
  await writeFile(join(receipts, 'orphan.json'), JSON.stringify(old));
  await f.observer.sweepReceipts(retained, 1000);
  assert.deepEqual((await readdir(receipts)).sort(), ['pending.json', 'recent.json']);
  await f.observer.removeReceipt('a', 'pending');
  await f.observer.removeReceipt('a', 'pending');
  await f.observer.removeReceipt('missing-agent', 'missing');
  // Windows junctions work without the optional file-symlink privilege.
  const external = join(f.home, 'external'); await mkdir(external);
  await writeFile(join(external, 'valuable.json'), '{}');
  await rm(receipts, { recursive: true });
  await symlink(external, receipts, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(f.observer.removeReceipt('a', 'valuable'), sameAs(anInstanceOf(ObserverFileFault, { code: 'not_a_directory', path: receipts })));
  await assert.rejects(f.observer.sweepReceipts([], Infinity), sameAs(anInstanceOf(ObserverFileFault, { code: 'not_a_directory', path: receipts })));
  assert.equal(await readFile(join(external, 'valuable.json'), 'utf8'), '{}');
});

test('a receipt that cannot be read is delivered once the sweep has gone on with the other orphans', async (t) => {
  const f = await fixture(cleanupScope(t));
  const receipts = join(f.parent, 'receipts');
  const old = { id: 'orphan', launchId: f.manifest.launchId, generation: 'generation-1', sessionId: 'native-a',
    revision: 1, status: 'completed', reason: null, observedAt: 100 };
  await writeFile(join(receipts, 'orphan.json'), JSON.stringify(old));
  // A receipt that is a link is no file of ours.
  await writeFile(join(f.home, 'elsewhere.json'), JSON.stringify({ ...old, id: 'linked' }));
  await symlink(join(f.home, 'elsewhere.json'), join(receipts, 'linked.json'));
  assertSame(failuresOf(await f.observer.sweepReceipts([], 1000).then(() => null, (error: unknown) => error)),
    [[null, anInstanceOf(ObserverFileFault, { path: join(receipts, 'linked.json'), code: 'not_a_file' })]]);
  assert.deepEqual((await readdir(receipts)).sort(), ['linked.json'], 'the readable orphan was still collected');
  assert.equal(await readFile(join(f.home, 'elsewhere.json'), 'utf8'), JSON.stringify({ ...old, id: 'linked' }));
});

test('a ledger caught mid-write is waited for, a malformed one is a fault, and a missing or stale one is absence', async (t) => {
  const f = await fixture(cleanupScope(t));
  assert.equal(await kindOf(f.observer), 'live');
  // Half-written ledger: the Mod rewrites it in place, so a parse error is a torn read.
  await writeFile(join(f.directory, 'ledger.json'), '{"version":1,');
  assert.equal(await kindOf(f.observer), 'torn');
  assertSame(await f.observer.prepare(f.agent, false, f.now() + 30_000, 'op-1').ready.then(() => null, (error: unknown) => error),
    anInstanceOf(ObserverFileFault, { path: join(f.directory, 'ledger.json'), code: 'mid_write' }),
    'dispatch retries instead of treating it as gone');
  assert.deepEqual(await ready(f.observer, f.agent),
    { reason: 'observer_unreadable', detail: 'Claude observer status unavailable; retrying' });
  // Content that parses but is not a ledger, even JSON null, is a real fault with the schema error as its cause.
  await writeFile(join(f.directory, 'ledger.json'), 'null');
  const fault = await f.observer.read('a').then(() => null, (error: unknown) => error);
  const malformed = anInstanceOf(ObserverFileFault, { path: join(f.directory, 'ledger.json'), cause: anInstanceOf(z.ZodError) });
  assertSame(fault, malformed, 'the fault names the ledger and keeps what was wrong as its cause');
  assertSame(await f.observer.prepare(f.agent, false, f.now() + 30_000, 'op-1').ready.then(() => null, (error: unknown) => error),
    malformed);
  assert.equal((await ready(f.observer, f.agent))?.reason, 'observer_fault');
  // A readable ledger of another session is no observer of this one.
  await f.save();
  assert.equal(await kindOf(f.observer), 'live');
  await assert.rejects(f.observer.prepare({ ...f.agent, sessionId: 'native-other' }, false, f.now() + 30_000, 'op-1').ready,
    (error: unknown) => error instanceof Refusal && error.code === 'observer_other_session');
  // A genuinely missing or stale observer is absence, and a refusal at dispatch:
  // a ledger a minute old is still live, a millisecond more is stale.
  f.advance(60_000);
  assert.equal(await kindOf(f.observer), 'live');
  f.advance(1);
  assert.equal(await kindOf(f.observer), 'none');
  await assert.rejects(f.observer.prepare(f.agent, false, f.now() + 30_000, 'op-1').ready,
    (error: unknown) => error instanceof Refusal && error.code === 'observer_unavailable');
  await rm(join(f.parent, 'current.json'));
  assert.equal(await kindOf(f.observer), 'none');
});


test('a permission fault on the ledger, the request or a receipt keeps its underlying error', { skip: unreadable }, async (t) => {
  const f = await fixture(cleanupScope(t));
  const operation = await f.observer.prepare(f.agent, false, 1_030_000, 'op-1').ready;
  const receipt = join(f.parent, 'receipts', 'op-1.json');
  await writeFile(receipt, JSON.stringify({ id: 'op-1', launchId: operation.launchId, generation: operation.generation,
    sessionId: operation.sessionId, revision: operation.revision, status: 'completed', reason: null, observedAt: 1_000_050 }));
  await chmod(receipt, 0);
  // The fault names the file it could not open and keeps the file system's own error as its cause.
  const denied = (path: string) => anInstanceOf(ObserverFileFault,
    { path, cause: anInstanceOf(Error, { code: 'EACCES', syscall: 'open', path }) });
  assertSame(await f.observer.receipt('a', operation).then(() => null, (error: unknown) => error), denied(receipt));
  await chmod(join(f.directory, 'request.json'), 0);
  assertSame(await f.observer.release('a', operation, false).then(() => null, (error: unknown) => error),
    denied(join(f.directory, 'request.json')), 'a retirement that cannot read its request fails with why');
  await chmod(join(f.directory, 'ledger.json'), 0);
  assertSame(await f.observer.read('a').then(() => null, (error: unknown) => error), denied(join(f.directory, 'ledger.json')));
  assert.equal((await ready(f.observer, f.agent))?.reason, 'observer_fault');
});

test('the active-launch manifest and the native request are replaced whole, so a parse error there is a fault', async (t) => {
  const f = await fixture(cleanupScope(t));
  const operation = await f.observer.prepare(f.agent, false, 1_030_000, 'op-1').ready;
  await writeFile(join(f.directory, 'request.json'), '{"id":"op-1",');
  await assert.rejects(f.observer.release('a', operation, true), (error: unknown) => error instanceof ObserverFileFault &&
    error.path === join(f.directory, 'request.json') && error.cause instanceof SyntaxError);
  await writeFile(join(f.parent, 'current.json'), '{"launchId":');
  await assert.rejects(f.observer.read('a'), (error: unknown) => error instanceof ObserverFileFault &&
    error.path === join(f.parent, 'current.json') && error.cause instanceof SyntaxError);
});

test('an observer file that is a link or over the size limit is a fault, not absence', async (t) => {
  const f = await fixture(cleanupScope(t));
  const ledger = join(f.directory, 'ledger.json');
  // Each kind of fault has its own code, so two kinds at one path are two causes.
  const ledgerFault = (code: string) => anInstanceOf(ObserverFileFault, { path: ledger, code });
  const readFault = () => f.observer.read('a').then(() => null, (error: unknown) => error);
  // A ledger of exactly the size limit is read; a byte more is a fault.
  const sized = (bytes: number) => {
    const text = JSON.stringify({ ...f.ledger, padding: '' });
    return JSON.stringify({ ...f.ledger, padding: 'x'.repeat(bytes - Buffer.byteLength(text)) });
  };
  await writeFile(ledger, sized(OBSERVER_FILE_MAX_BYTES));
  assert.equal(await readFault(), null, 'a ledger at the limit');
  await writeFile(ledger, sized(OBSERVER_FILE_MAX_BYTES + 1));
  assertSame(await readFault(), ledgerFault('over_size_limit'), 'an oversized ledger');
  await rm(ledger);
  await f.save();
  await rename(ledger, `${ledger}.target`);
  await symlink(`${ledger}.target`, ledger);
  assertSame(await readFault(), ledgerFault('not_a_file'), 'a linked ledger');
  const operation = { id: 'op-1', launchId: f.manifest.launchId, generation: 'generation-1', sessionId: 'native-a', revision: 1 };
  await writeFile(join(f.parent, 'receipts', 'op-1.json'), 'x'.repeat(40_000));
  assertSame(await f.observer.receipt('a', operation).then(() => null, (error: unknown) => error),
    anInstanceOf(ObserverFileFault, { path: join(f.parent, 'receipts', 'op-1.json'), code: 'over_size_limit' }), 'an oversized receipt');
});

test('a receipt caught mid-write is no answer yet, and a torn ledger is no result yet', async (t) => {
  const f = await fixture(cleanupScope(t));
  const operation = await f.observer.prepare(f.agent, true, 1_030_000, 'op-1').ready;
  await writeFile(join(f.parent, 'receipts', 'op-1.json'), '{"id":"op-1","launch');
  assert.equal(await f.observer.receipt('a', operation), null);
  await writeFile(join(f.directory, 'ledger.json'), '{"version":1,');
  assert.equal(await f.observer.result('a', operation), null);
});

test('retiring a request that was never sent reads neither the ledger nor the receipt', async (t) => {
  const f = await fixture(cleanupScope(t));
  const operation = await f.observer.prepare(f.agent, false, 1_030_000, 'op-1').ready;
  // A ledger that would fault if it were read.
  await writeFile(join(f.directory, 'ledger.json'), 'null');
  await f.observer.release('a', operation, false);
  assert.equal((await readRequest(f.directory)).kind, 'settled');
});

test('a retirement proven by its receipt still delivers the fault of the ledger it could not read', async (t) => {
  const f = await fixture(cleanupScope(t));
  const operation = await f.observer.prepare(f.agent, true, 1_030_000, 'op-1').ready;
  await writeFile(join(f.parent, 'receipts', 'op-1.json'), JSON.stringify({ id: 'op-1', launchId: operation.launchId,
    generation: operation.generation, sessionId: operation.sessionId, revision: operation.revision, status: 'completed',
    reason: null, observedAt: 1_000_050, preparation: operation.preparation }));
  await writeFile(join(f.directory, 'ledger.json'), 'null');
  const failure = await f.observer.release('a', operation, true).then(() => null, (error: unknown) => error);
  assert.equal((await readRequest(f.directory)).kind, 'settled', 'the receipt proves Claude consumed it');
  assertSame(failure, anInstanceOf(ObserverFileFault, { path: join(f.directory, 'ledger.json'), cause: anInstanceOf(z.ZodError) }),
    'and the ledger fault still reaches the retirement\'s owner');
});

test('a session whose observer could not be set up reads so until it opens again, over an earlier launch on disk', async (t) => {
  const f = await fixture(cleanupScope(t));
  const receipts = join(f.parent, 'receipts');
  // The receipts folder replaced by a file: setting up the next launch fails.
  await rm(receipts, { recursive: true });
  await writeFile(receipts, 'not a folder');
  // Creating a folder where a file is fails with the file system's own error, whose
  // code (EEXIST or ENOTDIR) depends on the platform.
  assertSame(await openSession(f.observer, f.request),
    { kind: 'failed', error: anInstanceOf(Error, { syscall: 'mkdir', path: receipts }), reuseFaults: [] });
  assert.equal(await kindOf(f.observer), 'setup', 'the failure wins over the earlier launch still on disk');
  assert.equal((await ready(f.observer, f.agent))?.reason, 'observer_fault');
  await assert.rejects(f.observer.prepare(f.agent, false, 1_030_000, 'op-1').ready,
    (error: unknown) => error instanceof Refusal && error.code === 'observer_not_set_up',
    'a request there is refused at once: a running Claude cannot load the observer afterwards');
  assert.equal(await kindOf(createObserver({ intake: f.intake, home: f.home, now: f.now, ...diskOf(systemFiles) })), 'live', 'another instance did not see it fail');
  await rm(receipts);
  await setUp(f.observer, f.request);
  assert.equal(await kindOf(f.observer), 'live', 'a successful open forgets the failure, and the running observer is read');
});

test('every observer readiness answer carries its blocked reason code', async (t) => {
  const f = await fixture(cleanupScope(t));
  const code = async (agent = f.agent, dueAt?: number) => (await ready(f.observer, agent, dueAt))?.reason;
  assert.equal(await ready(f.observer, f.agent, 1_060_000), null);
  assert.equal(await code(f.agent, 4_600_000), 'idle_delay_exceeds_cache');
  assert.equal(await code({ ...f.agent, sessionId: 'other' }), 'observer_missing');
  f.ledger.pendingInputs = 1; await f.save();
  assert.equal(await code(), 'claude_working');
  f.ledger.pendingInputs = 0; f.ledger.ordinaryEndedAt = null; f.ledger.cacheRequest = null; await f.save();
  assert.equal(await code(), 'waiting_for_reply');
  f.ledger.ordinaryEndedAt = 1_000_000;
  f.ledger.cacheRequest = { startedAt: 1_000_000, model: 'claude-sonnet-4-6', policy: { ttl: null, source: 'default' } };
  f.ledger.updatedAt = 1_000_000 + 60 * 60_000; await f.save();
  f.advance(60 * 60_000);
  assert.equal(await code(), 'cache_window_passed');
  await writeFile(join(f.directory, 'ledger.json'), '{"version":1,');
  assert.equal(await code(), 'observer_unreadable');
  f.ledger.closed = true; await f.save();
  assert.equal(await code(), 'observer_missing');
});

test('the cache window closes a compaction at its cutoff, and one due at its cutoff', async (t) => {
  const f = await fixture(cleanupScope(t));
  const cutoff = present((await factsOf(f.observer)).cache, 'the cache window').deadline - CACHE_DEADLINE_MARGIN_MS;
  assert.equal(await ready(f.observer, f.agent, cutoff - 1), null);
  assert.equal((await ready(f.observer, f.agent, cutoff))?.reason, 'idle_delay_exceeds_cache');
  f.advance(cutoff - 1 - f.now());
  f.ledger.updatedAt = f.now(); await f.save();
  assert.equal(await ready(f.observer, f.agent), null);
  f.advance(1);
  assert.equal((await ready(f.observer, f.agent))?.reason, 'cache_window_passed');
  assert.equal((await ready(f.observer, f.agent, cutoff + 1))?.reason, 'cache_window_passed', 'before the due time is looked at');
});

test('what the ledger records of Claude\'s activity is what the conversation\'s observation says', async (t) => {
  const scope = cleanupScope(t);
  const f = await fixture(scope);
  const host = createGateway({ observer: f.observer, now: f.now, timers: fakeTimers(), answered: () => {} });
  scope.defer(() => host.stop());
  const agent: GatewayAgent = { id: 'a', provider: 'claude', cwd: f.home, title: null, labels: {}, status: 'idle', activeTurn: null,
    pendingPermissions: [], lastUserMessageAt: f.agent.revision, persistence: { sessionId: 'native-a' } };
  const paseo = paseoHost({ config: { get: async () => ({ config: { providers: {} } }) },
    agents: { ref: () => ({ refresh: async () => ({ agent }), queue: emptyQueue }) } });
  host.attach(paseo);
  const finished = { ...f.ledger };
  const key = `${f.manifest.launchId}:generation-1:1`;
  const settled = { idle: true, busyReason: 'reply', inputIdleSince: null, activityKey: key, observedEndedAt: 1_000_000 };
  const compact = (status: string, revision = 1) => ({ id: 'operation', revision, status });
  for (const [name, ledger, expected] of [
    ['a finished reply', {}, settled],
    ['a running turn', { activeTurns: ['main'] }, { ...settled, idle: false }],
    ['waiting input', { pendingInputs: 2 }, { ...settled, idle: false, busyReason: 'input', inputIdleSince: 1_000_000 }],
    // A time of zero is a time.
    ['waiting input since zero', { pendingInputs: 1, ordinaryEndedAt: 0 },
      { ...settled, idle: false, busyReason: 'input', inputIdleSince: 0, observedEndedAt: 0 }],
    ['input waiting behind a running turn', { pendingInputs: 1, activeTurns: ['main'] },
      { ...settled, idle: false, busyReason: 'input' }],
    ['input waiting behind a compaction', { pendingInputs: 1, compact: compact('running') },
      { ...settled, idle: false, busyReason: 'input' }],
    // A compaction clears the ordinary reply but keeps the activity it compacted.
    ['a running compaction', { ordinaryRevision: null, ordinaryEndedAt: null, compact: compact('running') },
      { ...settled, idle: false, observedEndedAt: null }],
    ...['completed', 'failed', 'unknown'].map(status => [`a ${status} compaction`,
      { ordinaryRevision: null, ordinaryEndedAt: null, compact: compact(status) }, { ...settled, observedEndedAt: null }] as const),
    ['a compaction of earlier activity', { ordinaryRevision: null, ordinaryEndedAt: null, revision: 2, compact: compact('completed') },
      { ...settled, activityKey: null, observedEndedAt: null }],
    ['the next finished reply', { revision: 2, ordinaryRevision: 2, ordinaryEndedAt: 1_000_500, compact: compact('completed') },
      { ...settled, activityKey: `${f.manifest.launchId}:generation-1:2`, observedEndedAt: 1_000_500 }],
    // Without an activity key, the last reply's end is still what was observed.
    ['activity no reply has ended', { revision: 2 }, { ...settled, activityKey: null }],
  ] as const) {
    Object.assign(f.ledger, finished, ledger); await f.save();
    const seen = present(await host.gateway.refresh('a').result, name);
    assert.deepEqual({ idle: seen.idle, busyReason: seen.busyReason, inputIdleSince: seen.inputIdleSince,
      activityKey: seen.activityKey, observedEndedAt: seen.observedEndedAt }, expected, name);
    assert.equal(seen.resumeRequired, undefined, name);
  }
});

test('a placeholder ledger is a starting observer until a turn completes after the launch was prepared', async (t) => {
  const f = await fixture(cleanupScope(t));
  // The earlier process has ended, and a freshly opened session's observer has
  // not written its first ledger yet.
  f.ledger.closed = true; await f.save();
  f.advance(5_000);
  await setUp(f.observer, f.request);
  const launch = join(f.parent, (await readManifest(f.parent)).launchId);
  const preparedAt = 1_005_000;
  const before = { ...f.agent, revision: new Date(preparedAt - 1).toISOString() };
  f.advance(30_000);
  assert.equal((await ready(f.observer, before))?.reason, 'observer_starting');
  assert.equal(await kindOf(f.observer), 'placeholder', 'a placeholder is neither a fault nor absence');
  // Starting is a fault at dispatch, retried until the send deadline, never a refusal.
  await assert.rejects(f.observer.prepare(before, false, 1_100_000).ready,
    sameAs(anInstanceOf(ObserverStarting, { name: 'ObserverStarting', path: launch })));
  // A turn that started after preparation and is still running proves nothing yet.
  const running = { ...f.agent, idle: false, revision: new Date(preparedAt + 1).toISOString() };
  assert.equal((await ready(f.observer, running))?.reason, 'observer_starting');
  // Once that turn has finished, an attached observer would have written.
  const finished = { ...running, idle: true };
  assert.equal((await ready(f.observer, finished))?.reason, 'observer_missing');
  await assert.rejects(f.observer.prepare(finished, false, 1_100_000).ready,
    sameAs(anInstanceOf(Refusal, { code: 'observer_missing' })));
  // The decision is read from disk, so a restarted plugin gives the same answers.
  const restarted = createObserver({ intake: f.intake, home: f.home, now: () => 1_035_000, ...diskOf(systemFiles) });
  assert.equal((await ready(restarted, before))?.reason, 'observer_starting');
  assert.equal((await ready(restarted, finished))?.reason, 'observer_missing');
});

test('a placeholder from a launch prepared before preparation times were recorded uses its file time', async (t) => {
  const f = await fixture(cleanupScope(t));
  // A launch an earlier release prepared, whose observer has not written yet.
  await writeFile(join(f.parent, 'current.json'), JSON.stringify({ launchId: f.manifest.launchId, build: f.manifest.build }));
  await writeFile(join(f.directory, 'ledger.json'), '{}');
  // A present-day time, as file times before 1970 are not applied on Windows.
  const present = Date.UTC(2026, 0, 1);
  await utimes(join(f.directory, 'ledger.json'), new Date(present), new Date(present));
  const reader = createObserver({ intake: f.intake, home: f.home, now: () => present + 1_000, ...diskOf(systemFiles) });
  assert.equal((await ready(reader, { ...f.agent, revision: new Date(present - 1_000).toISOString() }))?.reason,
    'observer_starting');
  assert.equal((await ready(reader, { ...f.agent, revision: new Date(present + 500).toISOString() }))?.reason,
    'observer_missing');
});

test('a confirmed query-restart refusal is accepted by both receipt and result; ambiguous or foreign records stay rejected', async (t) => {
  const f = await fixture(cleanupScope(t));
  const operation = await f.observer.prepare(f.agent, false, 1_030_000, 'restart-op').ready;
  const path = join(f.parent, 'receipts', 'restart-op.json');
  const prepared = {
    launchId: operation.launchId, generation: operation.generation,
    sessionId: operation.sessionId, revision: operation.revision,
  };
  const validRefusal = {
    id: operation.id, launchId: operation.launchId, generation: 'generation-2',
    sessionId: operation.sessionId, revision: 0, status: 'failed',
    reason: 'Claude query restarted before compaction ran', observedAt: 1_000_050,
    refusal: QUERY_RESTARTED_REFUSAL, prepared,
  };
  await writeFile(path, JSON.stringify(validRefusal));
  const fromReceipt = await f.observer.receipt('a', operation);
  assert.equal(fromReceipt?.status, 'failed');
  assert.equal(fromReceipt.reason, 'query_restarted');
  assert.equal(fromReceipt?.observedAt, 1_000_050);

  // The same rule applies to live ledger reads when the new generation writes compact.
  f.ledger.generation = 'generation-2';
  f.ledger.revision = 0;
  f.ledger.compact = {
    id: operation.id, revision: 0, status: 'failed',
    reason: 'Claude query restarted before compaction ran',
    refusal: QUERY_RESTARTED_REFUSAL, prepared,
  } as typeof f.ledger.compact;
  await f.save();
  const fromLedger = await f.observer.result('a', operation);
  assert.equal(fromLedger?.status, 'failed');
  assert.equal(fromLedger.reason, 'query_restarted');

  // Reject ambiguous, unrelated, generic cancellation, or foreign-generation completion records.
  const rejected: Array<[string, Record<string, unknown>]> = [
    ['generic cancellation without refusal code', { refusal: undefined, prepared: undefined, reason: 'Reservation cancelled' }],
    ['unknown refusal code', { refusal: 'other_refusal' }],
    ['missing prepared identity', { prepared: undefined }],
    ['mismatched operation id', { id: 'other-op' }],
    ['mismatched receipt launchId', { launchId: 'other-launch' }],
    ['mismatched receipt sessionId', { sessionId: 'other-session' }],
    ['same generation is not a restart', { generation: operation.generation }],
    ['mismatched prepared launchId', { prepared: { ...prepared, launchId: 'other-launch' } }],
    ['mismatched prepared generation', { prepared: { ...prepared, generation: 'other-generation' } }],
    ['mismatched prepared sessionId', { prepared: { ...prepared, sessionId: 'other-session' } }],
    ['mismatched prepared revision', { prepared: { ...prepared, revision: operation.revision + 1 } }],
    ['foreign-generation completion', { status: 'completed', reason: null }],
    ['foreign-generation unknown', { status: 'unknown', reason: null }],
  ];
  for (const [name, patch] of rejected) {
    const candidate = { ...validRefusal, ...patch };
    await writeFile(path, JSON.stringify(candidate));
    assert.equal(await f.observer.receipt('a', operation), null, `receipt must reject: ${name}`);
    if (candidate.launchId === operation.launchId && candidate.generation !== operation.generation) {
      f.ledger.generation = String(candidate.generation);
      f.ledger.sessionId = String(candidate.sessionId);
      f.ledger.compact = {
        id: candidate.id, revision: candidate.revision, status: candidate.status,
        reason: candidate.reason, refusal: candidate.refusal, prepared: candidate.prepared,
      } as typeof f.ledger.compact;
      await f.save();
      assert.equal(await f.observer.result('a', operation), null, `result must reject: ${name}`);
    }
  }
});

test('each preparation of a request has its own identity, and retiring one never retires another', async (t) => {
  const f = await fixture(cleanupScope(t));
  const earlier = f.observer.prepare(f.agent, false, 1_030_000, 'same-operation');
  const first = await earlier.ready;
  const later = f.observer.prepare(f.agent, false, 1_030_000, 'same-operation');
  const second = await later.ready;
  assert.equal(typeof first.preparation, 'string');
  assert.notEqual(first.preparation, second.preparation, 'a retry of the same operation is a new preparation');
  assert.equal((await readRequest(f.directory, 'prepared')).request.preparation, second.preparation);
  // A late retirement of the earlier preparation, by the attempt or by release.
  await earlier.retire(false);
  await f.observer.release('a', { id: 'same-operation', launchId: first.launchId, preparation: first.preparation }, true);
  // Still the later preparation's prepared request.
  assert.equal((await readRequest(f.directory, 'prepared')).request.preparation, second.preparation);
  await later.retire(false);
  assert.deepEqual((await requestFile(f.directory)).written,
    { id: 'same-operation', preparation: second.preparation, status: 'settled' },
    'the retired request still names the preparation it retired');
});

test('a request an earlier release prepared, without a preparation identity, is still retired by its operation', async (t) => {
  const f = await fixture(cleanupScope(t));
  await writeFile(join(f.directory, 'request.json'), JSON.stringify({ id: 'earlier', launchId: f.manifest.launchId,
    generation: 'generation-1', sessionId: 'native-a', revision: 1, preparedAt: 1_000_000, expiresAt: 1_030_000,
    requireCache: false, cacheDeadline: null, clockEpoch: 0, status: 'prepared' }));
  // Evidence an earlier release recorded names no preparation either.
  await f.observer.release('a', { id: 'earlier', launchId: f.manifest.launchId }, false);
  assert.equal((await readRequest(f.directory)).kind, 'settled');
});

test('a retirement and a newer preparation of the same request land in the order they were asked for', async (t) => {
  const scope = cleanupScope(t);
  const { files, holdRename } = heldFiles(scope);
  const f = await fixture(cleanupScope(t), files);
  const drained = drainer();
  const first = f.observer.prepare(f.agent, false, 1_030_000, 'same-operation');
  await first.ready;
  // The newer preparation's rename is issued and held at the file system.
  const held = holdRename(join(f.directory, 'request.json'));
  const preparing = f.observer.prepare(f.agent, false, 1_030_000, 'same-operation').ready;
  await held.reached;
  // A late retirement of the earlier preparation, asked for after it, waits
  // for that rename to land rather than reading the request beneath it.
  let retired = false;
  const retiring = first.retire(false).then(() => { retired = true; });
  await drained();
  assert.equal(retired, false, 'the retirement waits for the preparation asked for before it');
  held.release();
  const second = await preparing;
  await retiring;
  const parsed = await readRequest(f.directory);
  assert.ok(parsed.kind === 'prepared', 'the retirement cannot replace the newer preparation');
  assert.equal(parsed.request.preparation, second.preparation);
});

// The plugin directory a prepared session hands Claude: the last one listed.
function pluginDirectory(env: Record<string, string>) {
  return present(env.CLAUDE_CODE_PLUGIN_DIRS.split(delimiter).at(-1), "the session's plugin directory");
}
// The launch whose directory holds that plugin directory.
function launchOf(env: Record<string, string>) {
  return present(pluginDirectory(env).split(/[\\/]/).at(-2), "the plugin directory's launch");
}

test('a delayed publication of an earlier launch cannot replace a newer active launch', async (t) => {
  const scope = cleanupScope(t);
  const { files, holdRename } = heldFiles(scope);
  const f = await fixture(cleanupScope(t), files);
  const drained = drainer();
  const manifestPath = join(f.parent, 'current.json');
  // After an update, so the earlier open prepares a new launch.
  await writeFile(manifestPath, JSON.stringify({ ...f.manifest, build: OLDER_BUILD }));
  const held = holdRename(manifestPath);
  const earlier = openSession(f.observer, f.request);
  await held.reached;
  let laterOpened = false;
  const later = setUp(f.observer, f.request).then(value => { laterOpened = true; return value.request; });
  await drained();
  assert.equal(laterOpened, false, 'the later launch waits for the earlier publication');
  held.release();
  // A newer open began while the earlier one published: the earlier is
  // superseded and leaves the session's request as it was (S7).
  assert.deepEqual(await earlier, { kind: 'superseded', request: f.request, reuseFaults: [], failed: false });
  const published = (await readManifest(f.parent)).launchId;
  const launch = launchOf((await later).env);
  assert.equal(launch, published, 'the later open reused the launch the earlier one published');
  assert.notEqual(launch, f.manifest.launchId);
  assert.equal(f.observer.startedHere('a', launch), true);
});

test('once durable writes close, no launch, preparation or retirement is written', async (t) => {
  const f = await fixture(cleanupScope(t));
  const prepared = await f.observer.prepare(f.agent, false, 1_030_000, 'operation').ready;
  const manifest = await readFile(join(f.parent, 'current.json'), 'utf8');
  f.close();
  assert.deepEqual(await openSession(f.observer, f.request), { kind: 'stopped', reuseFaults: [] });
  assert.equal(await kindOf(f.observer), 'live', 'a stop is not a session whose observer failed to set up');
  await assert.rejects(f.observer.prepare(f.agent, false, 1_030_000, 'another').ready, Stopped);
  await assert.rejects(f.observer.release('a', prepared, false), Stopped);
  assert.equal(await readFile(join(f.parent, 'current.json'), 'utf8'), manifest);
  assert.equal((await readRequest(f.directory, 'prepared')).request.preparation, prepared.preparation);
  assert.equal((await readRequest(f.directory)).kind, 'prepared');
  await f.writes.drain();
  assertSame(f.torndown, [], "a call refused at close was never in flight");
});

test('after a reload the gateway sends nothing to the running launch until this instance opens the session, which keeps it', async (t) => {
  const scope = cleanupScope(t);
  const f = await fixture(scope);
  // The next plugin instance, on the same data directory.
  const next = createObserver({ intake: f.intake, home: f.home, now: f.now, ...diskOf(systemFiles) });
  const host = createGateway({ observer: next, now: f.now, timers: fakeTimers(), answered: () => {} });
  scope.defer(() => host.stop());
  let sends = 0;
  const sent = changes();
  const agent: GatewayAgent = { id: 'a', provider: 'claude', cwd: f.home, title: null, labels: {}, status: 'idle', activeTurn: null,
    pendingPermissions: [], lastUserMessageAt: f.agent.revision, persistence: { sessionId: 'native-a' } };
  const paseo = paseoHost({ config: { get: async () => ({ config: { providers: {} } }) },
    agents: { ref: () => ({ refresh: async () => ({ agent }), queue: emptyQueue, send: async () => { sends++; sent.changed(); },
      timeline: { subscribe: () => ({ ready: Promise.resolve(), release: async () => {} }) } }) },
  });
  host.attach(paseo);
  // The worker's part in each attempt; nothing here is late, so its owner is handed nothing.
  const faults: unknown[] = [];
  const execution = (id: string) => executionOf({ id, sendBy: f.now() + 10_000, dispatch: admitted, checkpoint: async () => {},
    current: () => true, fault: error => { faults.push(error); }, cleanupFault: error => { faults.push(error); } });
  assert.equal((await host.gateway.refresh('a').result)?.resumeRequired, true);
  await assert.rejects(host.caller({ paseo }).compact('a', undefined, execution('stale')),
    sameAs(anInstanceOf(Refusal, { code: 'resume_required' })));
  // An ordinary message has Paseo open the session again, which keeps the
  // running launch, so no reopen is needed.
  const { request: reopened } = await setUp(next, f.request);
  const launchId = launchOf(reopened.env);
  assert.equal(launchId, f.manifest.launchId);
  assert.equal(present(await host.gateway.refresh('a').result, "a's observation").resumeRequired, undefined);
  assert.equal(sends, 0);
  // The next request then goes to that launch.
  const compacting = host.caller({ paseo }).compact('a', undefined, execution('fresh'));
  await sent.until(() => sends > 0);
  assert.equal(sends, 1);
  const parsed = await readRequest(join(f.parent, launchId));
  assert.ok(parsed.kind === 'prepared', 'the request sent is prepared');
  assert.equal(parsed.request.launchId, launchId);
  // Stopping ends the attempt's observation; what was sent stays unconfirmed.
  host.stop();
  assert.equal((await compacting).status, 'unknown');
  assert.deepEqual(faults, []);
});

test('requests an earlier instance left prepared are retired as decided, once, and this instance leaves its own alone', async (t) => {
  const f = await fixture(cleanupScope(t));
  // Left prepared by the instance before a reload.
  const left = await f.observer.prepare(f.agent, false, 1_030_000, 'left').ready;
  const next = createObserver({ intake: f.intake, home: f.home, now: f.now, ...diskOf(systemFiles) });
  const offered: unknown[] = [];
  await next.recoverPrepared(request => { offered.push(request); return { sent: false }; });
  assert.deepEqual(offered, [{ id: 'left', preparation: left.preparation }]);
  assert.deepEqual((await requestFile(f.directory)).written, { id: 'left', preparation: left.preparation, status: 'settled' });
  await next.recoverPrepared(() => assert.fail('a retired request is not offered again'));
  // A preparation this instance made is its own attempt's to retire.
  const own = await next.prepare(f.agent, false, 1_030_000, 'own').ready;
  await next.recoverPrepared(() => assert.fail('an own preparation is not a leftover'));
  assert.equal((await readRequest(f.directory, 'prepared')).request.preparation, own.preparation);
  // A leftover still needed for observation stays prepared; one that may have
  // been sent is retired as sent, here without any record that Claude consumed it.
  const kept = await f.observer.prepare(f.agent, false, 1_030_000, 'observed').ready;
  const later = createObserver({ intake: f.intake, home: f.home, now: f.now, ...diskOf(systemFiles) });
  await later.recoverPrepared(() => null);
  assert.equal((await readRequest(f.directory)).kind, 'prepared');
  await later.recoverPrepared(() => ({ sent: true }));
  assert.deepEqual((await requestFile(f.directory)).written, { id: 'observed', preparation: kept.preparation, status: 'cancelled' });
});

test('a native record from another preparation of the same operation settles nothing; one naming none still does', async (t) => {
  const f = await fixture(cleanupScope(t));
  const operation = await f.observer.prepare(f.agent, true, 1_030_000, 'operation').ready;
  const native = { ...operation, preparation: operation.preparation };
  const receipt = (preparation?: string) => writeFile(join(f.parent, 'receipts', 'operation.json'), JSON.stringify({
    id: 'operation', launchId: operation.launchId, generation: operation.generation, sessionId: operation.sessionId,
    revision: operation.revision, status: 'failed', reason: 'Reservation expired', observedAt: 1_000_050,
    ...(preparation ? { preparation } : {}) }));
  await receipt('another-preparation');
  assert.equal(await f.observer.receipt('a', native), null);
  f.ledger.compact = { id: 'operation', revision: 1, status: 'failed', preparation: 'another-preparation' } as typeof f.ledger.compact;
  await f.save();
  assert.equal(await f.observer.result('a', native), null);
  await receipt(operation.preparation);
  assert.equal((await f.observer.receipt('a', native))?.status, 'failed');
  // An observer build from an earlier release records no preparation.
  await receipt();
  assert.equal((await f.observer.receipt('a', native))?.status, 'failed');
  f.ledger.compact = { id: 'operation', revision: 1, status: 'failed' }; await f.save();
  assert.equal((await f.observer.result('a', native))?.status, 'failed');
});

test('a retirement counts only a record of its own preparation as Claude having consumed the request', async (t) => {
  const f = await fixture(cleanupScope(t));
  const first = await f.observer.prepare(f.agent, true, 1_030_000, 'operation').ready;
  // A /compact was checked against the first preparation and Claude ran it.
  await writeFile(join(f.parent, 'receipts', 'operation.json'), JSON.stringify({ id: 'operation',
    launchId: first.launchId, generation: first.generation, sessionId: first.sessionId, revision: first.revision,
    status: 'completed', reason: null, observedAt: 1_000_050, preparation: first.preparation }));
  f.ledger.compact = { id: 'operation', revision: 1, status: 'completed', preparation: first.preparation } as typeof f.ledger.compact;
  await f.save();
  // A retry, sent and never observed: its late /compact must stay refused.
  const second = await f.observer.prepare(f.agent, true, 1_030_000, 'operation').ready;
  await f.observer.release('a', second, true);
  assert.deepEqual((await requestFile(f.directory)).written, { id: 'operation', preparation: second.preparation, status: 'cancelled' });
  // Startup recovery retires a leftover by the same rule.
  const third = await f.observer.prepare(f.agent, true, 1_030_000, 'operation').ready;
  const next = createObserver({ intake: f.intake, home: f.home, now: f.now, ...diskOf(systemFiles) });
  await next.recoverPrepared(() => ({ sent: true }));
  assert.deepEqual((await requestFile(f.directory)).written, { id: 'operation', preparation: third.preparation, status: 'cancelled' });
});

test('a live record of another preparation is no answer yet, whatever its revision', async (t) => {
  const f = await fixture(cleanupScope(t));
  const first = await f.observer.prepare(f.agent, true, 1_030_000, 'operation').ready;
  const second = await f.observer.prepare(f.agent, true, 1_030_000, 'operation').ready;
  f.ledger.compact = { id: 'operation', revision: 0, status: 'completed', preparation: first.preparation } as typeof f.ledger.compact;
  await f.save();
  assert.equal(await f.observer.result('a', second), null);
});

test('evidence naming no preparation, as an earlier release or a rollback left it, matches a record that names one', async (t) => {
  const f = await fixture(cleanupScope(t));
  const operation = await f.observer.prepare(f.agent, true, 1_030_000, 'operation').ready;
  const { preparation, ...untagged } = operation;
  await writeFile(join(f.parent, 'receipts', 'operation.json'), JSON.stringify({ id: 'operation',
    launchId: operation.launchId, generation: operation.generation, sessionId: operation.sessionId,
    revision: operation.revision, status: 'failed', reason: 'Reservation expired', observedAt: 1_000_050, preparation }));
  assert.equal((await f.observer.receipt('a', untagged))?.status, 'failed');
  f.ledger.compact = { id: 'operation', revision: 1, status: 'failed', preparation } as typeof f.ledger.compact;
  await f.save();
  assert.equal((await f.observer.result('a', untagged))?.status, 'failed');
});

test('a request that does not validate is never rewritten by a retirement or recovery', async (t) => {
  const f = await fixture(cleanupScope(t));
  const operation = await f.observer.prepare(f.agent, false, 1_030_000, 'operation').ready;
  const parsed = await readRequest(f.directory, 'prepared');
  const malformed = JSON.stringify({ ...parsed.request, status: 'prepared', preparation: 5 });
  await writeFile(join(f.directory, 'request.json'), malformed);
  // The parser the observer itself uses says why.
  const invalid = anInstanceOf(InvalidObserverRequest, { field: 'preparation' });
  await assert.rejects(f.observer.release('a', operation, false), sameAs(anInstanceOf(ObserverFileFault,
    { path: join(f.directory, 'request.json'), cause: invalid })));
  assert.equal(await readFile(join(f.directory, 'request.json'), 'utf8'), malformed);
  const next = createObserver({ intake: f.intake, home: f.home, now: f.now, ...diskOf(systemFiles) });
  const failure = await next.recoverPrepared(() => ({ sent: false })).then(() => null, (error: unknown) => error);
  assertSame(failuresOf(failure), [[`observer folder ${basename(dirname(f.directory))}`,
    anInstanceOf(ObserverFileFault, { path: join(f.directory, 'request.json'), cause: invalid })]],
  'the conversation\'s failure is delivered, naming its observer folder');
  assert.equal(await readFile(join(f.directory, 'request.json'), 'utf8'), malformed);
});

// A complete prepared request, as an earlier instance publishes one.
const leftoverRequest = (id: string, preparation: string) => JSON.stringify({ id, preparation, launchId: 'launch',
  generation: 'generation', sessionId: 'native-a', revision: 1, preparedAt: 0, expiresAt: 60_000,
  requireCache: false, cacheDeadline: null, clockEpoch: 0, status: 'prepared' });

// A leftover prepared request in conversation `agentId`'s active launch.
async function leftover(f: Awaited<ReturnType<typeof fixture>>, agentId: string) {
  const { request: opened } = await setUp(f.observer, { ...f.request, agentId });
  const directory = pluginDirectory(opened.env).split(/[\\/]mod$/)[0];
  await writeFile(join(directory, 'request.json'), leftoverRequest(`${agentId}-operation`, `${agentId}-preparation`));
  return directory;
}

test('recovery tries every conversation, then delivers each one it could not read under its own folder', async (t) => {
  const f = await fixture(cleanupScope(t));
  const good = await leftover(f, 'good');
  const folders: string[] = [];
  for (const agentId of ['b', 'c']) {
    const directory = await leftover(f, agentId);
    folders.push(directory);
    await writeFile(join(directory, '..', 'current.json'), '{ unreadable');
  }
  const next = createObserver({ intake: f.intake, home: f.home, now: f.now, ...diskOf(systemFiles) });
  const failure = await next.recoverPrepared(() => ({ sent: false })).then(() => null, (error: unknown) => error);
  // Each conversation's own unreadable manifest, under its own folder.
  const unreadable = (directory: string): [string, unknown[]] => {
    const manifest = join(dirname(directory), 'current.json');
    return [manifest, [`observer folder ${basename(dirname(directory))}`,
      anInstanceOf(ObserverFileFault, { path: manifest, cause: anInstanceOf(SyntaxError) })]];
  };
  assertSame(failuresOf(failure).sort(byPath), inPathOrder(folders.map(unreadable)),
    'both conversations are delivered together, each under its own folder');
  assert.equal((await readRequest(good)).kind, 'settled', 'and the readable conversation was still retired');
});

test('a conversation whose retirement is held does not hold another conversation\'s', async (t) => {
  const scope = cleanupScope(t);
  const { files, holdRename, until } = heldFiles(scope);
  const f = await fixture(cleanupScope(t));
  const first = await leftover(f, 'b');
  const second = await leftover(f, 'c');
  const next = createObserver({ intake: f.intake, home: f.home, now: f.now, ...diskOf(files) });
  const heldFirst = holdRename(join(first, 'request.json'));
  const heldSecond = holdRename(join(second, 'request.json'));
  const recovering = next.recoverPrepared(() => ({ sent: false }));
  // Both reach their own write while neither has landed.
  await waitAll([heldFirst.reached, heldSecond.reached]);
  heldSecond.release();
  await until(heldSecond.landed);
  assert.equal((await readRequest(second)).kind, 'settled');
  assert.equal((await readRequest(first)).kind, 'prepared');
  heldFirst.release();
  await recovering;
  assert.equal((await readRequest(first)).kind, 'settled');
});

test('across a reload, a retirement the stopped instance had issued lands before the next instance prepares the same request', async (t) => {
  const scope = cleanupScope(t);
  const { files, holdRename } = heldFiles(scope);
  const f = await fixture(cleanupScope(t), files);
  const drained = drainer();
  const first = await f.observer.prepare(f.agent, false, 1_030_000, 'operation').ready;
  // A late retirement, issued and held at the file system.
  const held = holdRename(join(f.directory, 'request.json'));
  const cancelling = f.observer.release('a', first, true);
  await held.reached;
  // The host stops the plugin (its writes close, then drain) and starts the
  // next instance only once that stop has ended.
  f.close();
  let stopped = false;
  const stopping = f.writes.drain().then(() => { stopped = true; });
  await drained();
  assert.equal(stopped, false, 'the stop waits for the issued retirement');
  held.release();
  await stopping;
  assert.equal(await cancelling, undefined, 'the issued retirement landed');
  assertSame(f.torndown, [], 'and handed its owner nothing');
  const next = createObserver({ intake: f.intake, home: f.home, now: f.now, ...diskOf(systemFiles) });
  await next.recoverPrepared(() => assert.fail('the stopped instance already retired its request'));
  const second = await next.prepare(f.agent, false, 1_030_000, 'operation').ready;
  const parsed = await readRequest(f.directory);
  assert.ok(parsed.kind === 'prepared', 'the next instance\'s preparation of the same request is intact');
  assert.equal(parsed.request.preparation, second.preparation);
});

test('across a reload, a launch publication the stopped instance had issued lands before the next instance opens one', async (t) => {
  const scope = cleanupScope(t);
  const { files, holdRename } = heldFiles(scope);
  const f = await fixture(cleanupScope(t), files);
  const drained = drainer();
  const manifestPath = join(f.parent, 'current.json');
  // After an update, so the open prepares a new launch.
  await writeFile(manifestPath, JSON.stringify({ ...f.manifest, build: OLDER_BUILD }));
  const held = holdRename(manifestPath);
  const opening = setUp(f.observer, f.request);
  await held.reached;
  f.close();
  let stopped = false;
  const stopping = f.writes.drain().then(() => { stopped = true; });
  await drained();
  assert.equal(stopped, false, 'the stop waits for the issued publication');
  held.release();
  await stopping;
  const opened = (await opening).request.env.CLAUDE_CODE_PLUGIN_DIRS.split(delimiter);
  assert.equal(basename(dirname(opened[opened.length - 1])), (await readManifest(f.parent)).launchId,
    'the issued publication landed, and the session opened with the launch it published');
  assertSame(f.torndown, [], 'and handed its owner nothing');
  // Another update before the next instance opens the session.
  await writeFile(manifestPath, JSON.stringify({ ...await readManifest(f.parent), build: OLDER_BUILD }));
  const next = createObserver({ intake: f.intake, home: f.home, now: f.now, ...diskOf(systemFiles) });
  const { request: reopened } = await setUp(next, f.request);
  const launchId = launchOf(reopened.env);
  assert.notEqual(launchId, basename(dirname(opened[opened.length - 1])));
  assert.equal((await readManifest(f.parent)).launchId, launchId,
    'the earlier publication cannot replace the next instance\'s launch');
});

test('a retirement leaves a request that is no longer prepared, or in a state it does not know, as it is', async (t) => {
  const f = await fixture(cleanupScope(t));
  const prepared = f.observer.prepare(f.agent, false, 1_030_000, 'operation');
  const operation = await prepared.ready;
  for (const record of ['{}', ...['settled', 'cancelled', 'future-state']
    .map(status => JSON.stringify({ id: 'operation', preparation: operation.preparation, status }))]) {
    await writeFile(join(f.directory, 'request.json'), record);
    await prepared.retire(true);
    await f.observer.release('a', operation, true);
    assert.equal(await readFile(join(f.directory, 'request.json'), 'utf8'), record, record);
  }
});

test('a request without a status has no state, so its retirement fails with the parser\'s cause and leaves it', async (t) => {
  const f = await fixture(cleanupScope(t));
  const prepared = f.observer.prepare(f.agent, false, 1_030_000, 'operation');
  const operation = await prepared.ready;
  const record = JSON.stringify({ id: 'operation', preparation: operation.preparation });
  await writeFile(join(f.directory, 'request.json'), record);
  const fault = sameAs(anInstanceOf(ObserverFileFault, { path: join(f.directory, 'request.json'),
    cause: anInstanceOf(InvalidObserverRequest, { field: 'status' }) }));
  await assert.rejects(prepared.retire(true), fault);
  await assert.rejects(f.observer.release('a', operation, true), fault);
  assert.equal(await readFile(join(f.directory, 'request.json'), 'utf8'), record);
});

// A preparation retires its own request: whenever its file work ends, and
// only if that work reached the file.
test('a retirement asked for before its preparation lands runs once it has, and retires exactly that preparation', async (t) => {
  const scope = cleanupScope(t);
  const { files, holdRename } = heldFiles(scope);
  const f = await fixture(cleanupScope(t), files);
  const drained = drainer();
  const held = holdRename(join(f.directory, 'request.json'));
  const preparation = f.observer.prepare(f.agent, false, 1_030_000, 'operation');
  await held.reached;
  // The attempt has stopped waiting on its preparation and retires it now.
  let retired = false;
  const retiring = preparation.retire(false).then(() => { retired = true; });
  await drained();
  assert.equal(retired, false, 'the retirement waits for the preparation\'s own file work');
  held.release();
  const prepared = await preparation.ready;
  await retiring;
  assert.deepEqual((await requestFile(f.directory)).written,
    { id: 'operation', preparation: prepared.preparation, status: 'settled' });
});

test('retiring a preparation that never reached the request file changes nothing', async (t) => {
  const f = await fixture(cleanupScope(t));
  const earlier = await f.observer.prepare(f.agent, false, 1_030_000, 'earlier').ready;
  const before = await readFile(join(f.directory, 'request.json'), 'utf8');
  // Claude is busy, so this preparation is refused before it writes anything.
  f.ledger.pendingInputs = 1; await f.save();
  const refused = f.observer.prepare(f.agent, false, 1_030_000, 'refused');
  await assert.rejects(refused.ready, Refusal);
  await refused.retire(false);
  await refused.settled();
  assert.equal(await readFile(join(f.directory, 'request.json'), 'utf8'), before, 'the earlier request is untouched');
  assert.equal((await readRequest(f.directory, 'prepared')).request.preparation, earlier.preparation);
});

test('a preparation that fails before it issues its request leaves even an unreadable request file alone', async (t) => {
  const f = await fixture(cleanupScope(t));
  // The receipts folder cannot be made, so the request is never issued.
  const receipts = join(dirname(f.directory), 'receipts');
  await rm(receipts, { recursive: true, force: true });
  await writeFile(receipts, '');
  const path = join(f.directory, 'request.json');
  await writeFile(path, '{ torn');
  const failed = f.observer.prepare(f.agent, false, 1_030_000, 'failed');
  const failure = await failed.ready.then(() => null, (error: unknown) => error);
  assert.ok(failure instanceof Error && !(failure instanceof Refusal), `a file fault, not ${String(failure)}`);
  await failed.retire(false);
  assert.equal(await readFile(path, 'utf8'), '{ torn', 'nothing was issued, so nothing is read or retired');
});

test('a preparation whose rename failed leaves the earlier request, which its retirement does not touch', async (t) => {
  const failure = new Error('EIO: rename');
  let failNext = false;
  const files: Files = { ...systemFiles,
    rename: async (from, to) => {
      if (failNext) { failNext = false; throw failure; }
      return rename(from, to);
    } };
  const f = await fixture(cleanupScope(t), files);
  const earlier = await f.observer.prepare(f.agent, false, 1_030_000, 'earlier').ready;
  failNext = true;
  const failed = f.observer.prepare(f.agent, false, 1_030_000, 'failed');
  assert.equal(await failed.ready.then(() => null, (error: unknown) => error), failure);
  await failed.retire(true);
  const parsed = await readRequest(f.directory);
  assert.ok(parsed.kind === 'prepared');
  assert.equal(parsed.request.preparation, earlier.preparation);
});

test('a request this instance issued stays its own after its retirement and a newer preparation both failed', async (t) => {
  const failure = new Error('EIO: rename');
  let failing = 0;
  const files: Files = { ...systemFiles,
    rename: async (from, to) => {
      if (failing > 0) { failing--; throw failure; }
      return rename(from, to);
    } };
  const f = await fixture(cleanupScope(t), files);
  const first = f.observer.prepare(f.agent, false, 1_030_000, 'first');
  const issued = await first.ready;
  // Its retirement fails, and so does the next preparation's publication.
  failing = 2;
  assert.equal(await first.retire(true).then(() => null, (error: unknown) => error), failure);
  const second = f.observer.prepare(f.agent, false, 1_030_000, 'second');
  assert.equal(await second.ready.then(() => null, (error: unknown) => error), failure);
  await second.retire(false);
  await f.observer.recoverPrepared(() => assert.fail('a request this instance issued is not a leftover'));
  const parsed = await readRequest(f.directory);
  assert.ok(parsed.kind === 'prepared');
  assert.equal(parsed.request.preparation, issued.preparation);
});

test('a preparation whose rename failed has nothing to retire, so its retirement reads nothing', async (t) => {
  const failure = new Error('EIO: rename');
  let failNext = false;
  const files: Files = { ...systemFiles,
    rename: async (from, to) => {
      if (failNext) { failNext = false; throw failure; }
      return rename(from, to);
    } };
  const f = await fixture(cleanupScope(t), files);
  const path = join(f.directory, 'request.json');
  await writeFile(path, '{ torn');
  failNext = true;
  const failed = f.observer.prepare(f.agent, false, 1_030_000, 'failed');
  assert.equal(await failed.ready.then(() => null, (error: unknown) => error), failure);
  await failed.retire(false);
  assert.equal(await readFile(path, 'utf8'), '{ torn', 'the request never landed, so the file is not read or retired');
});

test('a preparation that published before its temporary file failed to go is still retired, and a newer one is left alone', async (t) => {
  const cleanup = new Error('EACCES: rm');
  let failNext = false;
  const files: Files = { ...systemFiles,
    rm: async (path, options) => {
      if (failNext) { failNext = false; throw cleanup; }
      return rm(path, options);
    } };
  for (const newer of [false, true]) {
    const f = await fixture(cleanupScope(t), files);
    failNext = true;
    const published = f.observer.prepare(f.agent, false, 1_030_000, 'published');
    assert.equal(await published.ready.then(() => null, (error: unknown) => error), cleanup,
      'the preparation fails, although its rename landed');
    const landed = await readRequest(f.directory);
    assert.ok(landed.kind === 'prepared', 'its request is on disk');
    // Asked for after the failed one, so it lands before that one's retirement.
    const next = newer ? f.observer.prepare(f.agent, false, 1_030_000, 'newer') : null;
    await published.retire(false);
    const request = await requestFile(f.directory);
    if (next) {
      const prepared = await next.ready;
      assert.ok(request.parsed.kind === 'prepared', 'the newer preparation is not retired');
      assert.equal(request.parsed.request.preparation, prepared.preparation);
    } else {
      assert.deepEqual(request.written, { id: 'published', preparation: landed.request.preparation, status: 'settled' });
    }
  }
});

// Which launch is running. Paseo opens a session, and so prepares a launch,
// for opens it never launches: a comparison after a plugin restart, a failed
// launch, or a reopen it deferred. The newest launch therefore names what this
// instance last prepared, and the launch it was opened over stays the running
// one until the newest has written.

// The observer build of v1.2.2: still readable, but not this release's, so a
// launch with it is never reused and the next open prepares a new launch, as
// after a plugin update.
const OLDER_BUILD = '61b60834478e92325dc73fdb2b9235805997f990fe5ab8664bfef7ccc8f06d61';
// The plugin updated: the conversation's newest launch runs the older build,
// and the session opens once more. Returns the new launch's directory.
async function openAfterUpdate(f: Awaited<ReturnType<typeof fixture>>, build = OLDER_BUILD) {
  await writeFile(join(f.parent, 'current.json'), JSON.stringify({ ...await readManifest(f.parent), build }));
  f.advance(1_000);
  const { request: opened } = await setUp(f.observer, f.request);
  return join(f.parent, launchOf(opened.env));
}

test('a session still running any released observer is read while its newer launch waits for the reopen', async (t) => {
  for (const build of READABLE_BUILDS.filter(build => build !== observerAsset.version)) {
    const f = await fixture(cleanupScope(t));
    await openAfterUpdate(f, build);
    assert.equal((await factsOf(f.observer)).launch, f.manifest.launchId, build);
  }
});

test('a newer launch Paseo has not started yet reads the live launch it was opened over', async (t) => {
  const f = await fixture(cleanupScope(t));
  const newer = await openAfterUpdate(f);
  const manifest = await manifestFile(f.parent);
  assert.equal(manifest.parsed.launchId, basename(newer));
  assert.deepEqual(manifest.written.previous, { launchId: f.manifest.launchId, build: OLDER_BUILD });
  assert.equal(manifest.parsed.preparedOver, null, 'a new launch is published over no generation');
  assert.equal((await factsOf(f.observer)).launch, f.manifest.launchId);
  assert.equal(await ready(f.observer, f.agent, 1_060_000), null, 'its state is the conversation\'s');
  // One clock reading decides each read.
  let clockReads = 0;
  await createObserver({ intake: f.intake, home: f.home, now: () => { clockReads++; return f.now(); }, ...diskOf(systemFiles) }).read('a');
  assert.equal(clockReads, 1);
  // A request goes to the launch that is running.
  const operation = await f.observer.prepare(f.agent, false, 1_030_000, 'running-op').ready;
  assert.equal(operation.directory, f.directory);
  assert.equal(operation.launchId, f.manifest.launchId);
  // Startup recovery retires leftovers in both launches.
  await writeFile(join(newer, 'request.json'), leftoverRequest('newer-op', 'newer-preparation'));
  const offered: { id: string }[] = [];
  await createObserver({ intake: f.intake, home: f.home, now: f.now, ...diskOf(systemFiles) })
    .recoverPrepared(request => { offered.push(request); return { sent: false }; });
  assert.deepEqual(offered.sort((left, right) => left.id.localeCompare(right.id)),
    [{ id: 'newer-op', preparation: 'newer-preparation' }, { id: 'running-op', preparation: operation.preparation }]);
  assert.equal((await readRequest(f.directory)).kind, 'settled');
  assert.equal((await readRequest(newer)).kind, 'settled');
  // An earlier launch that is not live leaves the newer one read as it is:
  // starting, until a turn completes after it was prepared.
  const preparedAt = 1_001_000;
  const before = { ...f.agent, revision: new Date(preparedAt - 1).toISOString() };
  const after = { ...f.agent, revision: new Date(preparedAt + 1).toISOString() };
  const placeholder = { kind: 'placeholder', preparedAt };
  for (const [name, ledger] of [['closed', { ...f.ledger, closed: true }],
    ['of another launch', { ...f.ledger, launchId: randomUUID() }]] as const) {
    await writeFile(join(f.directory, 'ledger.json'), JSON.stringify(ledger));
    assert.deepEqual(await f.observer.read('a'), placeholder, name);
    assert.equal((await ready(f.observer, before))?.reason, 'observer_starting', name);
    await assert.rejects(f.observer.prepare(before, false, 1_100_000).ready,
      sameAs(anInstanceOf(ObserverStarting, { path: newer })), `${name}: the newer launch is the one starting`);
    assert.equal((await ready(f.observer, after))?.reason, 'observer_missing', name);
  }
  await rm(join(f.directory, 'ledger.json'));
  assert.deepEqual(await f.observer.read('a'), placeholder, 'an earlier launch without a ledger');
  // A torn earlier ledger is waited for; a malformed one is a fault.
  await writeFile(join(f.directory, 'ledger.json'), '{"version":1,');
  assert.deepEqual(await f.observer.read('a'), { kind: 'torn', directory: f.directory });
  await writeFile(join(f.directory, 'ledger.json'), 'null');
  assertSame(await f.observer.read('a').then(() => null, (error: unknown) => error),
    anInstanceOf(ObserverFileFault, { path: join(f.directory, 'ledger.json'), cause: anInstanceOf(z.ZodError) }));
  await f.save();
  f.advance(60_001);
  assert.deepEqual(await f.observer.read('a'), { ...placeholder }, 'an earlier launch whose heartbeat stopped');
  // Once the newer launch has written, it alone is read, even when it has
  // ended and the earlier one is live again.
  const newerLedger = { ...f.ledger, launchId: basename(newer), generation: 'newer-generation', updatedAt: f.now() };
  await writeFile(join(newer, 'ledger.json'), JSON.stringify(newerLedger));
  assert.equal((await factsOf(f.observer)).launch, basename(newer), 'the newer launch is read once it has written');
  f.ledger.updatedAt = f.now(); await f.save();
  await writeFile(join(newer, 'ledger.json'), JSON.stringify({ ...newerLedger, closed: true }));
  assert.equal(await kindOf(f.observer), 'none');
});

test('a new launch remembers the last launch that ran before it, until it has run itself', async (t) => {
  const f = await fixture(cleanupScope(t));
  const ran = { launchId: f.manifest.launchId, build: OLDER_BUILD };
  await openAfterUpdate(f);
  assert.deepEqual((await manifestFile(f.parent)).written.previous, ran);
  // The second launch never ran, so the third is opened over the first.
  await openAfterUpdate(f);
  const carried = await manifestFile(f.parent);
  assert.deepEqual(carried.written.previous, ran, 'carried over a launch that never ran');
  assert.equal((await f.observer.read('a')).kind, 'live', 'and the first launch is still read');
  const third = carried.parsed.launchId;
  await writeFile(join(f.parent, third, 'ledger.json'), JSON.stringify({ ...f.ledger, launchId: third }));
  await openAfterUpdate(f);
  const replaced = await manifestFile(f.parent);
  assert.deepEqual(replaced.written.previous, { launchId: third, build: OLDER_BUILD }, 'a launch that has written replaces it');
  // A newest launch whose ledger is gone never ran either.
  await rm(join(f.parent, replaced.parsed.launchId, 'ledger.json'));
  await openAfterUpdate(f);
  assert.deepEqual((await manifestFile(f.parent)).written.previous, { launchId: third, build: OLDER_BUILD });
  // A conversation's first launch is opened over nothing.
  const { request: opened } = await setUp(f.observer, { ...f.request, agentId: 'b' });
  const first = await readManifest(dirname(dirname(pluginDirectory(opened.env))));
  assert.equal('previous' in first, false);
  assert.equal(first.preparedOver, null);
});

test('a launch opened over another is read by each launch\'s own build', async (t) => {
  const f = await fixture(cleanupScope(t));
  const newest = randomUUID();
  await mkdir(join(f.parent, newest));
  const publish = (manifest: object) => writeFile(join(f.parent, 'current.json'), JSON.stringify({
    launchId: newest, build: 'unknown-build', preparedAt: 1_000_000,
    previous: { launchId: f.manifest.launchId, build: observerAsset.version }, ...manifest }));
  const newestLedger = (text: string) => writeFile(join(f.parent, newest, 'ledger.json'), text);
  // A newest launch of a build this release cannot read, which has not written:
  // the compatible earlier launch is running.
  await publish({});
  await newestLedger('{}');
  assert.equal((await factsOf(f.observer)).launch, f.manifest.launchId);
  // Once that earlier launch has ended, there is no observer to read.
  f.ledger.closed = true; await f.save();
  assert.equal(await kindOf(f.observer), 'none', 'not a placeholder of a build this release cannot read');
  // A newest launch of another build that has written is never read with this
  // release's ledger format, so it is absence, not a fault.
  f.ledger.closed = false; await f.save();
  await newestLedger(JSON.stringify({ version: 2, format: 'future' }));
  assert.equal(await kindOf(f.observer), 'none');
  // A newest launch of this build defers only to an earlier launch it can read.
  await newestLedger('{}');
  await publish({ build: observerAsset.version, previous: { launchId: f.manifest.launchId, build: 'unknown-build' } });
  assert.deepEqual(await f.observer.read('a'), { kind: 'placeholder', preparedAt: 1_000_000 });
  await assert.rejects(f.observer.prepare(f.agent, false, 1_030_000).ready,
    sameAs(anInstanceOf(ObserverStarting, { path: join(f.parent, newest) })), 'and it is the newest launch that is starting');
  // The earlier launch is named by its launch ID.
  await publish({ previous: { launchId: 'not-a-launch', build: observerAsset.version } });
  assertSame(await f.observer.read('a').then(() => null, (error: unknown) => error),
    anInstanceOf(ObserverFileFault, { path: join(f.parent, 'current.json'), cause: anInstanceOf(z.ZodError) }));
});

test('a launch prepared again after its process ended reads as starting until a new process writes there', async (t) => {
  const f = await fixture(cleanupScope(t));
  const publish = (manifest: object) => writeFile(join(f.parent, 'current.json'), JSON.stringify({
    launchId: f.manifest.launchId, build: observerAsset.version, preparedAt: 1_005_000, preparedOver: 'generation-1', ...manifest }));
  const before = { ...f.agent, revision: new Date(1_005_000 - 1).toISOString() };
  const after = { ...f.agent, revision: new Date(1_005_000 + 1).toISOString() };
  // The open prepared the launch again over generation-1, which has since closed.
  await publish({});
  f.ledger.closed = true; await f.save();
  f.advance(10_000);
  assert.deepEqual(await f.observer.read('a'), { kind: 'placeholder', preparedAt: 1_005_000 });
  assert.equal((await ready(f.observer, before))?.reason, 'observer_starting');
  await assert.rejects(f.observer.prepare(before, false, 1_100_000).ready,
    sameAs(anInstanceOf(ObserverStarting, { path: f.directory })));
  assert.equal((await ready(f.observer, after))?.reason, 'observer_missing', 'no process wrote through a completed turn');
  assert.equal((await ready(createObserver({ intake: f.intake, home: f.home, now: f.now, ...diskOf(systemFiles) }), before))?.reason, 'observer_starting',
    'a restarted plugin reads the same');
  // A generation the preparation was not published over, or no recorded
  // generation, is an observer that ended: absence, as before.
  f.ledger.generation = 'generation-2'; await f.save();
  assert.equal(await kindOf(f.observer), 'none');
  f.ledger.generation = 'generation-1'; await f.save();
  for (const manifest of [{ preparedOver: null }, { preparedOver: undefined }]) {
    await publish(manifest);
    assert.equal(await kindOf(f.observer), 'none', JSON.stringify(manifest));
  }
  await publish({});
  await writeFile(join(f.directory, 'ledger.json'), JSON.stringify({ ...f.ledger, launchId: randomUUID() }));
  assert.equal(await kindOf(f.observer), 'none', 'a ledger of another launch');
  // The generation it was published over, still running, is read as it is; once
  // its heartbeat stops without closing, it is absence, as before.
  f.ledger.closed = false; f.ledger.updatedAt = f.now(); await f.save();
  assert.equal(await kindOf(f.observer), 'live');
  f.advance(60_001);
  assert.equal(await kindOf(f.observer), 'none');
});

test('pruning keeps the launch a newer one was opened over until the newer one has written', async (t) => {
  const f = await fixture(cleanupScope(t));
  const closedLaunch = async (id: string) => {
    await mkdir(join(f.parent, id), { recursive: true });
    await writeFile(join(f.parent, id, 'ledger.json'), JSON.stringify({ ...f.ledger, launchId: id, closed: true }));
  };
  const launches = async () => (await readdir(f.parent)).filter(name => !['current.json', 'receipts'].includes(name)).sort();
  // The running launch has closed, so it would be due for removal on its own.
  f.ledger.closed = true; await f.save();
  const newer = basename(await openAfterUpdate(f));
  await closedLaunch('other');
  await f.observer.pruneLaunches();
  assert.deepEqual(await launches(), [f.manifest.launchId, newer].sort(), 'both launches are kept, the other one goes');
  // Kept whatever either build is.
  await writeFile(join(f.parent, 'current.json'), JSON.stringify({ ...await readManifest(f.parent), build: 'unknown-build',
    previous: { launchId: f.manifest.launchId, build: 'unknown-build' } }));
  await f.observer.pruneLaunches();
  assert.deepEqual(await launches(), [f.manifest.launchId, newer].sort());
  // A newest ledger that cannot be read keeps the earlier launch, and its fault
  // is delivered while the folder's other launches are still judged.
  await writeFile(join(f.parent, newer, 'ledger.json'), 'null');
  await closedLaunch('another');
  const failure = await f.observer.pruneLaunches().then(() => null, (error: unknown) => error);
  assertSame(failuresOf(failure), [[`observer folder ${basename(f.parent)}`,
    anInstanceOf(ObserverFileFault, { path: join(f.parent, newer, 'ledger.json') })]]);
  assert.deepEqual(await launches(), [f.manifest.launchId, newer].sort());
  // Once the newest launch has written, in whatever format, the earlier one goes.
  await writeFile(join(f.parent, newer, 'ledger.json'), JSON.stringify({ version: 2, format: 'future' }));
  await f.observer.pruneLaunches();
  assert.deepEqual(await launches(), [newer]);
});

test('pruning a conversation opened over no earlier launch never reads its newest ledger', async (t) => {
  const f = await fixture(cleanupScope(t));
  await writeFile(join(f.directory, 'ledger.json'), 'null');
  await f.observer.pruneLaunches();
  assert.deepEqual((await readdir(f.parent)).sort(), ['current.json', f.manifest.launchId, 'receipts'].sort());
});

test('while Paseo has not started this instance\'s newer launch, the gateway sends nothing to the running one', async (t) => {
  const scope = cleanupScope(t);
  const f = await fixture(scope);
  const host = createGateway({ observer: f.observer, now: f.now, timers: fakeTimers(), answered: () => {} });
  scope.defer(() => host.stop());
  let sends = 0;
  const agent: GatewayAgent = { id: 'a', provider: 'claude', cwd: f.home, title: null, labels: {}, status: 'idle', activeTurn: null,
    pendingPermissions: [], lastUserMessageAt: f.agent.revision, persistence: { sessionId: 'native-a' } };
  const paseo = paseoHost({ config: { get: async () => ({ config: { providers: {} } }) },
    agents: { ref: () => ({ refresh: async () => ({ agent }), queue: emptyQueue, send: async () => { sends++; },
      timeline: { subscribe: () => ({ ready: Promise.resolve(), release: async () => {} }) } }) },
  });
  host.attach(paseo);
  const faults: unknown[] = [];
  const execution = executionOf({ id: 'pending', sendBy: f.now() + 10_000, dispatch: admitted,
    checkpoint: async () => {}, current: () => true, fault: error => { faults.push(error); },
    cleanupFault: error => { faults.push(error); } });
  // The plugin updated and this instance prepared a new launch, but Paseo kept
  // the running process.
  await openAfterUpdate(f);
  assert.equal((await host.gateway.refresh('a').result)?.resumeRequired, true);
  await assert.rejects(host.caller({ paseo }).compact('a', undefined, execution),
    sameAs(anInstanceOf(Refusal, { code: 'resume_required' })));
  assert.equal(sends, 0);
  assert.deepEqual(faults, []);
});

// Reusing the newest launch. An open whose newest launch carries this build
// and is intact hands Claude the same Mod path again, so Paseo 0.17 and later
// see an unchanged launch after a plugin restart and do not reopen the session.

test('an open of a conversation whose newest launch has this build reuses it and writes only the manifest', async (t) => {
  const f = await fixture(cleanupScope(t));
  const kept = ['mod/.claude-plugin/plugin.json', 'mod/hooks/hooks.json', 'mod/hooks/register.mjs', 'ledger.json', 'request.json']
    .map(name => join(f.directory, name));
  const contents = () => waitAll(kept.map(path => readFile(path, 'utf8')));
  // A request prepared in the running launch stays for the process that
  // follows, whose admission refuses it as a restarted query.
  const prepared = await f.observer.prepare(f.agent, false, 1_030_000).ready;
  const before = await contents();
  assert.equal(parseRequest(present(before[4], 'the request read before'), 'the request read before', 'prepared').request.preparation,
    prepared.preparation);
  f.advance(5_000);
  assert.deepEqual(await openSession(f.observer, f.request), { kind: 'opened', request: f.prepared, reuseFaults: [] },
    'the same request, so Paseo sees an unchanged launch');
  assert.deepEqual((await readdir(f.parent)).sort(), ['current.json', f.manifest.launchId, 'receipts'].sort());
  assert.deepEqual((await manifestFile(f.parent)).written, { launchId: f.manifest.launchId, build: observerAsset.version,
    preparedAt: 1_005_000, preparedOver: 'generation-1' });
  assert.deepEqual(await contents(), before, 'nothing but the manifest is written');
  assert.equal((await factsOf(f.observer)).activityKey, `${f.manifest.launchId}:generation-1:1`, 'the running process is still read');
  // A restarted plugin owns the launch once it has opened the session.
  const next = createObserver({ intake: f.intake, home: f.home, now: f.now, ...diskOf(systemFiles) });
  assert.equal(next.startedHere('a', f.manifest.launchId), false);
  assert.deepEqual(await openSession(next, f.request), { kind: 'opened', request: f.prepared, reuseFaults: [] });
  assert.equal(next.startedHere('a', f.manifest.launchId), true);
  // A reopen closes the process after the open: the launch reads as starting
  // until the new process writes there, a new generation.
  f.ledger.closed = true; await f.save();
  assert.equal((await ready(f.observer, { ...f.agent, revision: new Date(1_005_000 - 1).toISOString() }))?.reason,
    'observer_starting');
  f.ledger.closed = false; f.ledger.generation = 'generation-2'; f.ledger.updatedAt = f.now(); await f.save();
  assert.equal((await factsOf(f.observer)).activityKey, `${f.manifest.launchId}:generation-2:1`);
  // A process that stops without closing has crashed: absence, as before.
  f.advance(60_001);
  assert.equal(await kindOf(f.observer), 'none');
});

test('a newest launch that ended or never ran is reused too, and remembers the earlier launch only until it runs', async (t) => {
  const f = await fixture(cleanupScope(t));
  const newer = await openAfterUpdate(f);
  const ran = { launchId: f.manifest.launchId, build: OLDER_BUILD };
  // The newer launch has not run: reusing it keeps the earlier launch.
  f.advance(1_000);
  const reopened = await setUp(f.observer, f.request);
  assert.equal(launchOf(reopened.request.env), basename(newer));
  assert.deepEqual(reopened.reuseFaults, []);
  assert.deepEqual((await manifestFile(f.parent)).written, { launchId: basename(newer), build: observerAsset.version,
    preparedAt: 1_002_000, previous: ran, preparedOver: null });
  assert.equal((await factsOf(f.observer)).launch, f.manifest.launchId, 'the earlier launch is still the running one');
  // Once it has written, reusing it forgets the earlier launch.
  const ledger = { ...f.ledger, launchId: basename(newer), generation: 'newer-generation', updatedAt: f.now() };
  await writeFile(join(newer, 'ledger.json'), JSON.stringify(ledger));
  await setUp(f.observer, f.request);
  assert.deepEqual((await manifestFile(f.parent)).written, { launchId: basename(newer), build: observerAsset.version,
    preparedAt: 1_002_000, preparedOver: 'newer-generation' });
});

// The parts of a launch Claude loads or the observer writes, relative to its folder.
const LAUNCH_PARTS = ['', 'mod', 'mod/.claude-plugin', 'mod/hooks', 'mod/.claude-plugin/plugin.json',
  'mod/hooks/hooks.json', 'mod/hooks/register.mjs', 'ledger.json', 'request.json'];

test('a newest launch with a missing part is not reused, and nothing is reported', async (t) => {
  for (const part of LAUNCH_PARTS) {
    const f = await fixture(cleanupScope(t));
    await rm(join(f.directory, part), { recursive: true });
    const opened = await setUp(f.observer, f.request);
    assert.notEqual(launchOf(opened.request.env), f.manifest.launchId, part || 'the launch folder');
    assert.deepEqual(opened.reuseFaults, [], part || 'the launch folder');
    // A launch whose ledger is gone never ran, so nothing is remembered.
    const ranBefore = part !== '' && part !== 'ledger.json';
    assert.deepEqual((await manifestFile(f.parent)).written.previous,
      ranBefore ? { launchId: f.manifest.launchId, build: observerAsset.version } : undefined, part || 'the launch folder');
  }
});

test('a newest launch with a linked part is not reused, and the link is reported once', async (t) => {
  for (const part of LAUNCH_PARTS) {
    const f = await fixture(cleanupScope(t));
    const path = join(f.directory, part);
    const directory = !/\.(json|mjs)$/.test(part);
    await rename(path, `${path}.target`);
    await symlink(`${path}.target`, path, directory ? process.platform === 'win32' ? 'junction' : 'dir' : 'file');
    const opened = await setUp(f.observer, f.request);
    const name = part || 'the launch folder';
    assert.notEqual(launchOf(opened.request.env), f.manifest.launchId, name);
    assertSame(opened.reuseFaults, [anInstanceOf(ObserverFileFault, { path })], name);
    // The linked launch may have run, so the new one is opened over it.
    assert.deepEqual((await manifestFile(f.parent)).written.previous,
      { launchId: f.manifest.launchId, build: observerAsset.version }, name);
  }
});

test('a newest launch with a part of the wrong kind is not reused, and only that part is reported', async (t) => {
  for (const part of LAUNCH_PARTS) {
    const f = await fixture(cleanupScope(t));
    const path = join(f.directory, part);
    await rm(path, { recursive: true });
    // A folder becomes a file and a file a folder; nothing below it is a second fault.
    if (/\.(json|mjs)$/.test(part)) await mkdir(path);
    else await writeFile(path, '{}');
    const opened = await setUp(f.observer, f.request);
    const name = part || 'the launch folder';
    assert.notEqual(launchOf(opened.request.env), f.manifest.launchId, name);
    assertSame(opened.reuseFaults, [anInstanceOf(ObserverFileFault, { path })], name);
    // The broken launch may have run, so the new one is opened over it.
    assert.deepEqual((await manifestFile(f.parent)).written.previous,
      { launchId: f.manifest.launchId, build: observerAsset.version }, name);
  }
});

test('a never-run newest launch with a broken part keeps remembering the launch that last ran', async (t) => {
  for (const part of LAUNCH_PARTS.filter(part => part !== '' && part !== 'ledger.json')) {
    const f = await fixture(cleanupScope(t));
    const newer = await openAfterUpdate(f);
    const path = join(newer, part);
    await rm(path, { recursive: true });
    if (/\.(json|mjs)$/.test(part)) await mkdir(path);
    else await writeFile(path, '{}');
    const opened = await setUp(f.observer, f.request);
    assertSame(opened.reuseFaults, [anInstanceOf(ObserverFileFault, { path })], part);
    // Its ledger still says it never ran, so the launch it was opened over is carried.
    assert.deepEqual((await manifestFile(f.parent)).written.previous, { launchId: f.manifest.launchId, build: OLDER_BUILD }, part);
    assert.equal((await factsOf(f.observer)).launch, f.manifest.launchId, `${part}: the running launch is still read`);
  }
});

test('a newest launch whose folder cannot be searched is one fault, the same one reading it reports later', { skip: unreadable }, async (t) => {
  const scope = cleanupScope(t);
  const f = await fixture(scope);
  await chmod(f.directory, 0o600);
  scope.defer(() => chmod(f.directory, 0o700));
  const ledger = join(f.directory, 'ledger.json');
  const opened = await setUp(f.observer, f.request);
  assertSame(opened.reuseFaults, [anInstanceOf(ObserverFileFault, { path: ledger })]);
  assert.deepEqual((await manifestFile(f.parent)).written.previous, { launchId: f.manifest.launchId, build: observerAsset.version });
  assertSame(await f.observer.read('a').then(() => null, (error: unknown) => error),
    anInstanceOf(ObserverFileFault, { path: ledger }));
});

test('an unreadable manifest is reported with the open, which still sets up a new launch', async (t) => {
  const f = await fixture(cleanupScope(t));
  await writeFile(join(f.parent, 'current.json'), '{"launchId":');
  const opened = await setUp(f.observer, f.request);
  assert.notEqual(launchOf(opened.request.env), f.manifest.launchId);
  assertSame(opened.reuseFaults, [anInstanceOf(ObserverFileFault, { path: join(f.parent, 'current.json'), cause: anInstanceOf(SyntaxError) })]);
  const manifest = await readManifest(f.parent);
  assert.equal(manifest.launchId, launchOf(opened.request.env));
  assert.equal('previous' in manifest, false);
  assert.equal(await kindOf(f.observer), 'placeholder');
});

test('a manifest that cannot be read or replaced is one failure, and the open fails', async (t) => {
  const f = await fixture(cleanupScope(t));
  const manifestPath = join(f.parent, 'current.json');
  await rm(manifestPath);
  await mkdir(manifestPath);
  // The write's own error, whose code (EISDIR or EPERM) depends on the
  // platform, and the fault reading the manifest, met on the way, once each.
  assertSame(await openSession(f.observer, f.request), { kind: 'failed',
    error: anInstanceOf(Error, { syscall: 'rename', dest: manifestPath }),
    reuseFaults: [anInstanceOf(ObserverFileFault, { path: manifestPath })] });
  assert.equal(await kindOf(f.observer), 'setup');
});

test('a linked observer, conversation or receipt folder fails the open before anything is created through it', async (t) => {
  for (const shared of ['observers', 'conversation', 'receipts'] as const) {
    const f = await fixture(cleanupScope(t));
    const path = shared === 'observers' ? dirname(f.parent) : shared === 'conversation' ? f.parent : join(f.parent, 'receipts');
    await rename(path, `${path}.target`);
    await symlink(`${path}.target`, path, process.platform === 'win32' ? 'junction' : 'dir');
    const before = await readdir(`${path}.target`);
    assertSame(await openSession(f.observer, { ...f.request, agentId: shared === 'observers' ? 'b' : 'a' }),
      { kind: 'failed', error: anInstanceOf(ObserverFileFault, { path, code: 'not_a_directory' }), reuseFaults: [] }, shared);
    assert.deepEqual(await readdir(`${path}.target`), before, `nothing was created through the linked ${shared} folder`);
  }
});

// Reuse needs a request that parses, and a newest ledger of this launch that
// says what its observer checked (design 2.4 "Reuse").

test('a newest launch whose request cannot be read is not reused, and the parser\'s cause is reported once', async (t) => {
  const cases = [
    ['bad JSON', '{ torn', anInstanceOf(SyntaxError)],
    ['a prepared request missing a field', JSON.stringify({ id: 'operation', status: 'prepared' }),
      anInstanceOf(InvalidObserverRequest, { field: 'launchId' })],
  ] as const;
  for (const [name, text, cause] of cases) {
    const f = await fixture(cleanupScope(t));
    await writeFile(join(f.directory, 'request.json'), text);
    const opened = await setUp(f.observer, f.request);
    assert.notEqual(launchOf(opened.request.env), f.manifest.launchId, name);
    assertSame(opened.reuseFaults, [anInstanceOf(ObserverFileFault, { path: join(f.directory, 'request.json'), cause })], name);
  }
});

test('a newest launch whose request is in any state the parser reads is reused', async (t) => {
  const records = ['{}', leftoverRequest('operation', 'preparation'),
    ...['settled', 'cancelled', 'future-state'].map(status => JSON.stringify({ id: 'operation', status }))];
  for (const record of records) {
    const f = await fixture(cleanupScope(t));
    await writeFile(join(f.directory, 'request.json'), record);
    const opened = await setUp(f.observer, f.request);
    assert.equal(launchOf(opened.request.env), f.manifest.launchId, record);
    assert.deepEqual(opened.reuseFaults, [], record);
  }
});

test('a newest ledger that cannot say what its observer checked, that this build cannot read, or is another launch\'s or torn, is not reused', async (t) => {
  const cases = [
    ['checked state unknown', (ledger: object) => JSON.stringify({ ...ledger, checkedUnknown: true })],
    ['an invalid checked preparation', (ledger: object) => JSON.stringify({ ...ledger, checkedPreparation: 5 })],
    ['no checked preparation', (ledger: object) => JSON.stringify({ ...ledger, checkedPreparation: undefined })],
    ['another launch\'s', (ledger: object) => JSON.stringify({ ...ledger, launchId: randomUUID() })],
    ['torn', () => '{"version":1,'],
  ] as const;
  for (const [name, text] of cases) {
    const f = await fixture(cleanupScope(t));
    await writeFile(join(f.directory, 'ledger.json'), text(f.ledger));
    const opened = await setUp(f.observer, f.request);
    assert.notEqual(launchOf(opened.request.env), f.manifest.launchId, name);
    assert.deepEqual(opened.reuseFaults, [], `${name}: nothing is reported`);
    assert.deepEqual((await manifestFile(f.parent)).written.previous,
      { launchId: f.manifest.launchId, build: observerAsset.version }, `${name}: the launch may have run`);
  }
  // A ledger this build's reader refuses is a fault, reported once, though its
  // checked state is valid: the launch would only read as broken.
  for (const [name, fields] of [['a revision that is not a count', { revision: 'one' }],
    ['no active turns', { activeTurns: undefined }], ['a generation that is not a string', { generation: 5 }]] as const) {
    const f = await fixture(cleanupScope(t));
    const ledger = join(f.directory, 'ledger.json');
    await writeFile(ledger, JSON.stringify({ ...f.ledger, ...fields, checkedPreparation: 'preparation-1', checkedUnknown: false }));
    const opened = await setUp(f.observer, f.request);
    assert.notEqual(launchOf(opened.request.env), f.manifest.launchId, name);
    assertSame(opened.reuseFaults, [anInstanceOf(ObserverFileFault, { path: ledger, cause: anInstanceOf(z.ZodError) })], name);
  }
  // What a ledger says it checked, known and valid, is reused.
  const f = await fixture(cleanupScope(t));
  await writeFile(join(f.directory, 'ledger.json'),
    JSON.stringify({ ...f.ledger, checkedPreparation: 'preparation-1', checkedUnknown: false }));
  assert.equal(launchOf((await setUp(f.observer, f.request)).request.env), f.manifest.launchId);
});

// Ownership is per launch (design 2.4 "Launch ownership").

test('a request this instance issued in each of a conversation\'s launches stays its own', async (t) => {
  const f = await fixture(cleanupScope(t));
  const first = await f.observer.prepare(f.agent, false, 1_030_000, 'first').ready;
  // The running launch cannot say what it checked, so the next open publishes
  // a new launch over it, and the new launch runs.
  await writeFile(join(f.directory, 'ledger.json'), JSON.stringify({ ...f.ledger, checkedUnknown: true }));
  const newer = pluginDirectory((await setUp(f.observer, f.request)).request.env).split(/[\\/]mod$/)[0];
  assert.notEqual(newer, f.directory);
  await writeFile(join(newer, 'ledger.json'),
    JSON.stringify({ ...f.ledger, launchId: basename(newer), generation: 'generation-2', updatedAt: f.now() }));
  const second = await f.observer.prepare(f.agent, false, 1_030_000, 'second').ready;
  assert.equal(second.directory, newer);
  await f.observer.recoverPrepared(() => assert.fail('a request this instance issued is not a leftover'));
  assert.deepEqual([(await readRequest(f.directory, 'prepared')).request.preparation,
    (await readRequest(newer, 'prepared')).request.preparation],
    [first.preparation, second.preparation], 'both stay prepared');
});

// Every ledger read hands the ledger's diagnostics to the Mod fault intake as
// soon as the ledger decodes (design 2.4 "Ledger decode and the intake").

const modFault = (id: string, fields: Partial<ModFault> = {}): ModFault => ({ id, generation: 'generation-1',
  at: 1_000_000, stage: 'request.read', kind: 'rejected', message: 'EACCES: permission denied', ...fields });

test('a ledger read hands its faults to the intake, which reports each once under the conversation', async (t) => {
  const f = await fixture(cleanupScope(t));
  Object.assign(f.ledger, { faults: [modFault('fault-1')] });
  await f.save();
  await factsOf(f.observer);
  await factsOf(f.observer);
  // A ledger read after it went stale still hands over what it carries.
  Object.assign(f.ledger, { faults: [modFault('fault-1'), modFault('fault-2')], faultsDropped: 3,
    faultsDroppedSince: 'generation-1' });
  await f.save();
  f.advance(60_001);
  assert.equal(await kindOf(f.observer), 'none');
  const launchId = f.manifest.launchId;
  f.reporter.assertReports([
    { subject: 'conversation a', error: anInstanceOf(ObserverModFault, { launchId, faultId: 'fault-1' }) },
    { subject: 'conversation a', error: anInstanceOf(ObserverModFault, { launchId, faultId: 'fault-2' }) },
    { subject: 'conversation a', error: anInstanceOf(ObserverModFaultsDropped,
      { launchId, since: 'generation-1', increase: 3, total: 3 }) },
  ]);
});

test('an invalid fault list never makes a ledger a fault, and a ledger whose core fails still hands over its faults', async (t) => {
  const f = await fixture(cleanupScope(t));
  Object.assign(f.ledger, { faults: 'broken' });
  await f.save();
  await factsOf(f.observer);
  await factsOf(f.observer);
  Object.assign(f.ledger, { faults: [modFault('fault-1')], revision: -1 });
  await f.save();
  assertSame(await f.observer.read('a').then(() => null, (error: unknown) => error),
    anInstanceOf(ObserverFileFault, { path: join(f.directory, 'ledger.json'), cause: anInstanceOf(z.ZodError) }));
  const launchId = f.manifest.launchId;
  f.reporter.assertReports([
    { subject: 'conversation a', error: anInstanceOf(ObserverFaultRecordInvalid, { launchId }) },
    { subject: 'conversation a', error: anInstanceOf(ObserverModFault, { launchId, faultId: 'fault-1' }) },
  ]);
});

test('pruning reads a launch under its observer folder, and the intake forgets a launch pruning removed', async (t) => {
  const f = await fixture(cleanupScope(t));
  const ended = f.manifest.launchId;
  // The running launch ends with a fault recorded and cannot say what it
  // checked, so the next open publishes a new launch over it, which runs.
  await writeFile(join(f.directory, 'ledger.json'),
    JSON.stringify({ ...f.ledger, closed: true, checkedUnknown: true, faults: [modFault('fault-1')] }));
  const newer = pluginDirectory((await setUp(f.observer, f.request)).request.env).split(/[\\/]mod$/)[0];
  await writeFile(join(newer, 'ledger.json'),
    JSON.stringify({ ...f.ledger, launchId: basename(newer), generation: 'generation-2', updatedAt: f.now() }));
  // Another instance, which never opened this conversation, prunes.
  const forgotten: string[] = [];
  const intake = createModFaultIntake({ reporter: f.reporter });
  const next = createObserver({ home: f.home, now: f.now, ...diskOf(systemFiles),
    intake: { take: intake.take, forget(launchId) { forgotten.push(launchId); intake.forget(launchId); } } });
  await next.pruneLaunches();
  assert.deepEqual((await readdir(f.parent)).sort(), ['current.json', basename(newer), 'receipts'].sort());
  assert.deepEqual(forgotten, [ended]);
  f.reporter.assertReports([
    { subject: 'conversation a', error: anInstanceOf(ObserverModFault, { launchId: ended, faultId: 'fault-1' }) },
    { subject: `observer folder ${basename(f.parent)}`,
      error: anInstanceOf(ObserverModFault, { launchId: ended, faultId: 'fault-1' }) },
  ], 'the opening instance reported it when it read the ended launch; the pruning one under the folder');
});

// Opens (design 2.4, table S). An interactive open begins synchronously, which
// revokes the conversation's authorization; only the newest open's own
// publication or reuse grants it again.

test('S1: an open revokes the conversation\'s authorization at once, before any file is read', async (t) => {
  const f = await fixture(cleanupScope(t));
  const { request: other } = await setUp(f.observer, { ...f.request, agentId: 'b' });
  assert.equal(f.observer.startedHere('a', f.manifest.launchId), true);
  f.observer.beginInteractiveOpen(f.request);
  assert.equal(f.observer.startedHere('a', f.manifest.launchId), false);
  assert.equal(f.observer.startedHere('b', launchOf(other.env)), true, 'another conversation keeps its own');
});

test('S2 and S3: a failed config read records a setup failure only for the newest open', async (t) => {
  const f = await fixture(cleanupScope(t));
  const older = f.observer.beginInteractiveOpen(f.request);
  const newer = f.observer.beginInteractiveOpen(f.request);
  older.configUnavailable();
  assert.equal(await kindOf(f.observer), 'live', 'S3: an open a newer one followed records nothing');
  newer.configUnavailable();
  assert.equal(await kindOf(f.observer), 'setup', 'S2');
});

test('S4: an open a newer one followed does nothing once its turn comes', async (t) => {
  const f = await fixture(cleanupScope(t));
  const manifest = await readFile(join(f.parent, 'current.json'), 'utf8');
  // Each open answers for its own request.
  const request = { ...f.request, labels: { open: 'older' } };
  const older = f.observer.beginInteractiveOpen(request);
  f.observer.beginInteractiveOpen({ ...f.request, labels: { open: 'newer' } });
  assert.deepEqual(await older.prepare(true), { kind: 'superseded', request, reuseFaults: [], failed: false });
  assert.equal(await readFile(join(f.parent, 'current.json'), 'utf8'), manifest, 'nothing was published');
});

test('an open ends for the conversation its request then names, and only as that one\'s newest open', async (t) => {
  const f = await fixture(cleanupScope(t));
  const manifest = await readFile(join(f.parent, 'current.json'), 'utf8');
  const [preparing, failing] = [{ ...f.request, agentId: 'b' }, { ...f.request, agentId: 'c' }];
  const opens = [f.observer.beginInteractiveOpen(preparing), f.observer.beginInteractiveOpen(failing)] as const;
  f.observer.beginInteractiveOpen(f.request);
  preparing.agentId = failing.agentId = 'a';
  assert.deepEqual(await opens[0].prepare(true), { kind: 'superseded', request: preparing, reuseFaults: [], failed: false });
  opens[1].configUnavailable();
  assert.equal(await readFile(join(f.parent, 'current.json'), 'utf8'), manifest, 'nothing was published');
  assert.equal(f.observer.startedHere('a', f.manifest.launchId), false);
  assert.equal(await kindOf(f.observer), 'live', 'no setup failure is recorded');
  assert.notEqual(await kindOf(f.observer, 'c'), 'setup', 'nor for the conversation it began as');
});

test('S5: an ineligible newest open installs nothing, leaves the session unauthorized and clears a setup failure', async (t) => {
  const f = await fixture(cleanupScope(t));
  const manifest = await readFile(join(f.parent, 'current.json'), 'utf8');
  f.observer.beginInteractiveOpen(f.request).configUnavailable();
  assert.deepEqual(await openSession(f.observer, f.request, false), { kind: 'opened', request: f.request, reuseFaults: [] });
  assert.equal(await kindOf(f.observer), 'live', 'the setup failure is cleared');
  assert.equal(f.observer.startedHere('a', f.manifest.launchId), false);
  assert.equal(await readFile(join(f.parent, 'current.json'), 'utf8'), manifest);
});

test('S6: the newest open authorizes the launch it reused or published and clears a setup failure', async (t) => {
  const f = await fixture(cleanupScope(t));
  f.observer.beginInteractiveOpen(f.request).configUnavailable();
  const reused = await setUp(f.observer, f.request);
  assert.equal(launchOf(reused.request.env), f.manifest.launchId);
  assert.equal(f.observer.startedHere('a', f.manifest.launchId), true);
  assert.equal(await kindOf(f.observer), 'live');
  // A launch that cannot say what it checked is replaced, and the new one is authorized.
  await writeFile(join(f.directory, 'ledger.json'), JSON.stringify({ ...f.ledger, checkedUnknown: true }));
  const published = launchOf((await setUp(f.observer, f.request)).request.env);
  assert.notEqual(published, f.manifest.launchId);
  assert.deepEqual([f.observer.startedHere('a', published), f.observer.startedHere('a', f.manifest.launchId)], [true, false]);
});

test('S7: an open a newer one followed while it published leaves the authorization to the newer open', async (t) => {
  const scope = cleanupScope(t);
  const { files, holdRename } = heldFiles(scope);
  const f = await fixture(scope, files);
  const manifestPath = join(f.parent, 'current.json');
  const held = holdRename(manifestPath);
  const earlier = openSession(f.observer, f.request);
  await held.reached;
  const newer = f.observer.beginInteractiveOpen(f.request);
  held.release();
  assert.deepEqual(await earlier, { kind: 'superseded', request: f.request, reuseFaults: [], failed: false });
  assert.equal(f.observer.startedHere('a', f.manifest.launchId), false, 'the reused launch is not authorized');
  // The newer open then fails: the session stays unauthorized and shows it.
  newer.configUnavailable();
  assert.equal(await kindOf(f.observer), 'setup');
});

test('S8: a manifest that lands but whose temporary file cannot be removed fails the open, which stays unauthorized', async (t) => {
  const cleanup = new Error('EACCES: rm');
  let failNext = false;
  const files: Files = { ...systemFiles,
    rm: async (path, options) => {
      if (failNext) { failNext = false; throw cleanup; }
      return rm(path, options);
    } };
  const f = await fixture(cleanupScope(t), files);
  failNext = true;
  assertSame(await openSession(f.observer, f.request), { kind: 'failed', error: cleanup, reuseFaults: [] });
  assert.equal(f.observer.startedHere('a', f.manifest.launchId), false);
  assert.equal(await kindOf(f.observer), 'setup');
});

test('S9: the setup failure of an open a newer one followed is returned, not recorded', async (t) => {
  const scope = cleanupScope(t);
  const { files, holdWrite } = heldFiles(scope);
  const f = await fixture(scope, files);
  // A manifest that cannot be read or replaced: the open meets a reuse fault,
  // sets up a new launch, and its publication then fails.
  const manifestPath = join(f.parent, 'current.json');
  await rm(manifestPath);
  await mkdir(manifestPath);
  const held = holdWrite(manifestPath);
  const earlier = openSession(f.observer, f.request);
  await held.reached;
  f.observer.beginInteractiveOpen(f.request);
  held.release();
  assertSame(await earlier, { kind: 'superseded', request: f.request,
    reuseFaults: [anInstanceOf(ObserverFileFault, { path: manifestPath })],
    failed: true, error: anInstanceOf(Error, { syscall: 'rename', dest: manifestPath }) });
  assertSame(await f.observer.read('a').then(() => null, (error: unknown) => error),
    anInstanceOf(ObserverFileFault, { path: manifestPath }), 'not the setup failure');
});

test('S10: the plugin\'s stop ends an open with nothing more', async (t) => {
  const f = await fixture(cleanupScope(t));
  const manifest = await readFile(join(f.parent, 'current.json'), 'utf8');
  f.close();
  assert.deepEqual(await openSession(f.observer, f.request), { kind: 'stopped', reuseFaults: [] });
  assert.equal(await readFile(join(f.parent, 'current.json'), 'utf8'), manifest);
  assert.equal(await kindOf(f.observer), 'live', 'a stop is not a session whose observer failed to set up');
});

// A send whose dispatch marker is being saved when the session is opened again
// is never sent unless the newest open authorized its launch (issue test seam 6).

test('a send whose marker is held across a reopen that fails, is ineligible or is superseded is never sent and ends unknown', async (t) => {
  const reopens: [string, (f: Awaited<ReturnType<typeof fixture>>) => Promise<unknown>][] = [
    ['the config read fails', async f => { f.observer.beginInteractiveOpen(f.request).configUnavailable(); }],
    ['the setup fails', async f => {
      await rm(join(f.parent, 'receipts'), { recursive: true });
      await writeFile(join(f.parent, 'receipts'), 'not a folder');
      assert.equal((await openSession(f.observer, f.request)).kind, 'failed');
    }],
    ['the session is not eligible', async f => { await openSession(f.observer, f.request, false); }],
    ['a newer open is still pending', async f => {
      const older = f.observer.beginInteractiveOpen(f.request);
      f.observer.beginInteractiveOpen(f.request);
      assert.equal((await older.prepare(true)).kind, 'superseded');
    }],
    ['a newer open fails', async f => {
      const older = f.observer.beginInteractiveOpen(f.request);
      const newer = f.observer.beginInteractiveOpen(f.request);
      assert.equal((await older.prepare(true)).kind, 'superseded');
      newer.configUnavailable();
    }],
    ['a newer open publishes another launch', async f => {
      const older = f.observer.beginInteractiveOpen(f.request);
      const newer = f.observer.beginInteractiveOpen(f.request);
      assert.equal((await older.prepare(true)).kind, 'superseded');
      await writeFile(join(f.directory, 'ledger.json'), JSON.stringify({ ...f.ledger, checkedUnknown: true }));
      const outcome = await newer.prepare(true);
      assert.ok(outcome.kind === 'opened' && launchOf(outcome.request.env) !== f.manifest.launchId);
    }],
  ];
  for (const [name, reopen] of reopens) {
    const scope = cleanupScope(t);
    const f = await fixture(scope);
    const host = createGateway({ observer: f.observer, now: f.now, timers: fakeTimers(), answered: () => {} });
    scope.defer(() => host.stop());
    let sends = 0;
    const sent = changes();
    const agent: GatewayAgent = { id: 'a', provider: 'claude', cwd: f.home, title: null, labels: {}, status: 'idle',
      activeTurn: null, pendingPermissions: [], lastUserMessageAt: f.agent.revision, persistence: { sessionId: 'native-a' } };
    const paseo = paseoHost({ config: { get: async () => ({ config: { providers: {} } }) },
      agents: { ref: () => ({ refresh: async () => ({ agent }), queue: emptyQueue, send: async () => { sends++; sent.changed(); },
        timeline: { subscribe: () => ({ ready: Promise.resolve(), release: async () => {} }) } }) },
    });
    host.attach(paseo);
    const marker = gate(scope);
    const faults: unknown[] = [];
    const execution = executionOf({ id: 'operation', sendBy: f.now() + 10_000, dispatch: async () => { await marker.pass(); return Infinity; },
      checkpoint: async () => {}, current: () => true, fault: error => { faults.push(error); },
      cleanupFault: error => { faults.push(error); } });
    let settled = false;
    const compacting = host.caller({ paseo }).compact('a', undefined, execution)
      .finally(() => { settled = true; sent.changed(); });
    await marker.reached;
    await reopen(f);
    marker.release();
    // A send fails the case at once; the scope's stop then ends its observation.
    await sent.until(() => settled || sends > 0);
    assert.equal(sends, 0, `${name}: nothing is sent`);
    assert.equal((await compacting).status, 'unknown', name);
    assert.deepEqual(faults, [], name);
  }
});
