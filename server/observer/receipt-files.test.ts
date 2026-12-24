import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, readFile, readdir, symlink, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { cleanupScope, type CleanupScope } from '../../tests/support/scope';
import { failuresOf } from '../../tests/support/failures';
import { heldFiles } from '../../tests/support/files';
import { anInstanceOf, assertSame, sameAs } from '../../tests/support/same';
import type { Files } from '../runtime/files';
import { ObserverFileFault } from '../state/model';
import { createReceiptFiles, RECEIPTS_DIRECTORY } from './receipt-files';

const folderLink = process.platform === 'win32' ? 'junction' : 'dir';
const CUTOFF = 1_000_000;
const fileError = (code: string) => Object.assign(new Error(code), { code });
// A conversation's folder name is a hash; here its one letter repeated.
const folderOf = (agentId: string) => agentId.repeat(64);

async function fixture(scope: CleanupScope, wrap: (files: Files) => Files = files => files) {
  const home = await scope.folder('compact-receipts-');
  const observers = join(home, 'observers');
  const held = heldFiles(scope);
  const conversationDirectory = (agentId: string) => join(observers, folderOf(agentId));
  const receipts = createReceiptFiles({ files: wrap(held.files), observers, conversationDirectory });
  const directory = (agentId: string) => join(conversationDirectory(agentId), RECEIPTS_DIRECTORY);
  // A receipt as Claude writes one, under any file name, last written at `writtenAt`.
  const save = async (agentId: string, name: string, text: string, writtenAt = 0) => {
    await mkdir(directory(agentId), { recursive: true });
    const path = join(directory(agentId), name);
    await writeFile(path, text);
    await utimes(path, writtenAt / 1000, writtenAt / 1000);
    return path;
  };
  return { home, observers, receipts, conversationDirectory, directory, save, failRead: held.failRead };
}
const receipt = (id: string, changes: Record<string, unknown> = {}) => JSON.stringify({ id, launchId: 'launch',
  generation: 'generation', sessionId: 'native', revision: 1, status: 'completed', reason: null, observedAt: 1, ...changes });
// The same files, each folder listed from the middle of its names on and then
// from their start: neither order a sort gives, so what a sweep did first shows.
const nameOf = (entry: unknown) => typeof entry === 'object' && entry !== null && 'name' in entry ? String(entry.name) : String(entry);
const listedFromTheMiddle = (files: Files): Files => ({ ...files, readdir: new Proxy(files.readdir, {
  apply: async (readdir, _self, args) => {
    const listed: unknown = await Reflect.apply(readdir, files, args);
    assert.ok(Array.isArray(listed));
    const entries: unknown[] = listed;
    entries.sort((left, right) => nameOf(left) < nameOf(right) ? -1 : 1);
    return [...entries.splice(Math.floor(entries.length / 2)), ...entries];
  } }) });
// The same files, with what each folder and file was asked to be made as.
function madeWith(made: unknown[]) {
  return (files: Files): Files => ({ ...files,
    mkdir: new Proxy(files.mkdir, { apply: (mkdir, _self, args) => {
      made.push(args);
      const result: unknown = Reflect.apply(mkdir, files, args);
      return result;
    } }),
    writeFile: (path, data, options) => {
      made.push([path, data, options]);
      return files.writeFile(path, data, options);
    } });
}
const rejection = (work: Promise<unknown>) => work.then(() => null, (error: unknown) => error);

test('an open gets the conversation\'s receipts folder, made private, and an existing one is kept', async (t) => {
  const made: unknown[] = [];
  const f = await fixture(cleanupScope(t), madeWith(made));
  const parent = f.conversationDirectory('a');
  assert.equal(await f.receipts.directoryForOpen(parent), f.directory('a'));
  assert.deepEqual(made, [[f.directory('a'), { recursive: true, mode: 0o700 }]]);
  await f.save('a', 'kept.json', receipt('kept'));
  assert.equal(await f.receipts.directoryForOpen(parent), f.directory('a'));
  assert.deepEqual(await readdir(f.directory('a')), ['kept.json']);
});

