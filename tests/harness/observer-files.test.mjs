import assert from 'node:assert/strict';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { suiteObserverFiles } from '../simulation/observer-files.mjs';
import { cleanupScope } from '../support/scope.ts';

const ABC = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';

// A home with files at the places written out here, not at those the reader names.
async function homeOf(t) {
  const home = await cleanupScope(t).folder('compact-observer-files-');
  const folder = join(home, 'plugin-data', 'auto-compact-for-claude', 'observers', ABC);
  return { home, folder, files: suiteObserverFiles(home).observerFiles('abc'),
    async put(text, ...path) {
      await mkdir(dirname(join(folder, ...path)), { recursive: true });
      await writeFile(join(folder, ...path), text);
    } };
}
const absent = { code: 'ENOENT' };

test('a conversation\'s files are found by its hash, and a receipt by its escaped operation ID', async (t) => {
  const { home, folder, files, put } = await homeOf(t);
  assert.equal(files.folderKey, ABC);
  assert.equal(files.receiptPath('a/b %'), join(folder, 'receipts', 'a%2Fb%20%25.json'));
  const { receipt } = suiteObserverFiles(home);
  await assert.rejects(receipt('abc', 'a/b %'), absent);
  assert.deepEqual(await readdir(home), [], 'a read creates nothing');
  await put('{"id":"a/b %","later":{"field":1}}', 'receipts', 'a%2Fb%20%25.json');
  assert.deepEqual(await receipt('abc', 'a/b %'), { id: 'a/b %', later: { field: 1 } }, 'fields nobody knows are kept');
  await assert.rejects(receipt('another', 'a/b %'), absent);
  await put('{"id"', 'receipts', 'torn.json');
  await assert.rejects(receipt('abc', 'torn'), SyntaxError);
});

test('the current ledger is that of the launch named at each read; a launch\'s own ledger stays its own', async (t) => {
  const { files, put } = await homeOf(t);
  await assert.rejects(files.currentLedgerOnce(), absent);
  await put('{"launchId":"A","extra":true}', 'current.json');
  assert.deepEqual(await files.current(), { launchId: 'A', extra: true });
  await assert.rejects(files.currentLedgerOnce(), absent);
  await put('{"launchId":"A"', 'A', 'ledger.json');
  await put('{"launchId":"B","extra":2}', 'B', 'ledger.json');
  await assert.rejects(files.currentLedgerOnce(), SyntaxError);
  await put('{"launchId":"B"}', 'current.json');
  assert.deepEqual(await files.currentLedgerOnce(), { launchId: 'B', extra: 2 });
  await put('{"launchId":"B","extra":3}', 'B', 'ledger.json');
  assert.deepEqual(await files.currentLedgerOnce(), { launchId: 'B', extra: 3 }, 'a rewritten ledger is read again');
  await put('{}', 'A', 'ledger.json');
  assert.deepEqual(await files.ledgerOf('A'), {}, 'a placeholder is given as it is');
  await put('{"launchId"', 'current.json');
  await assert.rejects(files.current(), SyntaxError);
  await assert.rejects(files.currentLedgerOnce(), SyntaxError);
  assert.deepEqual(await files.ledgerOf('B'), { launchId: 'B', extra: 3 }, 'the current launch plays no part');
  await put('{}', 'current.json');
  await assert.rejects(files.currentLedgerOnce(), TypeError);
});

test('a request is given with the very text it was read from, whichever launch is current', async (t) => {
  const { folder, files, put } = await homeOf(t);
  const request = files.requestFile('A');
  assert.equal(request.path, join(folder, 'A', 'request.json'));
  await assert.rejects(request.read(), absent);
  const text = '{ "status":\n   "settled", "id": "op" }\n\n';
  await put(text, 'A', 'request.json');
  const retired = await request.read();
  assert.deepEqual(retired, { text, value: { status: 'settled', id: 'op' } });
  await writeFile(request.path, '{ not json');
  await assert.rejects(request.read(), SyntaxError);
  await put('{"launchId":"B"}', 'current.json');
  await writeFile(request.path, retired.text);
  assert.deepEqual(await request.read(), retired);
});

test('the listings give every name; only a missing receipts folder is none', async (t) => {
  const { folder, files, put } = await homeOf(t);
  await assert.rejects(files.entries(), absent);
  assert.deepEqual(await files.receiptNames(), []);
  await put('{}', 'current.json');
  await put('{}', 'A', 'ledger.json');
  await put('a file, not a launch', 'B');
  assert.deepEqual((await files.entries()).sort(), ['A', 'B', 'current.json']);
  assert.deepEqual(await files.receiptNames(), []);
  await writeFile(join(folder, 'receipts'), 'not a folder');
  const refusal = await readdir(join(folder, 'receipts')).then(() => assert.fail('a file is no folder'), error => error.code);
  await assert.rejects(files.receiptNames(), { code: refusal });
});

test('a receipt\'s name is listed as it is on disk', async (t) => {
  const { files, put } = await homeOf(t);
  await put('{}', 'receipts', 'a%2Fb.json');
  await put('', 'receipts', 'left.tmp');
  assert.deepEqual((await files.receiptNames()).sort(), ['a%2Fb.json', 'left.tmp']);
});
