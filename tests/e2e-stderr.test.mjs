import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join } from 'node:path';
import { writeFile } from 'node:fs/promises';
import { checkPluginReports, matchPluginReports, pluginLogEntries, pluginLogOfRun, PluginLogIncomplete, pluginStderr, runChecks } from './e2e/common.mjs';
import { cleanupScope } from './support/scope.ts';
import { fakeHarnessClock } from './support/timers.ts';
import { anInstanceOf, sameAs } from './support/same.ts';

const REAL_32_LINES = [
  '[auto-compact-for-claude] client simulation ClientDefect [TypeError]: simulation-defect-1111',
  '    at simulation (client/simulation.ts:1:1) {',
  '  code: null',
  '}',
  '[auto-compact-for-claude] client simulation [ClientDefect [DaemonConnectionError]: simulation-defect-2222] {',
  "  code: 'DAEMON_CONNECTION_LOST'",
  '}',
  '[auto-compact-for-claude] client simulation [ClientDefect [Error]: simulation-defect-3000] {',
  '  code: null,',
  '  [cause]: [ClientDefect [Error]: simulation-defect-3001] {',
  '    code: null,',
  '    [cause]: [ClientDefect [Error]: simulation-defect-3002] {',
  '      code: null,',
  '      [cause]: [ClientDefect [Error]: simulation-defect-3003] {',
  '        code: null,',
  '        [cause]: [ClientDefect [Error]: simulation-defect-3004] {',
  '          code: null,',
  '          [cause]: [ClientDefect [Error]: simulation-defect-3005] {',
  '            code: null',
  '          }',
  '        }',
  '      }',
  '    }',
  '  }',
  '}',
  '[auto-compact-for-claude] client simulation [ClientDefect [TypeError]: simulation-defect-4444',
  'reconcile@http://localhost/client.js:10:5] {',
  '  code: null',
  '}',
  '[auto-compact-for-claude] client simulation [ClientDefect [Error]: simulation-defect-5555] {',
  '  code: null',
  '}',
];

// A client defect the simulation sends, as its scenario declares it.
const defect = markers => ({ subject: 'client simulation', kind: 'ClientDefect', markers });

const EXPECTED_FIVE = [
  defect(['simulation-defect-1111']),
  defect(['simulation-defect-2222']),
  defect(['simulation-defect-3000', 'simulation-defect-3001', 'simulation-defect-3002', 'simulation-defect-3003', 'simulation-defect-3004', 'simulation-defect-3005']),
  defect(['simulation-defect-4444']),
  defect(['simulation-defect-5555']),
];

test('checkPluginReports passes a log holding exactly the declared reports and keeps no lines', () => {
  const report = {};
  checkPluginReports(REAL_32_LINES, EXPECTED_FIVE, report);
  assert.deepEqual(report.pluginErrorLines, []);
});

test('checkPluginReports fails on a declared report the log lacks', () => {
  const report = {};
  const missing = { subject: 'simulation', kind: 'ClientDefect', markers: ['never-logged'] };
  assert.throws(() => checkPluginReports(REAL_32_LINES, [...EXPECTED_FIVE, missing], report),
    sameAs(anInstanceOf(assert.AssertionError, { actual: [missing], expected: [] })));
  assert.deepEqual(report.pluginErrorLines, []);
});

test('checkPluginReports fails on an undeclared line and keeps the first 40 for diagnosis', () => {
  const report = {};
  const stray = Array.from({ length: 45 }, (_, index) => `stray ${index}`);
  assert.throws(() => checkPluginReports(stray, [], report),
    sameAs(anInstanceOf(assert.AssertionError, { actual: stray, expected: [] })));
  assert.deepEqual(report.pluginErrorLines, stray.slice(0, 40));
});

test('matchPluginReports consumes exact multi-line declared report blocks without mutating input', () => {
  const snapshot = structuredClone(EXPECTED_FIVE);
  const result = matchPluginReports(REAL_32_LINES, { expected: EXPECTED_FIVE });
  assert.deepEqual(result, { unexpected: [], unmatched: [] });
  assert.deepEqual(EXPECTED_FIVE, snapshot);

  // Also works when Paseo emits multi-line entries unsplit.
  const combined = [REAL_32_LINES.join('\n')];
  assert.deepEqual(matchPluginReports(combined, { expected: EXPECTED_FIVE }), { unexpected: [], unmatched: [] });
});

