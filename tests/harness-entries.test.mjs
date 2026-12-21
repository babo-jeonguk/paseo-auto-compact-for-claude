import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile, readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanupScope } from './support/scope.ts';

const plugin = join(dirname(fileURLToPath(import.meta.url)), '..');
// Every simulation and E2E entry point a package script starts, with the
// Node flags it starts it with. CI starts the same files the same way.
const scripts = Object.values(JSON.parse(await readFile(join(plugin, 'package.json'), 'utf8')).scripts);
const entries = new Map();
for (const script of scripts) {
  const words = script.split(' ');
  if (words[0] !== 'node') continue;
  const at = words.findIndex(word => /^tests\/(simulation|e2e)\/[^/]+\.mjs$/.test(word));
  if (at > 0) entries.set(words[at], words.slice(1, at));
}
// The focused tools no package script starts, with the flags docs/testing.md
// starts them with.
const focused = new Map(['tests/simulation/restart-reconnect.mjs', 'tests/simulation/lifecycle.mjs',
  'tests/simulation/browser.mjs'].map(entry => [entry, ['--no-maglev']]));

test('the package scripts start the simulation and E2E entry points this test knows', () => {
  assert.deepEqual([...entries.keys()].sort(), ['tests/e2e/android.mjs', 'tests/e2e/desktop.mjs', 'tests/e2e/run.mjs',
    'tests/simulation/bundle.mjs', 'tests/simulation/matrix.mjs', 'tests/simulation/run.mjs']);
});

// --help answers only once every module the entry imports has loaded, so a
// product module its graph cannot load fails here, as it would in CI.
for (const [entry, flags] of [...entries, ...focused])
  test(`${entry} loads every module it imports when started as its callers start it`, async (t) => {
    const scope = cleanupScope(t);
    const { stdout } = await scope.run(process.execPath, [...flags, join(plugin, entry), '--help'], { timeout: 30_000 });
    assert.ok(stdout.trim().length > 0, `${entry} prints how to run it`);
  });

// A tool a focused runner cannot find fails its setup inside the check loop,
// like any other setup failure: the run writes its report, which names the
// failure, runs no check, and the process exits 1. The report folder is the
// test's own, so no earlier report can stand in for it.
const unfound = [
  ['tests/simulation/browser.mjs', folder => ['--playwright', join(folder, 'absent', 'index.mjs'), '--browser', join(folder, 'absent-chromium'),
    '--report-dir', folder], folder => join(folder, 'browser-0.16.2'), /absent/],
  ['tests/simulation/restart-reconnect.mjs', folder => ['--tools', folder, '--suite', 'completed', '--report-dir', folder], folder => folder, /ToolsAbsent/],
  ['tests/simulation/restart-reconnect.mjs', folder => ['--suite', 'browser', '--browser', join(folder, 'absent-chromium'), '--report-dir', folder],
    folder => folder, /ENOENT[\s\S]*absent-chromium/],
];
for (const [entry, args, reportOf, cause] of unfound)
  test(`${entry} reports a tool it cannot find as its setup failure (${cause.source})`, async (t) => {
    const scope = cleanupScope(t);
    const folder = await scope.folder('compact-entry-tools-');
    const failed = await scope.run(process.execPath, ['--no-maglev', join(plugin, entry), ...args(folder)], { timeout: 60_000 })
      .then(() => assert.fail(`${entry} succeeded without its tool`), error => error);
    assert.equal(failed.code, 1);
    const report = JSON.parse(await readFile(join(reportOf(folder), 'report.json'), 'utf8'));
    assert.deepEqual(report.failures.map(({ phase }) => phase), ['setup']);
    assert.match(report.failures[0].error, cause);
    assert.ok(report.checks.length > 0 && report.checks.every(({ result }) => result === 'not-run'), 'no check ran');
  });

// An option with nothing after it, or with another option after it, is a usage
// error of the command, before any run starts: no report is written.
for (const [entry, args] of [
  ['tests/simulation/browser.mjs', folder => ['--playwright', '--browser', 'chromium', '--report-dir', folder]],
  ['tests/simulation/browser.mjs', folder => ['--report-dir', folder, '--playwright', 'index.mjs', '--browser']],
  ['tests/simulation/restart-reconnect.mjs', folder => ['--suite', 'browser', '--browser', '--report-dir', folder]],
  ['tests/simulation/lifecycle.mjs', folder => ['reload', '--report-dir', folder, '--paseo']],
  ['tests/simulation/run.mjs', folder => ['--report-dir', folder, '--tools', '--paseo', '0.16.2']],
  ['tests/e2e/run.mjs', folder => ['--report-dir', folder, '--claude', '--paseo', '0.16.2']],
  // One that comes late, or repeats an option already given, is refused too.
  ['tests/simulation/browser.mjs', folder => ['--playwright', 'index.mjs', '--browser', 'chromium', '--report-dir', folder, '--browser']],
  ['tests/simulation/restart-reconnect.mjs', folder => ['--suite', 'completed', '--report-dir', folder, '--minimal-builtins', '--suite']],
  ['tests/simulation/lifecycle.mjs', folder => ['reload', '--report-dir', folder, '--report-dir']],
  ['tests/simulation/run.mjs', folder => ['--report-dir', folder, '--expect-claude']],
])
  test(`${entry} refuses ${args('<folder>').join(' ')}: an option without its value`, async (t) => {
    const scope = cleanupScope(t);
    const folder = await scope.folder('compact-entry-options-');
    const failed = await scope.run(process.execPath, ['--no-maglev', join(plugin, entry), ...args(folder)], { timeout: 60_000 })
      .then(() => assert.fail(`${entry} took an option for a value`), error => error);
    assert.notEqual(failed.code, 0);
    assert.match(failed.stderr, /Missing value: --/);
    assert.deepEqual(await readdir(folder), []);
  });

for (const [entry, args] of [
  ['tests/simulation/browser.mjs', folder => ['--playwright', 'index.mjs', '--browser', 'chromium', '--report-dir', folder, '--brwser', 'x']],
  ['tests/simulation/restart-reconnect.mjs', folder => ['--suite', 'completed', '--report-dir', folder, '--brwser', 'x']],
  ['tests/simulation/lifecycle.mjs', folder => ['reload', '--report-dir', folder, '--brwser', 'x']],
  ['tests/simulation/run.mjs', folder => ['--report-dir', folder, '--brwser', 'x']],
  ['tests/e2e/run.mjs', folder => ['--report-dir', folder, '--brwser', 'x']],
])
  test(`${entry} refuses an option it does not have`, async (t) => {
    const scope = cleanupScope(t);
    const folder = await scope.folder('compact-entry-options-');
    const failed = await scope.run(process.execPath, ['--no-maglev', join(plugin, entry), ...args(folder)], { timeout: 60_000 })
      .then(() => assert.fail(`${entry} took an unknown option`), error => error);
    assert.notEqual(failed.code, 0);
    assert.match(failed.stderr, /Unknown option: --brwser/);
    assert.deepEqual(await readdir(folder), []);
  });