test('an open refuses a linked folder at any level before it creates anything', async (t) => {
  for (const level of ['observers', 'conversation', 'receipts'] as const) {
    const f = await fixture(cleanupScope(t));
    const parent = f.conversationDirectory('a');
    const external = join(f.home, 'external'); await mkdir(external);
    const linked = { observers: f.observers, conversation: parent, receipts: f.directory('a') }[level];
    if (level !== 'observers') await mkdir(join(linked, '..'), { recursive: true });
    await symlink(external, linked, folderLink);
    await assert.rejects(f.receipts.directoryForOpen(parent),
      sameAs(anInstanceOf(ObserverFileFault, { code: 'not_a_directory', path: linked })), level);
    assert.deepEqual(await readdir(external), [], level);
  }
});

test('a file where a folder belongs fails the open with the file system\'s own error', async (t) => {
  const f = await fixture(cleanupScope(t));
  await writeFile(f.observers, 'not a folder');
  const failure = await rejection(f.receipts.directoryForOpen(f.conversationDirectory('a')));
  assert.ok(failure instanceof Error && !(failure instanceof ObserverFileFault) && 'syscall' in failure);
  assert.equal(failure.syscall, 'mkdir');
});

test('a receipt is reserved once under its encoded name, and evidence already there is kept', async (t) => {
  const made: unknown[] = [];
  const f = await fixture(cleanupScope(t), madeWith(made));
  const parent = f.conversationDirectory('a'), id = 'folder/50%';
  await f.receipts.reserve(parent, id);
  assert.deepEqual(await readdir(f.directory('a')), ['folder%2F50%25.json']);
  const path = join(f.directory('a'), 'folder%2F50%25.json');
  assert.equal(await readFile(path, 'utf8'), '{}');
  assert.deepEqual(made, [[f.directory('a'), { recursive: true, mode: 0o700 }], [path, '{}', { mode: 0o600, flag: 'wx' }]]);
  await writeFile(path, receipt(id));
  await f.receipts.reserve(parent, id);
  assert.equal(await readFile(path, 'utf8'), receipt(id));
});

test('a reservation that could not be written gives the file system\'s own error', async (t) => {
  const failure = fileError('ENOSPC');
  const f = await fixture(cleanupScope(t), files => ({ ...files, writeFile: () => Promise.reject(failure) }));
  await assert.rejects(f.receipts.reserve(f.conversationDirectory('a'), 'one'), sameAs(failure));
});

test('a receipt not written yet is no evidence, and a written one is given as it is', async (t) => {
  const f = await fixture(cleanupScope(t));
  const read = () => f.receipts.read(f.conversationDirectory('a'), 'folder/one');
  assert.equal(await read(), null, 'no folder');
  await f.receipts.reserve(f.conversationDirectory('a'), 'folder/one');
  assert.equal(await read(), null, 'reserved only');
  const path = await f.save('a', 'folder%2Fone.json', '{"id":');
  assert.equal(await read(), null, 'caught mid-write');
  // Whose receipt it is, is the caller's question.
  await writeFile(path, receipt('another', { preparation: 'earlier' }));
  assert.deepEqual(await read(), JSON.parse(receipt('another', { preparation: 'earlier' })));
  f.failRead(path, fileError('ENOENT'));
  assert.equal(await read(), null, 'gone between the check and the read');
});

test('a receipt that cannot be read or understood is a fault that keeps its cause and time', async (t) => {
  const f = await fixture(cleanupScope(t));
  const read = () => f.receipts.read(f.conversationDirectory('a'), 'one');
  const path = await f.save('a', 'one.json', receipt('one'), 5_000);
  const denied = fileError('EACCES');
  f.failRead(path, denied);
  await assert.rejects(read(), sameAs(anInstanceOf(ObserverFileFault, { path, cause: denied, modifiedAt: 5_000 })));
  await f.save('a', 'one.json', receipt('one', { status: 'running' }), 5_000);
  await assert.rejects(read(), sameAs(anInstanceOf(ObserverFileFault, { path, cause: anInstanceOf(z.ZodError), modifiedAt: 5_000 })));
});