test('matchPluginReports consumes single-line defect entries, and a host line about a plugin hook is never ignored', () => {
  // The run reads each daemon's log before it stops it, so a hook failure
  // Paseo logs is the plugin's, whatever it says.
  const hookFailure = 'Lifecycle hook agent.close.after failed: Plugin process exited with code 0';
  const lines = [
    '[auto-compact-for-claude] client simulation ClientDefect [Error]: simulation-defect-single { code: null }',
    '[auto-compact-for-claude] client simulation [ClientDefect [Error]: simulation-defect-split] {',
    '  code: null',
    '}',
    hookFailure,
  ];
  const expected = [defect(['simulation-defect-single']), defect(['simulation-defect-split'])];
  assert.deepEqual(matchPluginReports(lines, { expected: expected }), { unexpected: [hookFailure], unmatched: [] });
});

test('matchPluginReports preserves real errors, duplicates, refused defects and incomplete blocks', () => {
  const realError = '[auto-compact-for-claude] scheduler Error: real failure';
  const duplicate = [
    '[auto-compact-for-claude] client simulation [ClientDefect [Error]: simulation-defect-1111] {',
    '  code: null',
    '}',
  ];
  const refused = [
    '[auto-compact-for-claude] client simulation [ClientDefect [Error]: simulation-defect-refused] {',
    '  code: null',
    '}',
  ];
  const unclosed = [
    '[auto-compact-for-claude] client simulation [ClientDefect [Error]: simulation-defect-unclosed] {',
    '  code: null',
    'Lifecycle hook agent.open.before failed: unexpected',
  ];
  const missingCause = [
    '[auto-compact-for-claude] client simulation [ClientDefect [Error]: simulation-defect-cause0] {',
    '  code: null',
    '}',
  ];
  const interleaved = [
    '[auto-compact-for-claude] client simulation [ClientDefect [Error]: simulation-defect-interleaved] {',
    '[paseo] unexpected host stderr inside defect block',
    '  code: null',
    '}',
  ];
  const expected = [
    defect(['simulation-defect-1111']),
    defect(['simulation-defect-unclosed']),
    defect(['simulation-defect-cause0', 'simulation-defect-cause1']),
    defect(['simulation-defect-interleaved']),
  ];
  const input = [
    ...REAL_32_LINES.slice(0, 4),
    realError,
    ...duplicate,
    ...refused,
    ...unclosed,
    ...missingCause,
    ...interleaved,
  ];
  const result = matchPluginReports(input, { expected: expected });
  assert.deepEqual(result.unexpected, [realError, ...duplicate, ...refused, ...unclosed, ...missingCause, ...interleaved]);
  assert.deepEqual(result.unmatched, [
    defect(['simulation-defect-unclosed']),
    defect(['simulation-defect-cause0', 'simulation-defect-cause1']),
    defect(['simulation-defect-interleaved']),
  ]);
});

test('matchPluginReports consumes a declared report by its subject and kind, once', () => {
  const modFault = [
    '[auto-compact-for-claude] conversation agent-1 ObserverModFault [Error]: Claude observer fault in launch launch-1: request.parse unreadable: not valid JSON (fault fault-1)',
    '    at ObserverModFault (server/model.ts:1:1) {',
    "  launchId: 'launch-1',",
    "  stage: 'request.parse'",
    '}',
  ];
  const reuse = [
    '[auto-compact-for-claude] conversation agent-1 ObserverFileFault [Error]: Claude observer request could not be read',
    '    at readRequest (server/observer.ts:1:1) {',
    "  path: '/observers/launch-1/request.json',",
    '  [cause]: SyntaxError: Unexpected token',
    '}',
  ];
  const declared = [
    { subject: 'conversation agent-1', kind: 'ObserverModFault', markers: ['request.parse'] },
    { subject: 'conversation agent-1', kind: 'ObserverFileFault', markers: ['could not be read', 'request.json'] },
  ];
  assert.deepEqual(matchPluginReports([...modFault, ...reuse], { expected: declared }), { unexpected: [], unmatched: [] });
  // Under another subject, of another kind, or a second time, a report is not the declared one.
  const elsewhere = modFault[0].replace('conversation agent-1', 'conversation agent-2');
  const result = matchPluginReports([elsewhere, ...modFault.slice(1), ...modFault, ...modFault],
    { expected: [declared[0], declared[1]] });
  assert.deepEqual(result.unexpected, [elsewhere, ...modFault.slice(1), modFault[0], ...modFault.slice(1)]);
  assert.deepEqual(result.unmatched, [declared[1]], 'a declared report that never came fails the run');
});

