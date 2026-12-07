// Runs a CI script in a child with a fake-exec preload and an isolated
// environment, and checks what every such test must state: the exact commands
// the run issued, in order, and how it ended. `calls` is required, so no test
// can leave unexpected or missing writes unchecked.
//
// `runCiScript` calls the script module's `main` through `ci-entry.mjs`: a run
// either resolves or fails with `error: { from, type, fields }`, the export of
// `from` it must be an instance of and the fields it must carry. Nothing reads
// what the script printed to tell failures apart. `runCiEntry` starts a real
// entry file, as the workflows do, and checks only its exit code and calls.
// Both resolve with the output and each call's argv and stdin for further checks.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deserialize } from 'node:v8';
import { execCalls, isolatedEnv } from './isolated-env.mjs';
import { cleanupScope } from './scope.ts';

const root = fileURLToPath(new URL('../..', import.meta.url));
const entry = fileURLToPath(new URL('./ci-entry.mjs', import.meta.url));
// A faked CLI run ends within a couple seconds (most of it loading tsx); this bounds only a hung child.
const RUN_MS = 30_000;

const readMissing = (path, read) => read(path).catch(error => (error.code === 'ENOENT' ? undefined : Promise.reject(error)));

// The helper owns the call log and the result file: a test value cannot point
// them elsewhere and read back nothing.
async function runChild(t, { file, preload, args, values, calls, owned = {} }) {
  if (!Array.isArray(calls)) throw new TypeError('a CI script run needs the exact command list it must issue');
  const scope = cleanupScope(t);
  const home = await scope.folder('ci-script-home-');
  const log = join(home, 'exec.jsonl');
  const result = join(home, 'result.bin');
  // A value given as undefined leaves that variable out of the child's environment.
  const env = Object.fromEntries(Object.entries(isolatedEnv(home,
    { ...values, ...owned, FAKE_EXEC_LOG: log, CI_RESULT_FILE: result }))
    .filter(([, value]) => value !== undefined));
  const outcome = await scope.run(process.execPath, ['--import', 'tsx', '--import', preload, file, ...args],
    { cwd: root, timeout: RUN_MS, env }).then(output => ({ code: 0, ...output }), error => error);
  const issued = execCalls(await readMissing(log, path => readFile(path, 'utf8')) ?? '', env.npm_execpath);
  assert.deepEqual(issued.map(call => call.argv), calls, 'the run issues exactly the expected commands');
  const settled = await readMissing(result, path => readFile(path));
  return { outcome, issued, settled: settled === undefined ? undefined : deserialize(settled) };
}

export async function runCiScript(t, { module, preload, args, values = {}, calls, error }) {
  const expected = error === undefined ? undefined
    : JSON.stringify({ from: error.from, type: error.type, keys: Object.keys(error.fields) });
  const { outcome, issued, settled } = await runChild(t,
    { file: entry, preload, args: [module, ...args], values, calls, owned: { CI_EXPECTED_ERROR: expected } });
  const { inspected, ...ended } = settled ?? { inspected: outcome.stderr };
  assert.deepEqual(ended, error === undefined ? { outcome: 'resolved' }
    : { outcome: 'rejected', type: error.type, fields: error.fields }, inspected);
  assert.equal(outcome.code, error === undefined ? 0 : 1, outcome.stderr);
  return { stdout: outcome.stdout, stderr: outcome.stderr, calls: issued };
}

export async function runCiEntry(t, { entry: file, preload, args, values = {}, code, calls }) {
  const { outcome, issued } = await runChild(t, { file, preload, args, values, calls });
  assert.equal(outcome.code, code, outcome.stderr);
  return { stdout: outcome.stdout, stderr: outcome.stderr, calls: issued };
}
