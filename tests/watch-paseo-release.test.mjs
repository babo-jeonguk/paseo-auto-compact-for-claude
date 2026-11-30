import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { inspect } from 'node:util';
import { cleanupScope } from './support/scope.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
// `--import` takes a module specifier, so on Windows a path must be a file URL.
const faults = new URL('./support/watch-faults.mjs', import.meta.url).href;
const TAGS_URL = 'https://registry.npmjs.org/-/package/@getpaseo%2Fcli/dist-tags';
// What the faked gh prints when it fails; the preload reads it from the child's environment.
const GH_STDERR = 'gh: authentication required';
// A dry run with both dependencies faked ends within a second or two (most of
// it loading tsx); this bounds only a hung child.
const WATCH_MS = 30_000;

// The watch reports which of its dependencies failed by the failure's type and
// fields, which the run's log shows.
async function failedRun(t, fault) {
  const scope = cleanupScope(t);
  const failure = await scope.run(process.execPath,
    ['--import', 'tsx', '--import', faults, 'scripts/watch-paseo-release.ts', '--dry-run'],
    { cwd: root, timeout: WATCH_MS, env: { ...process.env, WATCH_FAULT: fault, WATCH_GH_STDERR: GH_STDERR } }).then(() => null, (error) => error);
  assert.equal(failure?.code, 1, 'the run fails');
  return failure.stderr;
}

test('a failed gh call fails the watch with its own type, naming the command and what gh printed', async (t) => {
  const logged = await failedRun(t, 'gh');
  assert.ok(logged.includes('GhCommandFailed: '), logged);
  assert.ok(logged.includes(`stderr: ${inspect(`${GH_STDERR}\n`)}`), logged);
  assert.ok(logged.includes("'issue',") && logged.includes("'list',"), logged);
});

test('a registry that answers with an error status fails the watch with its own type, naming the status and URL', async (t) => {
  const logged = await failedRun(t, 'registry');
  assert.ok(logged.includes('RegistryError: '), logged);
  assert.ok(logged.includes('status: 503'), logged);
  assert.ok(logged.includes(`url: ${inspect(TAGS_URL)}`), logged);
});