test('matchPluginReports accepts a declared report under any subject it names', () => {
  const line = subject => `[auto-compact-for-claude] ${subject} ObserverModFault [Error]: request.parse unreadable { launchId: 'launch-1' }`;
  const declared = () => ({ subject: ['conversation agent-1', 'observer folder abc'], kind: 'ObserverModFault', markers: ['request.parse'] });
  for (const subject of ['conversation agent-1', 'observer folder abc'])
    assert.deepEqual(matchPluginReports([line(subject)], { expected: [declared()] }), { unexpected: [], unmatched: [] }, subject);
  assert.deepEqual(matchPluginReports([line('conversation agent-2')], { expected: [declared()] }),
    { unexpected: [line('conversation agent-2')], unmatched: [declared()] });
});

test('matchPluginReports reads the kind from the report\'s own header, not from a cause inside it', () => {
  const wrapped = [
    '[auto-compact-for-claude] conversation agent-1 TypeError: request.parse could not be handled',
    '    at handle (server/scheduler.ts:1:1) {',
    '  [cause]: ObserverModFault [Error]: Claude observer fault in launch launch-1: request.parse unreadable',
    '}',
  ];
  const declared = { subject: 'conversation agent-1', kind: 'ObserverModFault', markers: ['request.parse'] };
  assert.deepEqual(matchPluginReports(wrapped, { expected: [declared] }), { unexpected: wrapped, unmatched: [declared] });
  // A report whose name differs from its class is printed with the class beside it, or bracketed without a stack.
  const bracketed = ['[auto-compact-for-claude] conversation agent-1 [ObserverModFault [Error]: request.parse unreadable] {',
    "  launchId: 'launch-1'", '}'];
  assert.deepEqual(matchPluginReports(bracketed, { expected: [declared] }), { unexpected: [], unmatched: [] });
});

test('matchPluginReports takes no report cut short for a declared one, and ends a report where its fields close', () => {
  const modFault = [
    '[auto-compact-for-claude] conversation agent-1 ObserverModFault [Error]: Claude observer fault in launch launch-1: request.parse unreadable: not valid JSON (fault fault-1)',
    '    at ObserverModFault (server/model.ts:1:1) {',
    "  launchId: 'launch-1',",
    "  stage: 'request.parse'",
    '}',
  ];
  const declared = () => ({ subject: 'conversation agent-1', kind: 'ObserverModFault', markers: ['request.parse'] });
  // Only its first line, or its first line and stack, came.
  for (const cut of [modFault.slice(0, 1), modFault.slice(0, 2)])
    assert.deepEqual(matchPluginReports(cut, { expected: [declared()] }), { unexpected: cut, unmatched: [declared()] },
      `${cut.length} lines`);
  // Indented output after a whole report is not part of it.
  const stray = '  indented output from elsewhere';
  assert.deepEqual(matchPluginReports([...modFault, stray], { expected: [declared()] }), { unexpected: [stray], unmatched: [] });
});

test('pluginLogEntries reads the plugin\'s output from a daemon log, and no other entry naming the plugin', () => {
  const entry = (fields) => JSON.stringify({ level: 30, module: 'plugins', ...fields });
  const text = [
    entry({ pluginId: 'auto-compact-for-claude', sequence: 1, stream: 'stdout', message: '[paseo] Loading plugin', msg: 'Plugin output' }),
    entry({ pluginId: 'auto-compact-for-claude', methods: ['auto-compact.list'], msg: 'Plugin registered methods' }),
    'not a JSON line',
    entry({ pluginId: 'another-plugin', sequence: 1, stream: 'stderr', message: 'elsewhere', msg: 'Plugin output' }),
    entry({ pluginId: 'auto-compact-for-claude', sequence: 2, stream: 'stderr', message: 'a report', msg: 'Plugin output' }),
  ].map(line => `${line}\n`).join('');
  const read = log => pluginLogEntries(log).map(({ sequence, stream, message }) => [sequence, stream, message]);
  assert.deepEqual(read(text), [[1, 'stdout', '[paseo] Loading plugin'], [2, 'stderr', 'a report']]);
  // The daemon is still writing its last line: it is not read yet.
  assert.deepEqual(read(`${text}{"pluginId":"auto-compact-for-claude","sequ`), read(text));
  // A line that has ended and does not parse is a broken log.
  assert.throws(() => pluginLogEntries(`${text}{"pluginId":\n`), SyntaxError);
});