test('a removal takes the one receipt, needs none to be there, and never follows a link', async (t) => {
  const f = await fixture(cleanupScope(t));
  await f.receipts.remove('a', 'folder/one');
  await f.save('a', 'folder%2Fone.json', receipt('folder/one'));
  await f.save('a', 'other.json', receipt('other'));
  await f.receipts.remove('a', 'folder/one');
  await f.receipts.remove('a', 'folder/one');
  assert.deepEqual(await readdir(f.directory('a')), ['other.json']);
  // A linked receipt goes as an entry; what it names stays.
  const target = join(f.home, 'valuable.json');
  await writeFile(target, 'valuable');
  await symlink(target, join(f.directory('a'), 'linked.json'));
  await f.receipts.remove('a', 'linked');
  assert.deepEqual(await readdir(f.directory('a')), ['other.json']);
  assert.equal(await readFile(target, 'utf8'), 'valuable');
  await writeFile(f.conversationDirectory('b'), 'not a folder');
  await assert.rejects(f.receipts.remove('b', 'one'),
    sameAs(anInstanceOf(ObserverFileFault, { code: 'not_a_directory', path: f.conversationDirectory('b') })));
});

test('a removal that fails gives the file system\'s own error', async (t) => {
  const failure = fileError('EBUSY');
  const f = await fixture(cleanupScope(t), files => ({ ...files, rm: () => Promise.reject(failure) }));
  await f.save('a', 'one.json', receipt('one'));
  await assert.rejects(f.receipts.remove('a', 'one'), sameAs(failure));
});

test('a sweep ages a receipt by its own time, and anything it cannot name by its file\'s', async (t) => {
  const f = await fixture(cleanupScope(t));
  const late = CUTOFF + 1_000;
  await f.save('a', 'at-cutoff.json', receipt('at-cutoff', { observedAt: CUTOFF }), late);
  await f.save('a', 'recent.json', receipt('recent', { observedAt: CUTOFF + 1 }));
  await f.save('a', 'misnamed-old.json', receipt('x', { observedAt: late }));
  await f.save('a', 'misnamed-recent.json', receipt('y'), late);
  await f.save('a', 'reserved-old.json', '{}');
  await f.save('a', 'reserved-recent.json', '{}', late);
  await f.save('b', 'torn-old.json', '{');
  await f.save('b', 'torn-recent.json', '{', late);
  await f.receipts.sweep([], CUTOFF);
  assert.deepEqual((await readdir(f.directory('a'))).sort(), ['misnamed-recent.json', 'recent.json', 'reserved-recent.json']);
  assert.deepEqual(await readdir(f.directory('b')), ['torn-recent.json']);
});

test('a sweep never reads a retained receipt, and leaves alone what is not a receipt of ours', async (t) => {
  const f = await fixture(cleanupScope(t));
  await f.save('a', 'gone.json', receipt('gone'));
  const retained = await f.save('a', 'folder%2Fpending.json', receipt('folder/pending'));
  const listed = await f.save('a', 'listed.json', receipt('listed'));
  await f.save('a', 'notes.txt', receipt('notes'));
  await mkdir(join(f.observers, 'not-a-hash', RECEIPTS_DIRECTORY), { recursive: true });
  const foreign = join(f.observers, 'not-a-hash', RECEIPTS_DIRECTORY, 'gone.json');
  await writeFile(foreign, receipt('gone'));
  // Reading the retained one would fail the sweep.
  f.failRead(retained, fileError('EACCES'));
  // Listed, then gone before it was read.
  f.failRead(listed, fileError('ENOENT'));
  await f.receipts.sweep([{ agentId: 'a', id: 'folder/pending' }], CUTOFF);
  assert.deepEqual((await readdir(f.directory('a'))).sort(), ['folder%2Fpending.json', 'listed.json', 'notes.txt']);
  assert.equal(await readFile(foreign, 'utf8'), receipt('gone'));
});

