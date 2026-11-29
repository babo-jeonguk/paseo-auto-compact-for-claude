import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { inspect } from 'node:util';
import { cleanupScope } from './support/scope.ts';
import { GH_STDERR } from './support/watch-faults.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const faults = fileURLToPath(new URL('./support/watch-faults.mjs', import.meta.url));
const TAGS_URL = 'https://registry.npmjs.org/-/package/@getpaseo%2Fcli/dist-tags';
// A dry run with both dependencies faked ends within a second or two (most of
// it loading tsx); this bounds only a hung child.
const WATCH_MS = 30_000;

// The watch reports which of its dependencies failed by the failure's type and
// fields, which the run's log shows.
async function failedRun(t, fault) {
  const scope = cleanupScope(t);
  const failure = await scope.run(process.execPath,
    ['--import', 'tsx', '--import', faults, 'scripts/watch-paseo-release.ts', '--dry-run'],
    { cwd: root, timeout: WATCH_MS, env: { ...process.env, WATCH_FAULT: fault } }).then(() => null, (error) => error);
  assert.equal(failure?.code, 1, 'the run fails');
  return failure.stderr;
}

test('a failed gh call fails the watch with its own type, naming the command and what gh printed', async (t) => {
  const logged = await failedRun(t, 'gh');
  assert.ok(logged.includes(`GhCommandFailed: gh issue list failed: ${GH_STDERR}`), logged);
  assert.ok(logged.includes(`stderr: ${inspect(`${GH_STDERR}\n`)}`), logged);
  assert.ok(logged.includes("'issue',") && logged.includes("'list',"), logged);
});

test('a registry that answers with an error status fails the watch with its own type, naming the status and URL', async (t) => {
  const logged = await failedRun(t, 'registry');
  assert.ok(logged.includes('RegistryError: npm registry answered 503'), logged);
  assert.ok(logged.includes('status: 503'), logged);
  assert.ok(logged.includes(`url: ${inspect(TAGS_URL)}`), logged);
});