// Paseo's plugin log entries as getPluginLogs returns them, numbered in one daemon.
const logged = (...sequences) => sequences.map(sequence => ({ sequence, stream: 'stderr', message: `line ${sequence}` }));
// The daemons of one run, in order: `read` returns the running one's log (or
// rejects with it, when it is an error), and `restart` moves to the next one.
function daemons(...logs) {
  let running = 0;
  return {
    read: async () => { const log = logs[running]; if (log instanceof Error) throw log; return log; },
    restart() { running++; },
    replace(log) { logs[running] = log; },
  };
}

test('the plugin log of a run is every daemon\'s whole log, in the order the daemons ran', async () => {
  const run = daemons(logged(1, 2), logged(), logged(1, 2, 3));
  const log = pluginLogOfRun(run.read);
  await log.daemonEnding(); run.restart();
  await log.daemonEnding(); run.restart();
  assert.deepEqual(await log.entries(), [...logged(1, 2), ...logged(1, 2, 3)]);
  assert.deepEqual(await pluginLogOfRun(daemons(logged()).read).entries(), [], 'a run that logged nothing');
});

test('a daemon\'s log that is not whole fails the run\'s log, naming the daemon and the first sequence it lacks', async () => {
  // A tail that lost its start (Paseo keeps a bounded tail), a gap, and a
  // sequence that starts again (a replaced worker).
  for (const [sequences, expected, found] of [[[3, 4, 5], 1, 3], [[1, 3], 2, 3], [[1, 2, 1, 2], 3, 1]]) {
    const ending = daemons(logged(...sequences));
    await assert.rejects(pluginLogOfRun(ending.read).daemonEnding(),
      sameAs(anInstanceOf(PluginLogIncomplete, { daemon: 1, expected, found })), `ending: ${sequences}`);
    const running = daemons(logged(1), logged(...sequences));
    const log = pluginLogOfRun(running.read);
    await log.daemonEnding(); running.restart();
    await assert.rejects(log.entries(), sameAs(anInstanceOf(PluginLogIncomplete, { daemon: 2, expected, found })),
      `running: ${sequences}`);
  }
});

test('a read of a daemon\'s log that fails fails the run\'s log with that failure, and a retry keeps that daemon once', async () => {
  const failure = new Error('the daemon did not answer');
  const run = daemons(logged(1), failure, logged(1, 2));
  const log = pluginLogOfRun(run.read);
  await log.daemonEnding(); run.restart();
  await assert.rejects(log.daemonEnding(), error => error === failure);
  await assert.rejects(log.entries(), error => error === failure, 'the running daemon read the same way');
  run.replace(logged(1, 2, 3));
  await log.daemonEnding(); run.restart();
  assert.deepEqual(await log.entries(), [...logged(1), ...logged(1, 2, 3), ...logged(1, 2)],
    'the daemon kept before the failure, the one ending after its retry once, then the running one');
});

test('a daemon log file that cannot be read fails the read, never reads as a log with no errors', async (t) => {
  const folder = await cleanupScope(t).folder('compact-plugin-log-');
  const log = join(folder, 'daemon.log');
  await writeFile(log, JSON.stringify({ pluginId: 'auto-compact-for-claude', sequence: 1, stream: 'stderr',
    message: 'a report', msg: 'Plugin output' }) + '\n');
  assert.deepEqual(await pluginStderr(log), ['a report']);
  await assert.rejects(pluginStderr(join(folder, 'missing.log')), error => error?.code === 'ENOENT');
});

test('no check starts once the run is interrupted, though the check before it passed', async () => {
  const controller = new AbortController();
  const interrupt = new Error('interrupted');
  const ran = [];
  const report = { checks: [] };
  const checks = [
    { name: 'first', run: async () => { ran.push('first'); controller.abort(interrupt); } },
    { name: 'second', run: async () => { ran.push('second'); } },
  ];
  // A scope stand-in: the run's signal, and the clock its durations are read from.
  const scope = { signal: controller.signal, run: { clock: fakeHarnessClock() } };
  await assert.rejects(runChecks(checks, report, scope), error => error === interrupt);
  assert.deepEqual(ran, ['first']);
  assert.deepEqual(report.checks.map(({ name, result }) => [name, result]), [['first', 'passed']]);
});
