import assert from 'node:assert/strict';
import { test } from 'node:test';
import { filterPluginStderr, shutdownNoise } from './e2e/common.mjs';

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

const EXPECTED_FIVE = [
  { markers: ['simulation-defect-1111'] },
  { markers: ['simulation-defect-2222'] },
  { markers: ['simulation-defect-3000', 'simulation-defect-3001', 'simulation-defect-3002', 'simulation-defect-3003', 'simulation-defect-3004', 'simulation-defect-3005'] },
  { markers: ['simulation-defect-4444'] },
  { markers: ['simulation-defect-5555'] },
];

test('filterPluginStderr consumes exact multi-line simulation defect blocks without mutating input', () => {
  const snapshot = structuredClone(EXPECTED_FIVE);
  const result = filterPluginStderr(REAL_32_LINES, { ignore: [shutdownNoise], expectedClientDefects: EXPECTED_FIVE });
  assert.deepEqual(result, { unexpected: [], unmatched: [] });
  assert.deepEqual(EXPECTED_FIVE, snapshot);

  // Also works when Paseo emits multi-line entries unsplit.
  const combined = [REAL_32_LINES.join('\n')];
  assert.deepEqual(filterPluginStderr(combined, { expectedClientDefects: EXPECTED_FIVE }), { unexpected: [], unmatched: [] });
});

test('filterPluginStderr consumes single-line defect entries and pre-filters ignored shutdown lines', () => {
  const lines = [
    '[auto-compact-for-claude] client simulation ClientDefect [Error]: simulation-defect-single { code: null }',
    '[auto-compact-for-claude] client simulation [ClientDefect [Error]: simulation-defect-split] {',
    'Lifecycle hook agent.close.after failed: Plugin process exited with code 0',
    '  code: null',
    '}',
  ];
  const expected = [{ markers: ['simulation-defect-single'] }, { markers: ['simulation-defect-split'] }];
  assert.deepEqual(filterPluginStderr(lines, { ignore: [shutdownNoise], expectedClientDefects: expected }), { unexpected: [], unmatched: [] });
});

test('filterPluginStderr preserves real errors, duplicates, refused defects and incomplete blocks', () => {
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
    { markers: ['simulation-defect-1111'] },
    { markers: ['simulation-defect-unclosed'] },
    { markers: ['simulation-defect-cause0', 'simulation-defect-cause1'] },
    { markers: ['simulation-defect-interleaved'] },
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
  const result = filterPluginStderr(input, { ignore: [shutdownNoise], expectedClientDefects: expected });
  assert.deepEqual(result.unexpected, [realError, ...duplicate, ...refused, ...unclosed, ...missingCause, ...interleaved]);
  assert.deepEqual(result.unmatched, [
    { markers: ['simulation-defect-unclosed'] },
    { markers: ['simulation-defect-cause0', 'simulation-defect-cause1'] },
    { markers: ['simulation-defect-interleaved'] },
  ]);
});