test('a sweep goes on past what it cannot check, list, read or remove, and delivers each failure in the order met', async (t) => {
  const busy = fileError('EBUSY'), unlisted = fileError('EACCES');
  const f = await fixture(cleanupScope(t), files => {
    const listed = listedFromTheMiddle(files);
    return { ...listed,
      readdir: new Proxy(listed.readdir, { apply: (readdir, _self, args) => {
        const result: unknown = String(args[0]) === f.directory('d') ? Promise.reject(unlisted) : Reflect.apply(readdir, listed, args);
        return result;
      } }),
      rm: (path, options) => String(path).endsWith('busy.json') ? Promise.reject(busy) : files.rm(path, options) };
  });
  await mkdir(f.conversationDirectory('c'), { recursive: true });
  await writeFile(f.directory('c'), 'not a folder');
  await f.save('d', 'kept.json', receipt('kept'));
  await f.save('a', 'busy.json', receipt('busy'));
  await f.save('a', 'a-gone.json', receipt('a-gone'));
  const damaged = await f.save('b', 'damaged.json', receipt('damaged', { revision: 'one' }));
  await f.save('b', 'a-gone.json', receipt('a-gone'));
  assertSame(failuresOf(await rejection(f.receipts.sweep([], CUTOFF))), [
    [null, anInstanceOf(ObserverFileFault, { path: f.directory('c'), code: 'not_a_directory' })],
    [null, unlisted],
    [null, busy],
    [null, anInstanceOf(ObserverFileFault, { path: damaged, cause: anInstanceOf(z.ZodError) })],
  ]);
  assert.deepEqual([await readdir(f.directory('a')), await readdir(f.directory('b'))], [['busy.json'], ['damaged.json']]);
});

test('a sweep with no observers folder does nothing, and one that cannot be listed fails at once', async (t) => {
  await (await fixture(cleanupScope(t))).receipts.sweep([], CUTOFF);
  const failure = fileError('EACCES');
  const f = await fixture(cleanupScope(t), files => ({ ...files,
    readdir: new Proxy(files.readdir, { apply: () => Promise.reject(failure) }) }));
  await assert.rejects(f.receipts.sweep([], CUTOFF), sameAs(failure));
});

test('one sweep removes a hundred receipts over all conversations as they are listed, and still delivers the failures it met', async (t) => {
  const f = await fixture(cleanupScope(t), files => ({ ...listedFromTheMiddle(files),
    // A file already gone is no removal of this sweep.
    rm: (path, options) => String(path).endsWith('b-59.json') ? Promise.reject(fileError('ENOENT')) : files.rm(path, options) }));
  const names = (agentId: string, count: number) =>
    Array.from({ length: count }, (_, index) => `${agentId}-${String(index).padStart(2, '0')}`);
  for (const [agentId, count] of [['a', 1], ['b', 60], ['c', 60]] as const)
    for (const id of names(agentId, count)) await f.save(agentId, `${id}.json`, receipt(id));
  const damaged = await f.save('b', 'damaged.json', receipt('damaged', { revision: 'one' }));
  const left = async () => {
    const all = [];
    for (const agentId of ['a', 'b', 'c']) all.push(...(await readdir(f.directory(agentId))).sort());
    return all;
  };
  const failure = [[null, anInstanceOf(ObserverFileFault, { path: damaged })]];
  assertSame(failuresOf(await rejection(f.receipts.sweep([], CUTOFF))), failure);
  // 59 went from b, listed first, then 30 to 59 and 0 to 10 from c, and none after the hundredth.
  assert.deepEqual(await left(), [...names('a', 1), 'b-59', 'damaged', ...names('c', 60).slice(11, 30)].map(name => `${name}.json`));
  assertSame(failuresOf(await rejection(f.receipts.sweep([], CUTOFF))), failure);
  assert.deepEqual(await left(), ['b-59.json', 'damaged.json'], 'the next sweep goes on');
});
