// The plugin's log across the desktop app's launches (tests/e2e/desktop-log.mjs):
// each launch's part of the one daemon log is whole, or the log fails. Driven on
// real files that a stand-in for the app's daemon appends to and rotates.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { appendFile, open, rename, truncate, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PLUGIN, PluginLogIncomplete, stderrOf } from '../e2e/common.mjs';
import { DesktopLogLost, desktopLog } from '../e2e/desktop-log.mjs';
import { drainer } from '../support/drained.ts';
import { held } from '../support/gate.ts';
import { anInstanceOf, sameAs } from '../support/same.ts';
import { cleanupScope } from '../support/scope.ts';

const WORKER = 7;
const entry = (sequence, message = `line ${sequence}`, stream = 'stdout') => ({ sequence, stream, message });
const line = (logged, pluginId = PLUGIN) => `${JSON.stringify({ level: 30, pid: WORKER, pluginId, ...logged, msg: 'Plugin output' })}\n`;
const lines = (...entries) => entries.map(logged => line(logged)).join('');
const messages = log => log.entries().map(({ message }) => message);
const lost = (launch, reason) => sameAs(anInstanceOf(DesktopLogLost, { launch, reason }));

async function setup(t, options) {
  const path = join(await cleanupScope(t).folder('compact desktop 한글 '), 'daemon.log');
  const log = desktopLog(path, options);
  const write = text => appendFile(path, text);
  // Ends the running launch, whose daemon showed `shown` and writes `last` as it stops.
  const end = (shown, last = '') => log.ending(async () => shown, async (seal) => { await write(last); await seal(); });
  return { path, log, write, end };
}

test('the log is each launch\'s own part, with what the plugin wrote while it stopped', async (t) => {
  const { log, write, end } = await setup(t);
  await log.open();
  await write(`${lines(entry(1), entry(2, '한글'))}the CLI's own text\r\n${line(entry(1), 'another-plugin')}`);
  await end([entry(1), entry(2, '한글')], lines(entry(3, 'while stopping', 'stderr')));
  await log.open();
  // Paseo keeps a bounded tail in memory: the file still holds its start.
  await write(lines(...[entry(1, 'second launch'), entry(2), entry(3)].map(logged => ({ ...logged, pid: WORKER + 1 }))));
  await end([entry(2), entry(3)]);
  assert.deepEqual(messages(log), ['line 1', '한글', 'while stopping', 'second launch', 'line 2', 'line 3']);
});

test('a launch whose part is not whole fails', async (t) => {
  const gap = (expected, found) => sameAs(anInstanceOf(PluginLogIncomplete, { daemon: 1, expected, found }));
  const other = { ...entry(2), pid: WORKER + 1 };
  for (const [what, text, shown, expected] of [
    ['no output', '', [entry(1)], lost(1, 'silent')],
    ['another plugin\'s output only', line(entry(1), 'another-plugin'), [entry(1)], lost(1, 'silent')],
    ['a lost start', lines(entry(2)), [entry(2)], gap(1, 2)],
    ['a gap', lines(entry(1), entry(3)), [entry(1)], gap(2, 3)],
    ['a repeated entry', lines(entry(1), entry(1)), [entry(1)], gap(2, 1)],
    ['a second worker whose numbers go on from the first\'s', lines(entry(1), other), [entry(1), entry(2)], lost(1, 'worker')],
    ['an entry with no worker', lines({ ...entry(1), pid: undefined }), [entry(1)], lost(1, 'malformed')],
    ['an entry with no stream', lines(entry(1), { ...entry(2), stream: undefined }), [entry(1)], lost(1, 'malformed')],
    ['an entry of an unknown stream', lines(entry(1), entry(2, 'text', 'log')), [entry(1)], lost(1, 'malformed')],
    ['an entry with no text', lines(entry(1), { ...entry(2), message: undefined }), [entry(1)], lost(1, 'malformed')],
    ['a lost end', lines(entry(1)), [entry(1), entry(2)], lost(1, 'witness')],
    ['another message', lines(entry(1)), [entry(1, 'other')], lost(1, 'witness')],
    ['a running daemon with an empty log', lines(entry(1)), [], lost(1, 'witness')],
    ['a cut last line', lines(entry(1)) + line(entry(2)).slice(0, 20), [entry(1)], lost(1, 'unfinished')],
  ]) {
    const { log, end } = await setup(t);
    await log.open();
    await assert.rejects(end(shown, text), expected, what);
    assert.throws(() => log.entries(), lost(1, 'unsealed'), what);
  }
});

