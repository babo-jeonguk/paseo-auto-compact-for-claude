// Runs a CI script (scripts/*.ts) in a child with a fake-exec preload and an
// isolated environment, and checks the two things every such test must state:
// the exit code and the exact commands the run issued, in order. `calls` is
// required, so no test can leave unexpected or missing writes unchecked.
// Resolves with the output and each call's argv and stdin for further checks.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execCalls, isolatedEnv } from './isolated-env.mjs';
import { cleanupScope } from './scope.ts';

const root = fileURLToPath(new URL('../..', import.meta.url));
// A faked CLI run ends within a couple seconds (most of it loading tsx); this bounds only a hung child.
const RUN_MS = 30_000;

export async function runCiScript(t, { script, preload, args, values = {}, code, calls }) {
  if (!Array.isArray(calls)) throw new TypeError('runCiScript needs the exact command list the run must issue');
  const scope = cleanupScope(t);
  const home = await scope.folder('ci-script-home-');
  const log = join(home, 'exec.jsonl');
  // A value given as undefined leaves that variable out of the child's environment.
  // The helper owns the call log: a test value cannot point it elsewhere and read back no calls.
  const env = Object.fromEntries(Object.entries(isolatedEnv(home, { ...values, FAKE_EXEC_LOG: log }))
    .filter(([, value]) => value !== undefined));
  const outcome = await scope.run(process.execPath, ['--import', 'tsx', '--import', preload, script, ...args],
    { cwd: root, timeout: RUN_MS, env }).then(output => ({ code: 0, ...output }), error => error);
  const text = await readFile(log, 'utf8').catch(error => (error.code === 'ENOENT' ? '' : Promise.reject(error)));
  const issued = execCalls(text, env.npm_execpath);
  assert.equal(outcome.code, code, outcome.stderr);
  assert.deepEqual(issued.map(call => call.argv), calls, 'the run issues exactly the expected commands');
  return { stdout: outcome.stdout, stderr: outcome.stderr, calls: issued };
}
