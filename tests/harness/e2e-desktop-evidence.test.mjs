// What the desktop run keeps of the app's window and profile
// (tests/e2e/desktop-evidence.mjs): enough to tell a cold start from a reload,
// and no text, path or payload of the app.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { approvalDecision, profileState, rendererEvidence, sameId, unread, windowState } from '../e2e/desktop-evidence.mjs';
import { cleanupScope } from '../support/scope.ts';

const SECRET = '/home/someone/secret srv_abc';
const message = (type, text) => ({ type: () => type, text: () => text });
const clock = { at: 0, wallNow() { return clock.at; } };

test('what the window reports is counted by launch and kind, without its text', () => {
  clock.at = 0;
  const evidence = rendererEvidence({ clock });
  const first = new EventEmitter(), second = new EventEmitter();
  const detach = evidence.attach(first, 1);
  first.emit('console', message('warning', `Failed to load plugin client bundles ${SECRET}`));
  clock.at = 1000;
  first.emit('console', message('warning', `Failed to load plugin client bundles ${SECRET}`));
  first.emit('console', message('log', SECRET));
  first.emit('pageerror', new TypeError(SECRET));
  first.emit('requestfailed', { resourceType: () => 'script', failure: () => ({ errorText: 'net::ERR_FAILED' }) });
  first.emit('requestfailed', { resourceType: () => 'fetch', failure: () => ({ errorText: SECRET }) });
  detach();
  assert.deepEqual(first.eventNames(), []);
  evidence.attach(second, 2);
  second.emit('console', message('warning', `[Plugins] Failed to evaluate srv/${SECRET}`));
  second.emit('console', message('error', SECRET));
  const at = '1970-01-01T00:00:00.000Z', later = '1970-01-01T00:00:01.000Z';
  assert.deepEqual(evidence.records, [
    { launch: 1, kind: 'console warning', what: 'bundle-cache-load-failed', count: 2, first: at, last: later },
    { launch: 1, kind: 'page error', what: 'TypeError', count: 1, first: later, last: later },
    { launch: 1, kind: 'request failed', what: 'script net::ERR_FAILED', count: 1, first: later, last: later },
    { launch: 1, kind: 'request failed', what: 'fetch other', count: 1, first: later, last: later },
    { launch: 2, kind: 'console warning', what: 'plugin-evaluate-failed', count: 1, first: later, last: later },
    { launch: 2, kind: 'console error', what: 'other', count: 1, first: later, last: later },
  ]);
});

test('only known names and codes are kept: any other can hold what the app put there', () => {
  const evidence = rendererEvidence({ clock }), page = new EventEmitter();
  evidence.attach(page, 1);
  for (const name of [SECRET, 'someoneelse', undefined]) page.emit('pageerror', Object.assign(new Error(''), { name }));
  page.emit('requestfailed', { resourceType: () => 'someoneelse', failure: () => ({ errorText: 'net::ERR_SOMEONE_ELSE' }) });
  assert.deepEqual(evidence.records.map(({ what, count }) => [what, count]), [['other', 3], ['other other', 1]]);
  assert.deepEqual([{ name: 'someoneelse' }, { name: 'Error', code: 'ESOMEONE' }, { name: 'Error', code: 'EACCES' }, null].map(unread),
    ['unread: other', 'unread: Error', 'unread: EACCES', 'unread: other']);
});

test('two IDs match only when both are there', () => {
  assert.deepEqual([sameId('a', 'a'), sameId('a', 'b'), sameId(undefined, undefined), sameId('a', undefined), sameId('', '')],
    [true, false, 'unknown', 'unknown', 'unknown']);
});