test('a launch is sealed after its running daemon was asked and has stopped, and the next one opens only then', async (t) => {
  const drained = drainer();
  const { log, write } = await setup(t);
  await log.open();
  await write(lines(entry(1)));
  const steps = [];
  const asked = held(cleanupScope(t)), stopped = held(cleanupScope(t));
  const ending = log.ending(() => { steps.push('asked'); return asked.promise; }, async (seal) => {
    steps.push('stopping');
    await stopped.promise;
    await write(lines(entry(2, 'while stopping', 'stderr')));
    await seal();
    await log.open();
  });
  await drained();
  assert.deepEqual(steps, ['asked']);
  asked.resolve([entry(1)]);
  await drained();
  assert.deepEqual(steps, ['asked', 'stopping']);
  await assert.rejects(log.open(), lost(1, 'unsealed'));
  stopped.resolve();
  await ending;
  // The second launch runs now, so the log is not whole yet.
  assert.throws(() => log.entries(), lost(2, 'unsealed'));
  await write(lines(entry(1)));
  await log.ending(async () => [entry(1)], seal => seal());
  assert.deepEqual(stderrOf(log.entries()), ['while stopping']);
});

test('a launch whose daemon could not be asked is not stopped, and one that was not sealed fails', async (t) => {
  const { log, write } = await setup(t);
  await log.open();
  await write(lines(entry(1)));
  const failure = new Error('the daemon does not answer');
  await assert.rejects(log.ending(async () => { throw failure; }, () => assert.fail('stopped')), sameAs(failure));
  await assert.rejects(log.ending(async () => [entry(1)], async () => { throw failure; }), sameAs(failure));
  await assert.rejects(log.ending(async () => [entry(1)], async () => {}), lost(1, 'unsealed'));
  assert.throws(() => log.entries(), lost(1, 'unsealed'));
});

test('a file that gives a few bytes a read is still read to its end', async (t) => {
  // The first launch's part ends where a read does; the error follows it.
  const shown = lines(entry(1));
  for (const most of [1, 40, Buffer.byteLength(shown)]) {
    const { log, write, end } = await setup(t, { openFile: async (...args) => {
      const handle = await open(...args);
      return { stat: () => handle.stat(), close: () => handle.close(),
        read: (buffer, offset, length, at) => handle.read(buffer, offset, Math.min(length, most), at) };
    } });
    await log.open();
    await write(shown);
    await end([entry(1)], lines(entry(2, 'while stopping', 'stderr')));
    assert.deepEqual(stderrOf(log.entries()), ['while stopping']);
  }
});

test('a read of a log still being written ends where the log did when the read began', async (t) => {
  const { path, log, write } = await setup(t, { openFile: async (...args) => {
    const handle = await open(...args);
    return { stat: () => handle.stat(), close: () => handle.close(),
      async read(...range) { await write(lines(entry(2))); return handle.read(...range); } };
  } });
  const origin = await log.open();
  await write(lines(entry(1)));
  assert.equal((await log.read(path, origin)).toString('utf8'), lines(entry(1)));
});

test('a log rotated or shortened under a launch fails its reads and its seal, however long the new file is', async (t) => {
  const { path, log, write, end } = await setup(t);
  await write('an earlier start\n'.repeat(10));
  const origin = await log.open();
  await write(lines(entry(1)));
  const all = Buffer.byteLength(lines(entry(1)));
  assert.equal((await log.read(path, origin)).toString('utf8'), lines(entry(1)));
  assert.equal((await log.read(path, origin + all)).length, 0);
  await truncate(path, origin + all - 1);
  await assert.rejects(log.read(path, origin + all), lost(1, 'shortened'));
  await rename(path, `${path}.1`);
  for (const text of ['', lines(entry(1)), lines(entry(1)).repeat(20)]) {
    await writeFile(path, text);
    await assert.rejects(log.read(path, origin), lost(1, 'origin'));
    await assert.rejects(end([entry(1)]), lost(1, 'origin'));
  }
  await truncate(path);
  await assert.rejects(log.read(path, origin), lost(1, 'origin'));
});

test('a log that cannot be read fails with that failure, never as a log with no errors', async (t) => {
  const { path, log } = await setup(t);
  await log.open();
  await rename(path, `${path}.gone`);
  await assert.rejects(log.ending(async () => [entry(1)], seal => seal()), sameAs(anInstanceOf(Error, { code: 'ENOENT' })));
});
