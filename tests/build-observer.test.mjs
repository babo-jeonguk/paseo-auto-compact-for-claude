import assert from 'node:assert/strict';
import { test } from 'node:test';
import { realpathSync } from 'node:fs';
import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspect } from 'node:util';
import { cleanupScope } from './support/scope.ts';

const script = fileURLToPath(new URL('../scripts/build-observer.mjs', import.meta.url));
// Building or checking a small bundle takes well under a second; this bounds
// only a hung child.
const BUILD_MS = 15_000;
// Node runs a script from its real path, as `realpathSync` gives it, so the
// bundle the script names is under the real temp folder (on macOS, /var is a
// link to /private/var).
const realFolder = async (scope) => realpathSync(await scope.folder('compact-build-observer-'));

test('the observer bundle check fails with its own type naming the stale bundle, and passes once it is built', async (t) => {
  const scope = cleanupScope(t);
  const root = await realFolder(scope);
  await mkdir(join(root, 'scripts'));
  await mkdir(join(root, 'server'));
  const copy = join(root, 'scripts', 'build-observer.mjs');
  await copyFile(script, copy);
  await writeFile(join(root, 'server', 'observer-source.mjs'), 'export const source = 1;\n');
  const bundle = join(root, 'server', 'observer-assets.generated.ts');
  await writeFile(bundle, '// an older build\n');
  const check = () => scope.run(process.execPath, [copy, '--check'], { timeout: BUILD_MS });
  const stale = await check().then(() => null, (error) => error);
  assert.equal(stale?.code, 1, 'a stale bundle fails the check');
  // The uncaught failure is printed with its type and the bundle it names.
  assert.ok(stale.stderr.includes('StaleObserverBundle: '), stale.stderr);
  assert.ok(stale.stderr.includes(`path: ${inspect(bundle)}`), stale.stderr);
  await scope.run(process.execPath, [copy], { timeout: BUILD_MS });
  await check();
});

test('a bundle the check cannot read fails the check with the read failure, not as stale', async (t) => {
  const scope = cleanupScope(t);
  const root = await realFolder(scope);
  await mkdir(join(root, 'scripts'));
  await mkdir(join(root, 'server'));
  const copy = join(root, 'scripts', 'build-observer.mjs');
  await copyFile(script, copy);
  await writeFile(join(root, 'server', 'observer-source.mjs'), 'export const source = 1;\n');
  // A folder where the bundle should be cannot be read as a file on any platform.
  await mkdir(join(root, 'server', 'observer-assets.generated.ts'));
  const failed = await scope.run(process.execPath, [copy, '--check'], { timeout: BUILD_MS }).then(() => null, (error) => error);
  assert.equal(failed?.code, 1, 'the check fails');
  assert.ok(failed.stderr.includes(`code: ${inspect('EISDIR')}`), failed.stderr);
  assert.ok(!failed.stderr.includes('StaleObserverBundle'), failed.stderr);
});

test('a missing bundle fails the check as stale', async (t) => {
  const scope = cleanupScope(t);
  const root = await realFolder(scope);
  await mkdir(join(root, 'scripts'));
  await mkdir(join(root, 'server'));
  const copy = join(root, 'scripts', 'build-observer.mjs');
  await copyFile(script, copy);
  await writeFile(join(root, 'server', 'observer-source.mjs'), 'export const source = 1;\n');
  const failed = await scope.run(process.execPath, [copy, '--check'], { timeout: BUILD_MS }).then(() => null, (error) => error);
  assert.equal(failed?.code, 1, 'the check fails');
  assert.ok(failed.stderr.includes('StaleObserverBundle: '), failed.stderr);
  assert.ok(failed.stderr.includes(`path: ${inspect(join(root, 'server', 'observer-assets.generated.ts'))}`), failed.stderr);
});
