import assert from 'node:assert/strict';
import { test } from 'node:test';
import { copyFile, mkdir, realpath, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, relative } from 'node:path';
import { resolveClaude } from '../simulation/execution.mjs';
import { realClock } from '../simulation/real-clock.mjs';
import { runHarness } from '../simulation/scope.mjs';
import { fakeProcess } from '../support/check-loop.mjs';
import { anInstanceOf, assertSame } from '../support/same.ts';
import { cleanupScope } from '../support/scope.ts';

const windows = process.platform === 'win32';

// A tools folder whose Claude package holds this Node under Claude's name, so
// it prints Node's version, which the package's own does not match.
async function toolsWithClaude(t) {
  const folder = await realpath(await cleanupScope(t).folder('compact-claude-'));
  const home = join(folder, 'node_modules', `@anthropic-ai/claude-code-${process.platform}-${process.arch}`);
  const binary = join(home, windows ? 'claude.exe' : 'claude');
  await mkdir(home, { recursive: true });
  await writeFile(join(folder, 'package.json'), '{}');
  await writeFile(join(home, 'package.json'), JSON.stringify({ version: '0.0.0' }));
  await (windows ? copyFile : symlink)(process.execPath, binary);
  return { folder, binary, tools: createRequire(join(folder, 'package.json')) };
}

// What a run of its own finds, and how that run ended. Its leak check asks the
// real system about the command it ran.
async function find(tools, named) {
  let found;
  const host = Object.assign(fakeProcess(), { kill: process.kill.bind(process) });
  const { failures } = await runHarness(async scope => { found = await resolveClaude(scope, tools, named); },
    { clock: realClock, process: host, publish: () => {} });
  return { found, failures };
}

test('a run uses the Claude it is given, else the tools folder\'s, by its full path and the version it prints', async (t) => {
  const { tools, binary } = await toolsWithClaude(t);
  // Without a package there is no other Claude to have been asked.
  const empty = createRequire(join(await cleanupScope(t).folder('compact-claude-'), 'package.json'));
  for (const [folder, named, expected] of [[empty, relative(process.cwd(), process.execPath), process.execPath],
    [tools, undefined, binary], [tools, '', binary]])
    assert.deepEqual(await find(folder, named), { found: { binary: expected, version: process.version }, failures: [] }, `named ${named}`);
});

test('a Claude that is named but absent fails the run instead of giving way to the installed one', async (t) => {
  const { tools, folder } = await toolsWithClaude(t);
  const path = join(folder, 'absent');
  const { found, failures } = await find(tools, path);
  assert.equal(found, undefined);
  assertSame(failures, [{ phase: 'work', error: anInstanceOf(Error, { code: 'ENOENT', path }) }]);
});
