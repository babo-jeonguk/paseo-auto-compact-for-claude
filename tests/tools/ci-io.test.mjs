import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { isolatedEnv } from '../support/isolated-env.mjs';
import { cleanupScope } from '../support/scope.ts';

const root = fileURLToPath(new URL('../..', import.meta.url));
// `--import` takes a module specifier, so on Windows a path must be a file URL.
const faults = new URL('../support/claude-update-faults.mjs', import.meta.url).href;
// A child that only loads tsx and runs one command ends within seconds; this bounds only a hung child.
const CHILD_MS = 30_000;

// Runs `code` as an ES module in a child (with tsx, from the plugin root); the
// code prints, as JSON, how the command it starts settled.
async function settle(t, code, preload, values = {}) {
  const scope = cleanupScope(t);
  const home = await scope.folder('ci-io-home-');
  const { stdout } = await scope.run(process.execPath, ['--import', 'tsx', ...preload, '--input-type=module', '-e', code],
    { cwd: root, timeout: CHILD_MS, env: isolatedEnv(home, { FAKE_EXEC_LOG: join(home, 'exec.jsonl'), ...values }) });
  return JSON.parse(stdout);
}

// The child names the failure by type: `expected` is the class it must be an instance of.
const report = `
  try { await run(); console.log(JSON.stringify({ settled: 'resolved' })); }
  catch (error) {
    console.log(JSON.stringify({ expected: error instanceof expected, stderr: error.stderr, cause: error.cause?.code ?? null }));
  }`;

test('a command that exits before reading its input fails as that command, not as an unhandled pipe error', async (t) => {
  // Far more than a pipe buffer holds, so writing it to a child that exits
  // without reading fails the write (EPIPE) while the child's exit is reported.
  const code = `
    import { ExternalCommandFailed as expected, runCommand } from './scripts/ci-io.ts';
    const run = () => runCommand(process.execPath, ['-e', "process.stderr.write('refused'); process.exit(3)"], 'x'.repeat(4 * 1024 * 1024));
    ${report}`;
  assert.deepEqual(await settle(t, code, []), { expected: true, stderr: 'refused', cause: 3 });
});

test('a command whose input could not be written fails even when it exits 0', async (t) => {
  const code = `
    import { GhCommandFailed as expected, gh } from './scripts/ci-io.ts';
    const run = () => gh(['issue', 'comment', '1', '--body-file', '-'], 'body');
    ${report}`;
  assert.deepEqual(await settle(t, code, ['--import', faults], { FAKE_EXEC_STDIN_ERROR: 'issue comment' }), {
    expected: true,
    stderr: '',
    cause: 'EPIPE',
  });
});
