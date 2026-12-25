import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PreflightMismatch, requireClaudeVersion } from '../simulation/execution.mjs';
import { anInstanceOf, sameAs } from '../support/same.ts';
import { cleanupScope } from '../support/scope.ts';

test('simulation cannot report another operating system as tested or count unrun cases as passed', async (t) => {
  const scope = cleanupScope(t);
  const reportDir = await scope.folder('compact-preflight-');
  const file = join(dirname(fileURLToPath(import.meta.url)), '../simulation/run.mjs');
  const expected = process.platform === 'win32' ? 'linux' : 'win32';
  // The runner's own folder lands in the child's temp directory, which the scope removes.
  await assert.rejects(scope.run(process.execPath, [file, '--expect-platform', expected,
    '--report-dir', reportDir], { timeout: 15_000 }), error => error.code === 1);
  const report = JSON.parse(await readFile(join(reportDir, 'paseo-0.16.2', 'report.json'), 'utf8'));
  assert.equal(report.platform, process.platform);
  assert.equal(report.result, 'failed');
  assert.deepEqual(report.mismatch, { check: 'platform', found: process.platform, expected });
  assert(report.checks.every(check => check.result === 'not-run'));
  assert.deepEqual(report.requests, []);
  assert.match(await readFile(join(reportDir, 'paseo-0.16.2', 'junit.xml'), 'utf8'), /<failure>/);
});

test('simulation fails a lane whose native Claude Code is not the expected version, before any scenario', async (t) => {
  const scope = cleanupScope(t);
  const reportDir = await scope.folder('compact-preflight-claude-');
  const tools = await scope.folder('compact-preflight-tools-');
  // A tools prefix holding only the 0.16.2 CLI's package.json resolves that version without installing anything.
  await mkdir(join(tools, 'node_modules', '@getpaseo', 'cli-0-16-2'), { recursive: true });
  await writeFile(join(tools, 'package.json'), '{}');
  await writeFile(join(tools, 'node_modules', '@getpaseo', 'cli-0-16-2', 'package.json'),
    JSON.stringify({ name: '@getpaseo/cli', version: '0.16.2' }));
  const file = join(dirname(fileURLToPath(import.meta.url)), '../simulation/run.mjs');
  // Node stands in for the native executable: its `--version` (v24…) is not the expected Claude Code version.
  await assert.rejects(scope.run(process.execPath, [file, '--paseo', '0.16.2', '--tools', tools,
    '--claude', process.execPath, '--expect-claude', '999.0.0', '--report-dir', reportDir], { timeout: 60_000 }),
  error => error.code === 1);
  const report = JSON.parse(await readFile(join(reportDir, 'paseo-0.16.2', 'report.json'), 'utf8'));
  assert.equal(report.result, 'failed');
  assert.equal(report.claude, process.version);
  assert.deepEqual(report.mismatch, { check: 'claude', found: process.version, expected: '999.0.0' });
  assert(report.checks.every(check => check.result === 'not-run'));
  assert.deepEqual(report.requests, []);
});

test('the native version check reads the version from Claude Code\'s own `--version` output', () => {
  assert.equal(requireClaudeVersion('999.0.0 (Claude Code)\n', '999.0.0'), '999.0.0');
  assert.throws(() => requireClaudeVersion('999.0.1 (Claude Code)\n', '999.0.0'),
    sameAs(anInstanceOf(PreflightMismatch, { name: 'PreflightMismatch', check: 'claude', found: '999.0.1', expected: '999.0.0' })));
});