test('the stored approval tells an answer for this code from none, one for no code and one that cannot be read', () => {
  const stored = value => JSON.stringify({ srv: { plugin: value }, other: { plugin: 'declined' } });
  for (const [raw, decision] of [
    [null, 'nothing stored'], [JSON.stringify({ other: { plugin: 'approved' } }), 'none'], [stored('approved'), 'approved'],
    [stored('declined'), 'declined'], [stored({ decision: 'approved', clientBundleHash: 'abcdef0123456789' }), 'approved for abcdef012345'],
    [stored(SECRET), 'malformed'], [stored({ decision: 'approved', clientBundleHash: SECRET }), 'malformed'], ['{', 'malformed'], ['null', 'malformed'],
    ['[]', 'malformed'], [JSON.stringify({ srv: ['approved'] }), 'malformed'], [JSON.stringify({ srv: null }), 'malformed'],
    [stored(['approved']), 'malformed'], [stored({ decision: 'approved', clientBundleHash: ['abcdef0123456789'] }), 'malformed'], [undefined, 'malformed'],
  ]) assert.equal(approvalDecision(raw, 'srv', 'plugin'), decision);
});

test('each part of the window is read on its own: one that fails hides no other', async () => {
  const lost = Object.assign(new Error(SECRET), { name: 'TargetClosedError' });
  const counted = (count, visible) => ({ count: async () => count, first: () => ({ isVisible: async () => visible }) });
  const page = { url: () => 'paseo://app/h/srv/workspace/wks_1', evaluate: async () => { throw lost; } };
  const state = await windowState(page, { workspaceId: 'wks_1', serverId: 'srv', pluginId: 'plugin',
    controls: { pill: counted(0), boundary: counted(1, true), sheet: { count: async () => { throw lost; } } } });
  assert.deepEqual(state, { workspaceOpen: true, approval: 'unread: TargetClosedError',
    pill: 'absent', boundary: 'visible', sheet: 'unread: TargetClosedError' });
});

test('the open workspace is the one the route names, server and all, and any other route is unknown', async () => {
  const opened = async (url, workspaceId = 'wks_1') => (await windowState({ url: () => url, evaluate: async () => null },
    { workspaceId, serverId: 'srv', pluginId: 'plugin', controls: {} })).workspaceOpen;
  for (const [route, expected] of [
    ['/h/srv/workspace/wks_1', true], ['/h/srv/workspace/wks_1?open=agent%3Aa#x', true], ['/h/%73rv/workspace/wks%5F1', true],
    // Another workspace, whose ID starts with this one or whose query names it, or another host's.
    ['/h/srv/workspace/wks_10', false], ['/h/srv/workspace/wks_2?open=wks_1', false], ['/h/other/workspace/wks_1', false],
    ['/', 'unknown'], ['/h/srv/settings?from=wks_1', 'unknown'], ['/h/srv/workspace/wks_1/more', 'unknown'], ['/h/srv/workspace/%E0', 'unknown'],
  ]) assert.equal(await opened(`paseo://app${route}`), expected, route);
  // The app writes an ID that is not safe in a URL as base64url.
  const encoded = `b64_${Buffer.from('/tmp/한글').toString('base64url')}`;
  assert.equal(await opened(`paseo://app/h/srv/workspace/${encoded}`, '/tmp/한글'), true);
  assert.equal(await opened(`paseo://app/h/srv/workspace/${encoded}`, '/tmp'), false);
  assert.equal(await opened('not a URL'), 'unknown');
});

test('a profile folder is described without its path, with the locks a process still holds', async (t) => {
  const root = await cleanupScope(t).folder('desktop-evidence-');
  const database = join(root, 'IndexedDB', 'app.leveldb');
  await mkdir(database, { recursive: true });
  await writeFile(join(database, 'LOCK'), '');
  const seen = await profileState(root, { heldInodes: async () => null });
  assert.deepEqual(seen, { indexedDb: { present: true, owned: process.getuid ? true : null, writable: true, locks: 1, held: null },
    localStorage: { present: false } });
  const held = await profileState(root, { heldInodes: async () => new Set([(await stat(join(database, 'LOCK'))).ino]) });
  assert.equal(held.indexedDb.held, 1);
  // The folder is there, whatever became of the lock list or of a lock listed in it.
  const missing = async () => { throw Object.assign(new Error(SECRET), { code: 'ENOENT' }); };
  assert.deepEqual((await profileState(root, { heldInodes: missing })).indexedDb, { ...seen.indexedDb, held: 'unread: ENOENT' });
  assert.deepEqual((await profileState(root, { heldInodes: async () => new Set(), inodeOf: missing })).indexedDb,
    { ...seen.indexedDb, locks: 0, held: 0 });
});
