// The plugin's log across the desktop app's launches (tests/e2e/desktop-log.mjs):
// each launch's part of the one daemon log is whole, or the log fails. Driven on
// real files that a stand-in for the app's daemon appends to and rotates.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { appendFile, rename, truncate, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PLUGIN, PluginLogIncomplete } from './e2e/common.mjs';
import { DesktopLogLost, desktopLog } from './e2e/desktop-log.mjs';
import { anInstanceOf, sameAs } from './support/same.ts';
import { cleanupScope } from './support/scope.ts';

const entry = (sequence, message = `line ${sequence}`, stream = 'stdout') => ({ sequence, stream, message });
const line = (logged, pluginId = PLUGIN) => `${JSON.stringify({ level: 30, pid: 7, pluginId, ...logged, msg: 'Plugin output' })}\n`;
const lines = (...entries) => entries.map(logged => line(logged)).join('');
const messages = log => log.entries().map(({ message }) => message);
const lost = (launch, reason) => sameAs(anInstanceOf(DesktopLogLost, { launch, reason }));

async function setup(t) {
  const path = join(await cleanupScope(t).folder('compact desktop 한글 '), 'daemon.log');
  return { path, log: desktopLog(path), write: text => appendFile(path, text) };
}

test('the log is each launch\'s own part, with what the plugin wrote while it stopped', async (t) => {
  const { log, write } = await setup(t);
  await log.open();
  await write(`${lines(entry(1), entry(2, '한글'))}the CLI's own text\r\n${line(entry(1), 'another-plugin')}`);
  log.witness([entry(1), entry(2, '한글')]);
  await write(lines(entry(3, 'while stopping', 'stderr')));
  await log.seal();
  await log.open();
  // Paseo keeps a bounded tail in memory: the file still holds its start.
  await write(lines(entry(1, 'second launch'), entry(2), entry(3)));
  log.witness([entry(2), entry(3)]);
  await log.seal();
  assert.deepEqual(messages(log), ['line 1', '한글', 'while stopping', 'second launch', 'line 2', 'line 3']);
});

test('a launch whose part is not whole fails, whatever the other launch holds', async (t) => {
  const { log, write } = await setup(t);
  await log.open();
  await write(lines(entry(1)));
  log.witness([entry(1)]);
  await log.seal();
  for (const [what, text, witness, expected] of [
    ['no output', '', [entry(1)], lost(2, 'silent')],
    ['another plugin\'s output only', line(entry(1), 'another-plugin'), [entry(1)], lost(3, 'silent')],
    ['a lost start', lines(entry(2)), [entry(2)], sameAs(anInstanceOf(PluginLogIncomplete, { daemon: 4, expected: 1, found: 2 }))],
    ['a gap', lines(entry(1), entry(3)), [entry(1)], sameAs(anInstanceOf(PluginLogIncomplete, { daemon: 5, expected: 2, found: 3 }))],
    ['a replaced worker', lines(entry(1), entry(1)), [entry(1)], sameAs(anInstanceOf(PluginLogIncomplete, { daemon: 6, expected: 2, found: 1 }))],
    ['a lost end', lines(entry(1)), [entry(1), entry(2)], lost(7, 'witness')],
    ['another message', lines(entry(1)), [entry(1, 'other')], lost(8, 'witness')],
    ['no running daemon asked', lines(entry(1)), [], lost(9, 'witness')],
    ['a cut last line', lines(entry(1)) + line(entry(2)).slice(0, 20), [entry(1)], lost(10, 'unfinished')],
  ]) {
    await log.open();
    await write(text);
    log.witness(witness);
    await assert.rejects(log.seal(), expected, what);
    assert.throws(() => log.entries(), lost(2, 'unsealed'), what);
    // The next launch's boundary starts a line of its own.
    if (!text.endsWith('\n')) await write('\n');
  }
});

test('a log rotated under a launch fails its reads and its seal, however long the new file is', async (t) => {
  const { path, log, write } = await setup(t);
  await write('an earlier start\n'.repeat(10));
  const origin = await log.open();
  await write(lines(entry(1)));
  assert.equal((await log.read(path, origin)).toString('utf8'), lines(entry(1)));
  log.witness([entry(1)]);
  await rename(path, `${path}.1`);
  for (const text of ['', lines(entry(1)), lines(entry(1)).repeat(20)]) {
    await writeFile(path, text);
    await assert.rejects(log.read(path, origin), lost(1, 'origin'));
    await assert.rejects(log.seal(), lost(1, 'origin'));
  }
  await truncate(path);
  await assert.rejects(log.read(path, origin), lost(1, 'origin'));
});

test('a log that cannot be read fails with that failure, never as a log with no errors', async (t) => {
  const { path, log } = await setup(t);
  await log.open();
  await rename(path, `${path}.gone`);
  await assert.rejects(log.seal(), sameAs(anInstanceOf(Error, { code: 'ENOENT' })));
});
