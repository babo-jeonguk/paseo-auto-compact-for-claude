import assert from 'node:assert/strict';
import { test } from 'node:test';
import { realpathSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { inspect } from 'node:util';
import { cleanupScope } from '../support/scope.ts';

// The repository's own generator, run against inputs and an output in a
// temporary folder (`--root`), so it resolves its dependencies from the
// repository as `npm run build:observer` does.
const script = fileURLToPath(new URL('../../scripts/build-observer.mjs', import.meta.url));
// Building or checking a small bundle takes well under a second; this bounds
// only a hung child.
const BUILD_MS = 15_000;
// Node runs a script from its real path, as `realpathSync` gives it, so the
// bundle the script names is under the real temp folder (on macOS, /var is a
// link to /private/var).
const realFolder = async (scope) => realpathSync(await scope.folder('compact-build-observer-'));

// A small Mod source with the shape of the real one: it imports the shared
// queue and shared values by name, and registers with `on` and its configuration.
const SOURCE = [
  "import { createQueue } from '../../shared/queue.ts';",
  "import { SHARED_VALUE } from '../../shared/observer.ts';",
  'export function registerObserver(on, configuration) {',
  '  const queue = createQueue();',
  "  on('session.start', { queue: typeof queue.run, value: SHARED_VALUE, configuration });",
  '}',
  '',
].join('\n');
const QUEUE = 'export function createQueue(): { run(): void } {\n  return { run() {} };\n}\n';
const SHARED = '// A value the server and the Mod share.\nexport const SHARED_VALUE: number = 30_000;\n';
const GENERATOR = '// The generator as the inputs see it.\n';

// The four inputs under `root`, as the repository lays them out.
async function inputs(root, { source = SOURCE, queue = QUEUE, shared = SHARED } = {}) {
  for (const folder of ['scripts', 'server/observer', 'shared']) await mkdir(join(root, folder), { recursive: true });
  await writeFile(join(root, 'server', 'observer', 'observer-source.mjs'), source);
  await writeFile(join(root, 'shared', 'queue.ts'), queue);
  await writeFile(join(root, 'shared', 'observer.ts'), shared);
  await writeFile(join(root, 'scripts', 'build-observer.mjs'), GENERATOR);
}
const bundlePath = root => join(root, 'server', 'observer', 'observer-assets.generated.ts');
const build = (scope, root, ...args) =>
  scope.run(process.execPath, [script, '--root', root, ...args], { timeout: BUILD_MS });
const failure = (scope, root, ...args) => build(scope, root, ...args).then(() => null, (error) => error);
const assertStale = (failed, root, what) => {
  assert.equal(failed?.code, 1, `${what}: the check fails`);
  // The uncaught failure is printed with its type and the bundle it names.
  assert.ok(failed.stderr.includes('StaleObserverBundle: '), `${what}: ${failed.stderr}`);
  assert.ok(failed.stderr.includes(`path: ${inspect(bundlePath(root))}`), `${what}: ${failed.stderr}`);
};

test('the observer bundle check fails with its own type naming the stale bundle, and passes once it is built', async (t) => {
  const scope = cleanupScope(t);
  const root = await realFolder(scope);
  await inputs(root);
  await writeFile(bundlePath(root), '// an older build\n');
  assertStale(await failure(scope, root, '--check'), root, 'an older bundle');
  await build(scope, root);
  await build(scope, root, '--check');
});

test('a bundle the check cannot read fails the check with the read failure, not as stale', async (t) => {
  const scope = cleanupScope(t);
  const root = await realFolder(scope);
  await inputs(root);
  // A folder where the bundle should be cannot be read as a file on any platform.
  await mkdir(bundlePath(root));
  const failed = await failure(scope, root, '--check');
  assert.equal(failed?.code, 1, 'the check fails');
  assert.ok(failed.stderr.includes(`code: ${inspect('EISDIR')}`), failed.stderr);
  assert.ok(!failed.stderr.includes('StaleObserverBundle'), failed.stderr);
});

test('a missing bundle fails the check as stale', async (t) => {
  const scope = cleanupScope(t);
  const root = await realFolder(scope);
  await inputs(root);
  assertStale(await failure(scope, root, '--check'), root, 'a missing bundle');
});

test('a change to any input, even one that leaves the Mod the same, fails the check until the bundle is rebuilt', async (t) => {
  const scope = cleanupScope(t);
  const root = await realFolder(scope);
  const changes = {
    'the Mod source': ['server/observer/observer-source.mjs', SOURCE + '// a comment\n'],
    'the shared queue': ['shared/queue.ts', QUEUE + '// a comment\n'],
    // A type annotation leaves nothing in the Mod.
    'a shared value': ['shared/observer.ts', SHARED.replace(': number', '')],
    'the generator': ['scripts/build-observer.mjs', GENERATOR + '// changed\n'],
  };
  for (const [what, [path, text]] of Object.entries(changes)) {
    await inputs(root);
    await build(scope, root);
    await build(scope, root, '--check');
    await writeFile(join(root, path), text);
    assertStale(await failure(scope, root, '--check'), root, what);
    await build(scope, root);
    await build(scope, root, '--check');
  }
});

test('the generated Mod is one module with no imports that evaluates and registers with the shared code embedded', async (t) => {
  const scope = cleanupScope(t);
  const root = await realFolder(scope);
  await inputs(root);
  await build(scope, root);
  const { observerAsset } = await import(pathToFileURL(bundlePath(root)).href);
  assert.equal(observerAsset.version, createHash('sha256').update(observerAsset.source).digest('hex'),
    'the build is named by the hash of the Mod it ships');
  // Loaded from a folder with nothing beside it, as Claude loads it from a launch.
  const launch = await realFolder(scope);
  const register = join(launch, 'register.mjs');
  const configuration = { launchId: 'launch-1' };
  await writeFile(register, observerAsset.source + '\nexport function register(on) { registerObserver(on, ' +
    JSON.stringify(configuration) + '); }\n');
  const registered = [];
  (await import(pathToFileURL(register).href)).register((...args) => registered.push(args));
  assert.deepEqual(registered, [['session.start', { queue: 'function', value: 30_000, configuration }]]);
  // The same build from a checkout with other line endings.
  const crlf = await realFolder(scope);
  await inputs(crlf, Object.fromEntries(Object.entries({ source: SOURCE, queue: QUEUE, shared: SHARED })
    .map(([name, text]) => [name, text.replaceAll('\n', '\r\n')])));
  await writeFile(join(crlf, 'scripts', 'build-observer.mjs'), GENERATOR.replaceAll('\n', '\r\n'));
  await build(scope, crlf);
  assert.equal(await readFile(bundlePath(crlf), 'utf8'), await readFile(bundlePath(root), 'utf8'),
    'a checkout with CRLF line endings builds the same bundle');
});

// The payload is one module, so a shared value must keep its own name there:
// a local export list is dropped with the rest of the module's exports, and
// an export under another name, or a default one, has no name to keep.
test('a shared module may export its values in a list, but not under another name or as a default', async (t) => {
  const scope = cleanupScope(t);
  const listed = await realFolder(scope);
  await inputs(listed, { shared: 'const SHARED_VALUE: number = 30_000;\nexport { SHARED_VALUE };\n' });
  await build(scope, listed);
  const { observerAsset } = await import(pathToFileURL(bundlePath(listed)).href);
  const launch = await realFolder(scope);
  const register = join(launch, 'register.mjs');
  await writeFile(register, observerAsset.source + '\nexport function register(on) { registerObserver(on, {}); }\n');
  const registered = [];
  (await import(pathToFileURL(register).href)).register((...args) => registered.push(args));
  assert.deepEqual(registered, [['session.start', { queue: 'function', value: 30_000, configuration: {} }]]);
  for (const [what, shared] of Object.entries({
    'a renamed export': 'const value: number = 30_000;\nexport { value as SHARED_VALUE };\n',
    'a default export': 'export const SHARED_VALUE: number = 30_000;\nexport default SHARED_VALUE;\n',
  })) {
    const root = await realFolder(scope);
    await inputs(root, { shared });
    const failed = await failure(scope, root);
    assert.equal(failed?.code, 1, `${what}: the build fails`);
    assert.ok(failed.stderr.includes('InvalidObserverBundle: '), `${what}: ${failed.stderr}`);
  }
});

test('a Mod source that imports anything but named shared code is refused with its own type', async (t) => {
  const scope = cleanupScope(t);
  const sources = {
    'a Node module': "import { readFile } from 'node:fs/promises';\n",
    'a module outside shared': "import { missing } from '../state/model.ts';\n",
    'a renamed import': "import { createQueue as queue } from '../../shared/queue.ts';\n",
    'a namespace import': "import * as queue from '../../shared/queue.ts';\n",
    'a default import': "import queue from '../../shared/queue.ts';\n",
    'a name the module does not export': "import { createKeyedQueue } from '../../shared/queue.ts';\n",
  };
  const registration = 'export function registerObserver() {}\n';
  const modSources = { ...Object.fromEntries(Object.entries(sources).map(([what, imports]) => [what, imports + registration])),
    // Loaded only once registered, so evaluating the module would not show it.
    'a dynamic import': "export function registerObserver() { return import('node:fs'); }\n" };
  for (const [what, source] of Object.entries(modSources)) {
    const root = await realFolder(scope);
    await inputs(root, { source });
    const failed = await failure(scope, root);
    assert.equal(failed?.code, 1, `${what}: the build fails`);
    assert.ok(failed.stderr.includes('InvalidObserverBundle: '), `${what}: ${failed.stderr}`);
  }
});
