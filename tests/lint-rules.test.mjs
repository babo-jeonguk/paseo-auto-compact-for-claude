import assert from 'node:assert/strict';
import test from 'node:test';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import tseslint from 'typescript-eslint';
import ts from 'typescript';
import { ESLint, Linter } from 'eslint';
import { projectRules, ruleGroups, typedRules } from '../eslint.config.mjs';
import pluginQuery from '@tanstack/eslint-plugin-query';

// The project rules are syntax selectors, so they are checked without type
// information against the files they are scoped to, each parsed with the
// TypeScript parser as eslint.config.mjs parses every file: the fixture
// generator's .mts, and the .mjs tests, where a TypeScript-only form still
// reaches the rules.
const linter = new Linter({ configType: 'flat' });
const config = [{ files: ['**/*.ts', '**/*.tsx', '**/*.mts', '**/*.mjs'], languageOptions: { parser: tseslint.parser } },
  ...projectRules];
const findings = (file, code) => linter.verify(code, config, file).map(({ message, fatal }) => {
  assert(!fatal, message);
  return message;
});
// The sample reports exactly one finding per expected pattern.
const flags = (file, code, ...expected) => {
  const messages = findings(file, code);
  const shown = `${file}: ${code}\n${messages.join('\n')}`;
  assert.equal(messages.length, expected.length, shown);
  for (const pattern of expected) assert(messages.some(message => pattern.test(message)), shown);
};
const passes = (file, code) => assert.deepEqual(findings(file, code), [], `${file}: ${code}`);

// The rules that read types are checked with type information: one program,
// built with the project's compiler options, holds every sample of a test as
// a file of its own at the path it names, so each sample is linted where the
// configuration scopes it. Paths are inside the plugin, so imports such as
// zod resolve as they do for its own files.
const root = fileURLToPath(new URL('..', import.meta.url));
const compilerOptions = ts.parseJsonConfigFileContent(
  ts.readConfigFile(join(root, 'tsconfig.json'), ts.sys.readFile).config, ts.sys, root).options;
function typedSamples(samples) {
  const texts = new Map(samples.map(([file, code]) => [join(root, file), code]));
  // TypeScript asks for files by forward-slash paths on every platform;
  // resolving one gives the platform's form the samples are keyed by.
  const sample = name => texts.get(resolve(name));
  const host = ts.createCompilerHost(compilerOptions);
  const { getSourceFile, fileExists, readFile } = host;
  host.getSourceFile = (name, version, ...rest) => {
    const text = sample(name);
    return text === undefined ? getSourceFile(name, version, ...rest) : ts.createSourceFile(name, text, version, true);
  };
  host.fileExists = name => sample(name) !== undefined || fileExists(name);
  host.readFile = name => sample(name) ?? readFile(name);
  const program = ts.createProgram([...texts.keys()].filter(name => /\.tsx?$/.test(name)), compilerOptions, host);
  const typedLinter = new Linter({ configType: 'flat', cwd: root });
  const config = [
    { files: ['**/*.ts', '**/*.tsx'], languageOptions: { parser: tseslint.parser, parserOptions: { programs: [program] } } },
    { plugins: { '@typescript-eslint': tseslint.plugin } },
    ...typedRules,
  ];
  return (file) => typedLinter.verify(texts.get(join(root, file)), config, join(root, file)).map(({ message, fatal }) => {
    assert(!fatal, message);
    return message;
  });
}

// The test runner bounds every unit test, so no test starts a real timer of
// its own, not even to bound a wait.
test('unit tests start no real timer with a delay', () => {
  for (const file of ['server/a.test.ts', 'scripts/a.test.ts', 'tests/a.test.mjs', 'tests/support/a.ts',
    'server/nested/a.test.ts', 'client/nested/a.test.tsx', 'tests/nested/a.test.mjs', 'tests/fixtures/a.generate.mts']) {
    for (const code of [
      'await new Promise(resolve => setTimeout(resolve, 50));',
      'const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));',
      'setInterval(poll, 10);',
      'setInterval(() => poll(agentId), 50);',
      'setInterval(() => { poll(agentId); }, 50);',
      'setTimeout(() => poll(agentId), 50);',
      'globalThis.setTimeout(resolve, 1_000);',
      'global.setInterval(poll, 10);',
      "globalThis['setTimeout'](resolve, 50);",
      'globalThis[`setInterval`](poll, 10);',
      'timer = setTimeout(() => resolve(null), ms);',
      "setTimeout(() => reject(new Error('stuck')), 1_000);",
      'new setTimeout(fire, 50);',
      "await new Promise(resolve => AbortSignal.timeout(0).addEventListener('abort', resolve));",
      'AbortSignal.timeout(50);',
      "globalThis.AbortSignal['timeout'](TIMEOUT_MS);",
      "const { setTimeout: sleep } = await import('node:timers/promises');",
      "await import('timers');",
      'await import(`node:timers/promises`);',
      "await process.getBuiltinModule('node:timers/promises').setImmediate();",
      "globalThis.process['getBuiltinModule']('timers').setImmediate(fire);",
      "require('node:timers');",
      "import { setTimeout } from 'node:timers/promises';",
      "import { setInterval as every } from 'timers/promises';",
      "import { scheduler } from 'node:timers/promises';",
      "import * as timers from 'node:timers/promises';",
      "import timers from 'timers/promises';",
      "import { setTimeout } from 'node:timers';",
      "import * as timers from 'node:timers';",
    ]) flags(file, code, /CODING_STANDARDS\.md "Tests"/);
    for (const code of [
      'clock.setTimeout(fire, 5_000);',
      // A key built at run time is left to review: lint cannot tell what it names.
      'globalThis[`setTimeout${suffix}`](fire, 50);',
      "const setTimeout = 'setImmediate'; globalThis[setTimeout](fire, 50);",
    ]) passes(file, code);
  }
});

// A turn is not the end of the work under test; only the support helper that
// checks nothing real is pending after its turn may wait for one.
test('unit tests outside tests/support do not wait for a bare event-loop turn', () => {
  const turns = [
    'await new Promise(resolve => setImmediate(resolve));',
    'setImmediate(fire);',
    'globalThis.setImmediate(fire);',
    'setTimeout(resolve, 0);',
    'setTimeout(resolve);',
    'const interval = setInterval(() => { clearInterval(interval); resolve(); }, 0);',
    'setInterval(fire);',
    'new globalThis.setImmediate(fire);',
    'new setTimeout(fire, 0);',
    "import { setImmediate } from 'node:timers/promises';",
    "import { setImmediate } from 'node:timers';",
    "import { 'setImmediate' as immediate } from 'node:timers/promises';",
  ];
  for (const file of ['server/a.test.ts', 'scripts/a.test.ts', 'tests/a.test.mjs'])
    for (const code of turns) flags(file, code, /CODING_STANDARDS\.md "Tests"/);
  for (const code of turns) passes('tests/support/a.ts', code);
  for (const code of ['await drained();', 'await f.timers.tick(5_000);']) passes('server/a.test.ts', code);
});

// A loop that waits for a condition but gives up after a number of turns
// fails on a slower machine and duplicates the runner's bound.
test('unit tests do not wait for a condition by counting turns', () => {
  for (const file of ['server/a.test.ts', 'scripts/a.test.ts', 'tests/a.test.mjs', 'tests/support/a.ts',
    'client/nested/a.test.tsx', 'server/nested/a.test.ts', 'tests/nested/a.test.mjs', 'tests/fixtures/a.generate.mts']) {
    for (const code of [
      'for (let i = 0; i < 100 && !done(); i++) await settle();',
      'for (let i = 0; i < 100 && (await read()) !== "done"; i++) await settle();',
      'async function wait() { for (let i = 0; i < 100; i++) { if (done()) return; await settle(); } }',
      'while (!done() && turns < 100) { await settle(); turns++; }',
      'while (!done()) { await settle(); turns += 1; }',
      'while (!done()) { await settle(); turns = turns + 1; }',
      'do { await settle(); --left; } while (left > 0 && !done());',
    ]) flags(file, code, /CODING_STANDARDS\.md "Tests"/);
    for (const code of [
      'for (let i = 0; i < 19; i++) await f.tick();',
      'while (!done()) await changed();',
      'do { await changed(); } while (!done());',
      'while (!done()) { received += chunk.length; await changed(); }',
      'for (const page of pages) { if (!page) break; await read(page); }',
      'for (let i = 0; i < 5; i++) assert.equal(await read(), 1);',
    ]) passes(file, code);
  }
  passes('server/a.ts', 'for (let i = 0; i < 100 && !done(); i++) await settle();');
  passes('tests/simulation/a.mjs', 'while (!done()) { await settle(); turns++; }');
});

// A mock on the shared tracker outlives a test stopped at the runner's bound,
// whose finally never runs; the test context's mocks are restored by the runner.
test('unit tests mock through their test context, not the shared tracker', () => {
  for (const file of ['server/a.test.ts', 'tests/a.test.mjs', 'tests/support/a.ts']) {
    for (const code of [
      "mock.timers.enable({ apis: ['setTimeout'] });",
      'mock.timers.tick(5_000);',
      "mock.method(console, 'error');",
    ]) flags(file, code, /CODING_STANDARDS\.md "Tests"/);
    for (const code of [
      "t.mock.method(console, 'error');",
      'const fake = mock.fn();',
    ]) passes(file, code);
  }
});

// Product timers take injected Timers, and fakeTimers() is their one fake in
// unit tests; Node's mock timers replace the globals with other semantics.
test('unit tests outside tests/support move product time only through fakeTimers()', () => {
  const mockTimers = [
    "t.mock.timers.enable({ apis: ['setTimeout'] });",
    't.mock.timers.tick(5_000);',
    "t.mock['timers'].runAll();",
    "context.mock.timers.setTime(1_000);",
    "mock.timers.enable({ apis: ['setTimeout'] });",
  ];
  for (const file of ['server/a.test.ts', 'scripts/a.test.ts', 'tests/a.test.mjs'])
    for (const code of mockTimers) flags(file, code, /fakeTimers\(\)[^]*CODING_STANDARDS\.md "Tests"/);
  for (const code of ["t.mock.timers.enable({ apis: ['setTimeout'] });", 't.mock.timers.tick(5_000);'])
    passes('tests/support/a.ts', code);
  for (const code of ['await timers.tick(5_000);', "t.mock.method(console, 'error');"]) passes('server/a.test.ts', code);
});

// A timer fake written in a test is a second fake of the injected timers,
// whose semantics (when a due callback runs, what a cleared handle does) the
// next test could copy instead of the shared one's.
test('unit tests outside tests/support define no timer fake of their own', () => {
  const ownFakes = [
    'const timers = { setTimeout: (callback) => queue.push(callback), clearTimeout: () => {} };',
    'function fakeTimers() { return { now: () => time, setTimeout(callback, ms) { return 1; }, clearTimeout(id) {} }; }',
    "const timers = { 'setTimeout': schedule, 'clearTimeout': cancel };",
    'class Timers { setTimeout(callback, ms) { return 1; } clearTimeout(handle) {} }',
    'const timers = { [`setTimeout`]: schedule, [`clearTimeout`]: cancel };',
  ];
  for (const file of ['server/a.test.ts', 'scripts/a.test.ts', 'tests/a.test.mjs'])
    for (const code of ownFakes) flags(file, code, /fakeTimers\(\)[^]*CODING_STANDARDS\.md "Tests"/);
  for (const code of ownFakes) passes('tests/support/a.ts', code);
  for (const code of [
    'const timers = fakeTimers();',
    // Wrapping the shared fake to observe one call is not a second fake.
    'const timers = { ...fakeTimers(), setTimeout: (callback, ms) => { armed.push(ms); return inner.setTimeout(callback, ms); } };',
    'const clock = createSharedClock({ now: () => time });',
  ]) passes('server/a.test.ts', code);
});

// A test stopped at the runner's bound never reaches its finally, so cleanup
// that waits is registered with the test's cleanup scope, whose hook the
// runner still runs.
test('unit tests register cleanup that waits with their scope, not in finally', () => {
  for (const file of ['server/a.test.ts', 'scripts/a.test.ts', 'tests/a.test.mjs', 'tests/support/a.ts']) {
    for (const code of [
      'try { await run(); } finally { await rm(dir, { recursive: true, force: true }); }',
      'try { await run(); } finally { release(); await running; }',
      'try { await run(); } finally { if (root) await rm(root); }',
      'try { await run(); } finally { for await (const line of lines) log(line); }',
    ]) flags(file, code, /A finally never waits[^]*release registered with the cleanup scope[^]*CODING_STANDARDS\.md "Tests"/);
    for (const code of [
      'try { await run(); } finally { release(); }',
      'scope.defer(async () => { await rm(dir, { recursive: true, force: true }); });',
      'try { await run(); } catch (error) { await report(error); }',
    ]) passes(file, code);
  }
  for (const file of ['server/a.ts', 'tests/simulation/run.mjs', 'tests/e2e/run.mjs'])
    passes(file, 'try { await run(); } finally { await rm(dir); }');
});

// A folder created anywhere but the scope's helper is removed only if the
// caller registers it afterwards, and a step that throws in between leaks it.
test('unit tests create temporary folders through their cleanup scope', () => {
  const created = [
    "import { mkdtemp } from 'node:fs/promises';",
    "import { mkdtempSync } from 'node:fs';",
    "import { mkdtemp as temporary } from 'fs/promises';",
    'await fs.mkdtemp(prefix);',
    'fs.mkdtempSync(prefix);',
    "await fs['mkdtemp'](prefix);",
    'await fs[`mkdtemp`](prefix);',
    "const { mkdtemp } = await import('node:fs/promises');",
  ];
  for (const file of ['server/a.test.ts', 'scripts/a.test.ts', 'tests/a.test.mjs'])
    for (const code of created) flags(file, code, /CODING_STANDARDS\.md "Tests"/);
  for (const code of created) passes('tests/support/a.ts', code);
  for (const file of ['tests/simulation/run.mjs', 'tests/e2e/run.mjs', 'scripts/a.mjs'])
    passes(file, "import { mkdtemp } from 'node:fs/promises';");
  passes('server/a.test.ts', "const home = await scope.folder('compact-observer-');");
});

// A t.after() hook runs in registration order and stops at the first that
// throws; the scope's one hook releases in reverse order and runs every release.
test('unit tests register cleanup with their scope, not with test hooks', () => {
  const hooks = [
    't.after(() => rm(dir, { recursive: true, force: true }));',
    't.after(async () => { host.stop(); await obs.close(); });',
    'context.after(stop);',
    "t['after'](stop);",
    't.afterEach(stop);',
    'hooks.afterEach(stop);',
    "import { after } from 'node:test';",
    "import { afterEach, test } from 'node:test';",
  ];
  for (const file of ['server/a.test.ts', 'scripts/a.test.ts', 'tests/a.test.mjs'])
    for (const code of hooks) flags(file, code, /CODING_STANDARDS\.md "Tests"/);
  for (const code of hooks) passes('tests/support/a.ts', code);
  for (const code of [
    'scope.defer(() => host.stop());',
    "hooks.on('agent.turn.after', handler);",
    "const event = 'agent.turn.after';",
  ]) passes('server/a.test.ts', code);
});

// A child started anywhere but the scope's helper keeps its own temp files and
// descendants, which a killed child leaves behind.
test('unit tests start child processes through their cleanup scope', () => {
  const started = [
    "import { spawn } from 'node:child_process';",
    "import { execFile, spawn } from 'child_process';",
    "import * as child from 'node:child_process';",
    "import child from 'node:child_process';",
    "export { fork } from 'node:child_process';",
    "const { exec } = await import('node:child_process');",
    "const { execFileSync } = require('child_process');",
    "process.getBuiltinModule('node:child_process').spawn('git');",
    'await import(`node:child_process`);',
  ];
  for (const file of ['server/a.test.ts', 'scripts/a.test.ts', 'tests/a.test.mjs'])
    for (const code of started) flags(file, code, /CODING_STANDARDS\.md "Tests"/);
  for (const code of [
    "import { type ChildProcess, spawn } from 'node:child_process';",
    "export { type ChildProcess, spawn } from 'node:child_process';",
  ]) flags('server/a.test.ts', code, /CODING_STANDARDS\.md "Tests"/);
  for (const code of started) passes('tests/support/a.ts', code);
  for (const file of ['tests/simulation/run.mjs', 'tests/e2e/run.mjs', 'scripts/a.mjs', 'server/a.ts'])
    passes(file, "import { spawn } from 'node:child_process';");
  for (const code of [
    "import type { ChildProcess } from 'node:child_process';",
    "import { type ChildProcess, type SpawnOptions } from 'node:child_process';",
    "export type { ChildProcess } from 'node:child_process';",
    "export { type ChildProcess } from 'node:child_process';",
    "await scope.run('git', ['init'], { timeout: GIT_TIMEOUT_MS });",
  ]) passes('server/a.test.ts', code);
});

test('the unit-test real-time rule leaves product code alone', () => {
  for (const file of ['client/a.tsx', 'scripts/a.ts']) {
    passes(file, 'setTimeout(fire, delay);');
    passes(file, 'setImmediate(fire);');
  }
});

// Server code reaches real time only through the injected timers, so a unit
// test drives every wait it makes.
test('server code waits on time only through injected timers', () => {
  for (const file of ['server/a.ts', 'shared/a.ts', 'server/a.mjs']) {
    for (const code of [
      'setTimeout(fire, POLL_MS);',
      'setInterval(tick, TICK_MS);',
      'setImmediate(fire);',
      'new globalThis.setImmediate(fire);',
      'new setTimeout(fire, POLL_MS);',
      'setTimeout(fire);',
      'globalThis.setTimeout(fire, POLL_MS);',
      "globalThis['setImmediate'](fire);",
      'AbortSignal.timeout(REGISTRY_TIMEOUT_MS);',
      "AbortSignal['timeout'](REGISTRY_TIMEOUT_MS);",
      'globalThis.AbortSignal.timeout(REGISTRY_TIMEOUT_MS);',
      "globalThis['AbortSignal'][`timeout`](REGISTRY_TIMEOUT_MS);",
      "import { setTimeout } from 'node:timers/promises';",
      "import { setImmediate } from 'node:timers';",
      "export { setTimeout } from 'node:timers/promises';",
      "export * from 'timers';",
      "await import('node:timers');",
      "process.getBuiltinModule('node:timers/promises');",
      "process['getBuiltinModule'](`timers`);",
      "globalThis.process.getBuiltinModule('node:timers/promises').setImmediate();",
      "require('node:timers');",
    ]) flags(file, code, /CODING_STANDARDS\.md "Decisions apart from effects"/);
    for (const code of [
      'timers.setTimeout(fire, POLL_MS);',
      'clock.setTimeout(fire, Math.max(0, at - now));',
      'timers.clearTimeout(handle);',
      'clearTimeout(handle);',
      'waitWindow(work, INSPECT_TIMEOUT_MS, timers, late);',
      'signal.timeout(REGISTRY_TIMEOUT_MS);',
      "process.getBuiltinModule('node:path');",
      "export { systemTimers } from './deadline';",
    ]) passes(file, code);
  }
});

// Server code reaches the disk only through the Files it is given, so a test
// records every disk call the code under test makes and moves fake time only
// once that work has ended.
test('server code reaches the disk only through the files it is given', () => {
  const disk = /systemFiles in server\/files\.ts[^]*CODING_STANDARDS\.md "Decisions apart from effects"/;
  for (const file of ['server/a.ts', 'shared/a.ts', 'server/a.mjs', 'index.server.ts', 'server/deadline.ts', 'shared/units.ts']) {
    for (const code of [
      "import { readFile } from 'node:fs/promises';",
      "import * as fs from 'node:fs';",
      "import fs from 'fs';",
      "import { readFileSync } from 'fs';",
      "import 'node:fs';",
      "import type { FileHandle } from 'node:fs/promises';",
      "export { readFile } from 'fs/promises';",
      "export * from 'node:fs';",
      "await import('node:fs/promises');",
      'await import(`fs`);',
      "require('fs');",
      "process.getBuiltinModule('node:fs');",
      "globalThis.process['getBuiltinModule']('fs/promises');",
    ]) flags(file, code, disk);
    for (const code of [
      "import { join } from 'node:path';",
      "import { systemFiles, type Files } from './files';",
      'await files.readFile(path, "utf8");',
      "import { readFile } from './fs-helpers';",
    ]) passes(file, code);
  }
  flags('server/a.ts', "import fs = require('node:fs');", disk);
  for (const code of ["import * as fs from 'node:fs/promises';", "import type { FileHandle } from 'node:fs/promises';"])
    passes('server/files.ts', code);
  // The boundary keeps every other server rule.
  flags('server/files.ts', 'setTimeout(fire, POLL_MS);', /CODING_STANDARDS\.md "Decisions apart from effects"/);
  for (const file of ['scripts/a.ts', 'scripts/a.mjs', 'server/a.test.ts', 'tests/a.test.mjs', 'tests/support/a.ts', 'client/a.ts'])
    passes(file, "import { readFile } from 'node:fs/promises';");
});

// A fail-fast built-in combinator consumes the rejection of a sibling that
// fails after it already failed, and a race leaves the rest running unowned,
// so product code, the unit tests and the suites wait on several works only
// through waitAll in shared/wait-all.ts.
test('product code, scripts, unit tests and the suites combine waits only through waitAll', () => {
  for (const file of ['server/a.ts', 'shared/a.ts', 'server/a.mjs', 'index.server.ts', 'server/deadline.ts',
    'client/a.tsx', 'client/nested/a.ts', 'index.client.tsx', 'scripts/a.ts', 'scripts/a.mjs', 'tests/unit.mjs',
    'server/a.test.ts', 'tests/a.test.mjs', 'client/nested/a.test.tsx', 'tests/support/a.ts', 'tests/support/scope.ts',
    'tests/fixtures/a.generate.mts', 'tests/simulation/a.mjs', 'tests/simulation/nested/a.mjs', 'tests/e2e/a.mjs', 'tests/snapshot.mjs']) {
    for (const code of [
      'await Promise.all([read(), write()]);',
      'await Promise.allSettled(works);',
      'await Promise.race([work, timeout]);',
      'await Promise.any(sources);',
      "await Promise['all'](works);",
      'await Promise[`race`](works);',
      'const all = Promise.all;',
      'const { all } = Promise;',
      'const { race: first } = globalThis.Promise;',
      "const { any } = global['Promise'];",
      '({ allSettled } = Promise);',
      'await globalThis.Promise.all(works);',
      "await globalThis['Promise']['race'](works);",
      'await global.Promise.any(sources);',
    ]) flags(file, code, /waitAll in shared\/wait-all\.ts/);
    for (const code of [
      'await waitAll([read(), write()]);',
      'await Promise.resolve(value);',
      'await Promise.reject(error);',
      'group.all(works);',
      'const { resolve } = Promise;',
      'const { all } = group;',
      'await helpers.Promise.all(works);',
    ]) passes(file, code);
  }
});

// A handler that takes no error cannot classify one, so it drops every
// failure that reaches it, whatever comment stands beside it.
test('product code, unit tests and the process suites drop no error', () => {
  const dropped = /drops an error[^]*CODING_STANDARDS\.md "Errors are classified"/;
  const shapes = [
    'try { await run(); } catch { await report(); }',
    'try { run(); } catch { /* nothing to do */ }',
    'work.catch(() => {});',
    'work.catch(() => undefined);',
    'work.catch(_error => null);',
    'work.catch(function () { return null; });',
    "work['catch'](() => {});",
    'work.then(use, () => {});',
    'work.then(use, (_) => null);',
    "child.on('error', () => {});",
    "child.once('error', _error => { failed = true; });",
    "socket.addEventListener('error', () => retry());",
    "emitter.prependListener('error', () => {});",
  ];
  const files = ['client/a.ts', 'client/nested/a.tsx', 'index.client.tsx', 'server/a.ts', 'shared/a.ts', 'scripts/a.mjs',
    'index.server.ts', 'server/deadline.ts', 'server/a.test.ts', 'server/nested/a.test.ts', 'scripts/a.test.ts',
    'tests/a.test.mjs', 'tests/nested/a.test.mjs', 'client/nested/a.test.tsx', 'tests/support/a.ts',
    'tests/support/scope.ts', 'tests/fixtures/a.generate.mts', 'tests/unit.mjs', 'tests/simulation/a.mjs', 'tests/e2e/a.mjs'];
  for (const file of files) {
    for (const code of shapes) flags(file, code, dropped);
    for (const code of [
      'try { await run(); } catch (error) { if (!(error instanceof Stopped)) throw error; }',
      'work.catch((error) => report(error));',
      'work.catch(report);',
      'work.then(use, (error) => { failures.push(error); });',
      'work.then(use);',
      "child.on('error', error => { errors.push(error); });",
      "child.on('exit', () => done());",
      'work.finally(() => done());',
    ]) passes(file, code);
  }
  // The observer inside Claude drops none either; its hook catch takes the
  // runtime's arguments, so it is a handler that takes them.
  for (const code of shapes) flags('server/observer-source.mjs', code, dropped);
  passes('server/observer-source.mjs', "on('command.run', run).catch(async ($, e, next) => refuse(next.error));");
});

// An error told apart only by its wording can be classified, tested and
// deduplicated only by reading its message, so code that throws gives each
// condition its own type: product code, and the suites, whose failures the
// check loop and the report classify.
test('product code and the suites throw no plain Error', () => {
  const plainError = /give each condition it throws for its own type or code[^]*CODING_STANDARDS\.md "Errors are classified"/;
  const plain = [
    "throw new Error('Plugin stopped');",
    "throw Error('Plugin stopped');",
    'reject(new Error(`gh ${args[0]} failed`));',
    "const failure = new Error('state unreadable', { cause: error });",
    "throw new globalThis.Error('Plugin stopped');",
    "throw globalThis['Error']('Plugin stopped');",
  ];
  for (const file of ['server/a.ts', 'shared/a.ts', 'server/a.mjs', 'scripts/a.ts', 'scripts/a.mjs', 'index.server.ts',
    'server/deadline.ts', 'client/a.ts', 'client/nested/a.tsx', 'client/clock.ts', 'index.client.tsx', 'tests/simulation/a.mjs', 'tests/simulation/nested/a.mjs', 'tests/e2e/a.mjs', 'tests/snapshot.mjs'])
    for (const code of plain) flags(file, code, plainError);
  for (const code of [
    'throw new StateUnreadable(path, error);',
    "class StateUnreadable extends Error { constructor(path) { super('unreadable'); this.path = path; } }",
    "throw new AggregateError(failures, 'cleanup failed');",
    'if (error instanceof Error) report(error);',
  ]) passes('server/a.ts', code);
  // The unit tests are outside this rule.
  for (const file of ['server/a.test.ts', 'scripts/a.test.ts', 'tests/a.test.mjs', 'tests/support/a.ts'])
    passes(file, "throw new Error('Plugin stopped');");
});

// A value asserted present hides the case where it is not; product code
// narrows it or handles that case.
test('product code asserts no value present', () => {
  const nonNull = /Forbidden non-null assertion/;
  const definite = /handle the case where it is not[^]*CODING_STANDARDS\.md "General path first"/;
  for (const file of ['server/a.ts', 'shared/a.ts', 'scripts/a.ts', 'index.server.ts', 'server/deadline.ts', 'client/a.ts',
    'client/nested/a.tsx', 'client/clock.ts', 'index.client.tsx']) {
    for (const code of [
      'const sendBy = operation.sendBy!;',
      'files.delete(files.keys().next().value!);',
      'await observer!.receipt(agentId, evidence.native!.id);',
    ]) flags(file, code, ...code.split('!').slice(1).map(() => nonNull));
    for (const code of [
      'let release!: () => void;',
      'class Holder { value!: string; }',
    ]) flags(file, code, definite);
    for (const code of [
      'const sendBy = operation.sendBy ?? 0;',
      'if (!done) files.delete(oldest);',
      'const ready = !pending;',
      'if (a !== b) report();',
      'let release: (() => void) | undefined;',
      'class Holder { value?: string; }',
    ]) passes(file, code);
  }
});

// JSON.parse answers any, and an assertion from any passes the no-unsafe rules,
// so a cast of a parsed value is rejected by its shape: the parse reached
// through up to two wrappers that change nothing at run time.
test('product code and every test reject a cast of a parsed JSON value', () => {
  const cast = /parsed value is unknown[^]*CODING_STANDARDS\.md "Durable state stays compatible"/;
  for (const file of ['server/a.ts', 'client/a.tsx', 'scripts/a.ts', 'server/a.test.ts', 'tests/support/a.ts', 'tests/simulation/a.ts']) {
    for (const code of [
      'const value = JSON.parse(text) as Foo;',
      'const value = (JSON.parse(text)) as Foo;',
      'const value = globalThis.JSON.parse(text) as Foo;',
      'const value = JSON["parse"](text) as Foo;',
      'const value = globalThis["JSON"][`parse`](text) as Foo;',
      'const value = (JSON.parse(text) satisfies unknown) as Foo;',
      'const value = JSON.parse?.(text) as Foo;',
      'const value = (JSON?.parse(text) satisfies unknown) as Foo;',
    ]) flags(file, code, cast);
    for (const code of [
      'const value: unknown = JSON.parse(text);',
      'const value = Schema.parse(JSON.parse(text));',
      'const value = JSON.parse(text) satisfies unknown;',
      'const value = parse(text) as Foo;',
      'const value = Number(JSON.parse(text)) as number;',
      'const value = JSON.stringify(input) as Text;',
    ]) passes(file, code);
  }
  flags('server/a.ts', 'const value = <Foo>JSON.parse(text);', cast);
  // A non-null assertion is its own finding.
  for (const code of ['const value = JSON.parse(text)! as Foo;', 'const value = (JSON.parse(text) satisfies unknown)! as Foo;'])
    flags('tests/simulation/a.ts', code, cast, /Forbidden non-null assertion/);
});

// A unit test starts the plugin's entry only through startEntry, which passes
// the fake clock's time and timers, so the entry never falls back to real ones.
// Every node that names a module source is checked; with the entry's written
// relative path, only a named import or re-export of its other exports passes,
// and each rejected declaration or call is one finding.
test('unit tests and their support start the plugin entry only through startEntry', () => {
  const entry = /startEntry in tests\/support\/plugin-host\.ts[^]*CODING_STANDARDS\.md "Tests"/;
  const files = ['server/a.test.ts', 'client/nested/a.test.tsx', 'tests/a.test.mjs', 'tests/fixtures/x.generate.mts',
    'tests/support/a.ts'];
  for (const file of files) {
    for (const code of [
      'import contribute from "../index.server";',
      'import contribute from "../../index.server.ts";',
      'import contribute from "../index.server.js";',
      'import contribute from "./nested/../index.server.mts";',
      'import start, { RequestFailed } from "./index.server";',
      'import start, * as entry from "../index.server";',
      'import * as entry from "../index.server";',
      'import { default as start } from "../index.server";',
      'import { "default" as start } from "../index.server";',
      'import { default as a, default as b } from "../index.server";',
      'import "../index.server";',
      'const entry = await import("../index.server");',
      'const entry = await import(`../index.server.ts`);',
      'const entry = require("../index.server");',
      'const entry = process.getBuiltinModule("../index.server");',
      'export { default } from "../index.server";',
      'export { default as a, default as b } from "../index.server";',
      'export {} from "../index.server";',
      'export * from "../index.server";',
      'export * as entry from "../index.server";',
    ]) flags(file, code, entry);
    for (const code of [
      'import { RequestFailed } from "../index.server";',
      'export { RequestFailed } from "../index.server";',
      'export { RequestFailed as default } from "../index.server";',
      'import { startEntry } from "../tests/support/plugin-host";',
      'import contribute from "../index.client";',
      'import helper from "../server/index-server-helpers";',
      'export * from "../server/other";',
      'const other = await import("../server/other");',
    ]) passes(file, code);
  }
  // Only TypeScript parses an import-equals.
  flags('server/a.test.ts', 'import entry = require("../index.server");', entry);
  passes('server/a.test.ts', 'import other = require("../server/other");');
  for (const code of ['import contribute from "../../index.server";', 'export * as entry from "../../index.server";'])
    passes('tests/support/plugin-host.ts', code);
});

// A double type assertion tells the type checker a value is any type at all,
// so a fake or a fixture built that way can drift from what it stands in for
// without a type error. Product code and every test build a real value of the
// type, narrow it, or type the seam instead.
test('product code and every test reject a double type assertion', () => {
  const double = /double type assertion[^]*CODING_STANDARDS\.md "General path first"/;
  for (const file of ['server/a.ts', 'shared/a.ts', 'scripts/a.ts', 'index.server.ts', 'server/deadline.ts',
    'client/a.tsx', 'index.client.tsx', 'server/a.test.ts', 'scripts/a.test.ts', 'client/nested/a.test.tsx',
    'tests/a.test.mjs', 'tests/support/a.ts', 'tests/support/scope.ts', 'tests/support/gate.ts',
    'tests/fixtures/a.generate.mts', 'tests/simulation/a.mjs', 'tests/e2e/a.mjs']) {
    // An angle-bracket assertion parses only in a .ts file; elsewhere the
    // parser reads it as JSX.
    const angle = file.endsWith('.ts');
    for (const [code, count] of [
      ['const paseo = { agents } as unknown as PluginHandlerContext["paseo"];', 1],
      ['const host = fake as any as PluginServerContext;', 1],
      ['const operation = finished as never as StoredOperation;', 1],
      ['const operation = (finished as unknown) as StoredOperation;', 1],
      ['use(registered as unknown as Handler, other as unknown as Handler);', 2],
      ...angle ? [
        ['const handler = <Handler><unknown>registered;', 1],
        ['const handler = <Handler>(registered as unknown);', 1],
        ['const handler = (<unknown>registered) as Handler;', 1],
      ] : [],
    ]) flags(file, code, ...Array.from({ length: count }, () => double));
    for (const code of [
      'const paseo = fake satisfies GatewayPaseo;',
      'const status = value as "prepared";',
      'const count = (reply as Reply).count as number;',
      'const id = String(value as string);',
    ]) passes(file, code);
  }
});

// A value a test asserts present fails, when it is not, with a TypeError far
// from the cause, or passes on a value the test never looked at.
test('unit tests, their support, the fixture generator and the suites assert no value present', () => {
  const nonNull = /Forbidden non-null assertion/;
  const definite = /handle the case where it is not[^]*CODING_STANDARDS\.md "General path first"/;
  for (const file of ['server/a.test.ts', 'scripts/a.test.ts', 'tests/a.test.mjs', 'client/nested/a.test.tsx',
    'tests/support/a.ts', 'tests/support/scope.ts', 'tests/support/gate.ts', 'tests/fixtures/a.generate.mts',
    'tests/simulation/a.ts', 'tests/e2e/a.ts', 'tests/simulation/a.mjs', 'tests/simulation/nested/a.mjs', 'tests/e2e/a.mjs', 'tests/snapshot.mjs']) {
    for (const code of [
      'const row = (await s.session("a"))!;',
      'await s.skip("a", f.agents[0].revision!);',
      'const held = writes.get(target)!.pass();',
    ]) flags(file, code, nonNull);
    for (const code of [
      'let release!: () => void;',
      'let emit!: (message: unknown) => void, done!: boolean;',
      'class Holder { value!: string; }',
    ]) flags(file, code, ...code.split('!:').slice(1).map(() => definite));
    for (const code of [
      'const row = present(await s.session("a"), "a\'s status");',
      'if (a !== b) report();',
      'let listener: ((message: unknown) => void) | undefined;',
    ]) passes(file, code);
  }
});

// A resolver captured by hand is held by nothing: when the test ends early,
// code waiting on it waits until the runner's bound, and every release behind
// it with it. The shared helpers hold each step through the cleanup scope.
test('unit tests and the suites hold a step only through the shared helpers, never with a resolver of their own', () => {
  const heldStep = /held\(\) or gate\(\) in tests\/support\/gate\.ts[^]*cleanup scope[^]*CODING_STANDARDS\.md "Tests"/;
  const captures = [
    ['let release; const held = new Promise(resolve => { release = resolve; });', 1],
    ['const held = new Promise(resolve => release = resolve);', 1],
    ['const held = new Promise((resolve, reject) => { step.resolve = resolve; step.reject = reject; });', 2],
    ['const held = new globalThis.Promise(resolve => { release = resolve; });', 1],
    ["const held = new global['Promise'](resolve => { release = resolve; });", 1],
    ['const held = new Promise(resolve => { if (ready) release = resolve; });', 1],
    ['const held = new Promise(outer => { new Promise(inner => { release = inner; }); outer(); });', 1],
    ['const { promise, resolve } = Promise.withResolvers();', 1],
    ['const step = globalThis.Promise.withResolvers();', 1],
    ["const make = Promise['withResolvers'];", 1],
    ['const { withResolvers } = Promise;', 1],
    ['const { withResolvers: make } = globalThis.Promise;', 1],
    ['({ withResolvers } = Promise);', 1],
  ];
  const others = [
    'const spawned = new Promise(resolve => { child.once("spawn", () => { started = true; resolve(); }); });',
    'const closed = new Promise(resolve => server.close(resolve));',
    'const stalled = new Promise(() => {});',
    // A resolver handed out through a collection reads as a stored callback.
    'const held = new Promise(resolve => { waiting.push(resolve); });',
    'const step = held(scope); step.resolve(value);',
    'const { resolve } = Promise;',
  ];
  for (const file of ['server/a.test.ts', 'scripts/a.test.ts', 'tests/a.test.mjs', 'client/nested/a.test.tsx',
    'tests/support/a.ts', 'tests/support/scope.ts', 'tests/fixtures/a.generate.mts', 'tests/simulation/a.mjs', 'tests/simulation/nested/a.mjs', 'tests/e2e/a.mjs', 'tests/snapshot.mjs']) {
    for (const [code, count] of captures) flags(file, code, ...Array.from({ length: count }, () => heldStep));
    for (const code of others) passes(file, code);
  }
  // The held-step helpers' own module is the one place a resolver is handed out.
  for (const file of ['tests/support/gate.ts', 'server/a.ts', 'client/a.tsx'])
    for (const [code] of captures) passes(file, code);
});

// A promise discarded with void has no owner: its failure goes nowhere.
test('no code discards a value with void', () => {
  const discarded = /void[^]*owner/;
  for (const file of ['server/a.ts', 'shared/a.ts', 'server/a.mjs', 'server/deadline.ts', 'index.server.ts',
    'client/a.tsx', 'client/nested/a.ts', 'index.client.tsx', 'scripts/a.ts', 'scripts/a.mjs', 'tests/unit.mjs',
    'server/a.test.ts', 'scripts/a.test.ts', 'tests/a.test.mjs', 'client/nested/a.test.tsx',
    'tests/support/a.ts', 'tests/support/scope.ts', 'tests/support/gate.ts', 'tests/fixtures/a.generate.mts', 'tests/simulation/a.mjs', 'tests/simulation/nested/a.mjs', 'tests/e2e/a.mjs', 'tests/snapshot.mjs']) {
    for (const code of [
      'void run();',
      'void held.reached.then(reach);',
      'items.forEach(item => void save(item));',
      'const nothing = void 0;',
    ]) flags(file, code, discarded);
    for (const code of ['await run();', 'scope.defer(() => stop());']) passes(file, code);
  }
  for (const file of ['server/a.ts', 'client/a.tsx', 'server/a.test.ts', 'client/nested/a.test.tsx', 'tests/support/a.ts',
    'tests/fixtures/a.generate.mts'])
    for (const code of ['type Done = () => void;', 'function stop(): void {}', 'let done: Promise<void>;']) passes(file, code);
});

// A decision that reads the real clock or a random number gives different
// answers for the same input, and a test cannot pin it: server code takes the
// clock it is given and derives what it needs to vary.
test('server code reads neither the real clock nor a random number', () => {
  const ambient = /takes its clock as a required option[^]*CODING_STANDARDS\.md "Decisions apart from effects"/;
  for (const file of ['server/a.ts', 'shared/a.ts', 'server/a.mjs', 'server/deadline.ts']) {
    for (const code of [
      'const delay = base + Math.floor(Math.random() * 500);',
      'const now = options.now ?? Date.now;',
      'const at = Date.now();',
      'const at = globalThis.Date.now();',
      "const random = Math['random'];",
      'const at = Date[`now`]();',
      'const stamp = new Date().toISOString();',
      'const text = Date();',
      'const text = Date(at);',
    ]) flags(file, code, ambient);
    for (const code of [
      'const at = now();',
      'const at = timers.now();',
      "const jitter = createHash('sha256').update(id).digest().readUInt32BE(0) % RETRY_JITTER_MS;",
      'const parsed = Date.parse(agent.revision);',
      'const stamp = new Date(at).toISOString();',
      'const bound = Math.min(a, b);',
    ]) passes(file, code);
  }
  // Elapsed time too: only the one real Timers module reads it.
  for (const file of ['server/a.ts', 'shared/a.ts', 'server/a.mjs']) {
    for (const code of ['const at = performance.now();', 'const now = performance.now;', "const at = globalThis.performance['now']();"])
      flags(file, code, ambient);
  }
  passes('server/deadline.ts', 'export const elapsedNow = () => performance.now();');
  // The entry point wires the real clock in; the scripts and the suites have
  // their own rules, and the client's follows.
  for (const code of ['const now = Date.now;', 'const id = Math.random();']) passes('index.server.ts', code);
  for (const file of ['scripts/a.mjs', 'tests/simulation/a.mjs']) passes(file, 'const id = Math.random();');
});

// An operation ID is the one random value the client makes, so one module
// owns where its randomness comes from and every other client module takes the
// ID source it is given.
test('the client takes a random number only in its operation-ID module', () => {
  for (const file of ['client/a.tsx', 'client/nested/a.ts', 'index.client.tsx']) {
    for (const code of ['const id = Math.random();', "const random = Math['random'];", 'const r = globalThis.Math.random();'])
      flags(file, code, /client\/operation-id\.ts/);
    // Another Math member, or a random method of an ID source it was given.
    for (const code of ['const bound = Math.min(a, b);', 'const id = source.random();']) passes(file, code);
  }
  passes('client/operation-id.ts', 'const byte = Math.floor(Math.random() * 256);');
});

// Every typed file, product and tests alike, awaits or hands on every promise
// it makes: void is no way out.
test('typed code takes no void as handling a promise', async () => {
  const eslint = new ESLint({ cwd: root });
  for (const file of ['server/a.ts', 'client/a.tsx', 'index.server.ts', 'index.client.tsx', 'scripts/a.ts', 'server/a.test.ts']) {
    const config = await eslint.calculateConfigForFile(join(root, file));
    assert.equal(config.rules['@typescript-eslint/no-floating-promises']?.[1]?.ignoreVoid, false, file);
  }
});

// One clock decides every time-based display: the client reads time only
// through its shared clock, whose one real clock is systemClockTimers in
// client/clock.ts.
test('the client reads time only through its shared clock', () => {
  const clientClock = /reads time only through its shared clock[^]*CODING_STANDARDS\.md "Decisions apart from effects"/;
  for (const file of ['client/a.ts', 'client/nested/a.tsx', 'index.client.tsx']) {
    for (const code of [
      'const at = Date.now();',
      'const now = options.now ?? Date.now;',
      'const at = globalThis.Date.now();',
      'const at = Date[`now`]();',
      'const today = new Date();',
      'const text = Date();',
      'const at = performance.now();',
      'const at = globalThis.performance.now();',
    ]) flags(file, code, clientClock);
    for (const code of [
      'const at = sharedClock.now();',
      'const parsed = Date.parse(row.updatedAt);',
      'const shown = new Date(row.updatedAt);',
    ]) passes(file, code);
  }
  passes('client/clock.ts', 'export const systemClockTimers = { now: () => Date.now(), elapsed: () => performance.now(), today: () => new Date() };');
});

// A default handles a new member of the union silently; naming every member
// makes a new one fail the type check.
test('a switch over a union names every member, with no default', () => {
  const union = 'type State = "requested" | "observing" | "succeeded";\n';
  const missed = `${union}export const status = (state: State) => { switch (state) { case "succeeded": return "done"; default: return "running"; } };\n`;
  const defaulted = `${union}export const status = (state: State) => { switch (state) { case "succeeded": return "done"; ` +
    'case "requested": case "observing": return "running"; default: return "other"; } };\n';
  const named = `${union}export const status = (state: State) => { switch (state) { case "succeeded": return "done"; ` +
    'case "requested": case "observing": return "running"; } };\n';
  const text = 'export const label = (name: string) => { switch (name) { case "a": return 1; default: return 0; } };\n';
  const inScope = ['server/lint-a.ts', 'shared/lint-a.ts', 'scripts/lint-a.ts', 'server/lint-a.test.ts', 'client/lint-a.tsx',
    'client/nested/lint-a.ts'];
  const samples = [
    ...inScope.flatMap(file => [[file.replace('lint-a', 'lint-missed'), missed], [file.replace('lint-a', 'lint-defaulted'), defaulted],
      [file.replace('lint-a', 'lint-named'), named], [file.replace('lint-a', 'lint-text'), text]]),
    ['index.client.tsx', missed],
  ];
  const typed = typedSamples(samples);
  for (const file of inScope) {
    const at = (name) => file.replace('lint-a', name);
    const missing = typed(at('lint-missed'));
    assert.equal(missing.length, 1, `${at('lint-missed')}: ${missing}`);
    // The type checker orders the members it lists, not the union's text.
    const [lead, cases] = missing[0].split(': ');
    assert.equal(lead, 'Switch is not exhaustive. Cases not matched');
    assert.deepEqual(cases.split(' | ').sort(), ['"observing"', '"requested"']);
    const dead = typed(at('lint-defaulted'));
    assert.equal(dead.length, 1, `${at('lint-defaulted')}: ${dead}`);
    assert.equal(dead[0], 'The switch statement is exhaustive, so the default case is unnecessary.');
    assert.deepEqual(typed(at('lint-named')), [], at('lint-named'));
    assert.deepEqual(typed(at('lint-text')), [], `${at('lint-text')}: a switch over a string keeps its default`);
  }
  assert.equal(typed('index.client.tsx').length, 1, 'index.client.tsx');
});

// A deprecated call is one its library is removing; its current form is the
// one to copy.
test('typed code calls no deprecated API', () => {
  const deprecated = 'import { z } from "zod";\nexport const schema = z.object({ at: z.number().finite(), id: z.string().uuid() }).passthrough();\n';
  const current = 'import { z } from "zod";\nexport const schema = z.looseObject({ at: z.number(), id: z.uuid() });\n';
  const inScope = ['server/lint-a.ts', 'shared/lint-a.ts', 'scripts/lint-a.ts', 'client/lint-a.tsx', 'server/lint-a.test.ts',
    'tests/support/lint-a.ts'];
  const typed = typedSamples([
    ...inScope.flatMap(file => [[file, deprecated], [file.replace('lint-a', 'lint-current'), current]]),
    // Untyped files have no type information to read deprecations from.
    ['server/lint-a.mjs', deprecated.replace(/import \{ z \} from "zod";/, "import { z } from 'zod';")],
  ]);
  for (const file of inScope) {
    const found = typed(file);
    assert.equal(found.length, 3, `${file}: ${found}`);
    for (const name of ['finite', 'uuid', 'passthrough'])
      assert(found.some(message => message.startsWith(`\`${name}\` is deprecated`)), `${file}: ${name}: ${found}`);
    assert.deepEqual(typed(file.replace('lint-a', 'lint-current')), [], file.replace('lint-a', 'lint-current'));
  }
  assert.deepEqual(typed('server/lint-a.mjs'), [], 'server/lint-a.mjs');
});

// A check that passes on any error, or on one whose wording matches, passes on
// the wrong error too.
test('unit tests name an error by its type, fields or identity, never by its wording', () => {
  const loose = [
    'await assert.rejects(work);',
    'assert.throws(() => parse(text));',
    'await assert.rejects(work, /disk full/);',
    "await assert.rejects(work, 'disk full');",
    'assert.throws(() => parse(text), `bad ${name}`);',
    "await assert['rejects'](work, /busy/);",
    'await assert.rejects(work, guard ? Refusal : /window/);',
    "await assert.rejects(work, guard ? 'busy' : Refusal);",
    "await assert.rejects(work, { message: 'disk full' });",
    "await assert.rejects(work, { name: 'Refusal', 'message': /busy/ });",
    "assert.equal(error.constructor.name, 'Refusal');",
    'assert.match(error.message, /busy/);',
    'assert.doesNotMatch(failure.message, /EIO/);',
  ];
  for (const file of ['server/a.test.ts', 'scripts/a.test.ts', 'tests/a.test.mjs', 'tests/support/a.ts', 'tests/support/scope.ts']) {
    for (const code of loose) flags(file, code, /by its type, its code or fields/);
    for (const code of [
      'await assert.rejects(work, Refusal);',
      "await assert.rejects(work, Refusal, 'a refusal, not a fault');",
      "await assert.rejects(work, sameAs(anInstanceOf(Refusal, { code: 'claude_working' })));",
      'await assert.rejects(work, error => error === made);',
      'await assert.rejects(work, guard ? Refusal : sameAs(anInstanceOf(SendWindowPassed)));',
      "assert.throws(() => parse(text), { name: 'SyntaxError' });",
      'assert.match(state.jobs[0].detail, /no longer eligible/);',
      "assert.equal(error.name, 'Refusal');",
    ]) passes(file, code);
  }
  // Product code and the suites that run real processes are other rules' scope.
  for (const file of ['server/a.ts', 'client/a.tsx', 'tests/simulation/a.mjs', 'tests/e2e/a.mjs'])
    for (const code of loose) passes(file, code);
});

// The real clock differs on every run, so a test that reads it can pass or
// fail by when it runs.
test('unit tests read no real clock', () => {
  const realClock = [
    'const at = Date.now();',
    'const now = Date.now;',
    'const at = globalThis.Date.now();',
    "const at = globalThis['Date'].now();",
    'const stamp = new Date().toISOString();',
    'const text = Date();',
    'const today = new globalThis.Date();',
    'const at = performance.now();',
    "const at = globalThis['performance'].now();",
  ];
  for (const file of ['server/a.test.ts', 'scripts/a.test.ts', 'tests/a.test.mjs', 'tests/support/a.ts', 'tests/support/scope.ts']) {
    for (const code of realClock) flags(file, code, /never the real clock/);
    for (const code of [
      'const stamp = new Date(1_000).toISOString();',
      'const present = Date.UTC(2026, 0, 1);',
      'const at = timers.now();',
      'const at = Date.parse(text);',
    ]) passes(file, code);
  }
  // The entry point wires the wall clock in; the elapsed clock is the server
  // timers file's alone.
  for (const code of realClock.filter(code => !code.includes('performance'))) passes('index.server.ts', code);
  for (const code of realClock.filter(code => code.includes('performance'))) flags('index.server.ts', code, /elapsed|real clock|deadline/i);
});

// The suites and the snapshot runner read real time through the harness clock
// they are given, whose one real implementation is tests/simulation/real-clock.mjs.
test('the suites and their runner read real time only through the harness clock', () => {
  const harnessClock = /only through the harness clock[^]*tests\/simulation\/real-clock\.mjs[^]*CODING_STANDARDS\.md "Tests"/;
  for (const file of ['tests/simulation/a.mjs', 'tests/simulation/nested/a.mjs', 'tests/e2e/a.mjs', 'tests/snapshot.mjs']) {
    for (const code of [
      'const at = Date.now();',
      'const started = performance.now();',
      'const stamp = new Date().toISOString();',
      'const text = Date();',
      'const text = Date(at);',
      "const at = globalThis['Date'].now();",
      'const now = performance.now;',
    ]) flags(file, code, harnessClock);
    for (const code of [
      'const at = clock.wallNow();',
      'const elapsed = clock.now() - started;',
      'const stamp = new Date(clock.wallNow()).toISOString();',
      'const due = Date.parse(row.dueAt);',
    ]) passes(file, code);
  }
  passes('tests/simulation/real-clock.mjs', 'export const realClock = { wallNow: () => Date.now(), now: () => performance.now() };');
});

// A script decides on the time it is given; the update CLI's entry is the one
// place that reads the wall clock and passes it on.
test('scripts read the real clock only in the update CLI\'s entry', () => {
  const scriptClock = /scripts\/claude-code-update-cli\.ts[^]*CODING_STANDARDS\.md "Decisions apart from effects"/;
  for (const file of ['scripts/a.ts', 'scripts/a.mjs', 'tests/unit.mjs']) {
    for (const code of ['const at = Date.now();', 'const started = performance.now();', 'const stamp = new Date().toISOString();'])
      flags(file, code, scriptClock);
    for (const code of ['const at = options.nowMs;', 'const due = Date.parse(release.date);', 'const day = new Date(nowMs);'])
      passes(file, code);
  }
  passes('scripts/claude-code-update-cli.ts', 'const decision = decide({ nowMs: Date.now() });');
  flags('scripts/claude-code-update-cli.ts', 'const started = performance.now();', scriptClock);
});

test('product and suite timer and deadline arguments are named constants', () => {
  // Server code and the server entry call no global timer at all, so their
  // timers are injected ones.
  for (const file of ['server/a.ts', 'shared/a.ts', 'server/a.mjs', 'index.server.ts']) {
    for (const code of [
      'timers.setTimeout(fire, 50);',
      'timers.setTimeout(fire, options.pollMs ?? 50);',
      'clock.setTimeout(fire, 2000);',
      'watch(read, 5_000, timers, late);',
      'waitWindow(work, 500, timers, late);',
      'capped(read, 5_000, remaining, timers, late);',
      'capped(read, SEND_TIMEOUT_MS, 123, timers, late);',
      'readWithin(read, 123, timers, late);',
      'window(work, 123, owner);',
      'lifetime.watch(read, 5_000);',
      'lifetime.window(work, 500);',
      'await $.clock.every(5_000, save);',
      'clock.every(500, read);',
      '$.clock.after(10_000, cutoff);',
    ]) flags(file, code, /CODING_STANDARDS\.md "Named timings"/);
    for (const code of [
      'timers.setTimeout(fire, POLL_MS);',
      'timers.setTimeout(fire, 0);',
      '$.clock.after(CONFIRMATION_WINDOW_MS, cutoff);',
      'watch(read, INSPECT_TIMEOUT_MS, timers, late);',
      'capped(read, Infinity, remaining, timers, late);',
      'readWithin(read, sendBy - now(), timers, late);',
      'window(work, startedAt + FULL_SCAN_INTERVAL_MS - elapsed());',
      'lifetime.watch(read, INSPECT_TIMEOUT_MS);',
      'waitWindow(work, Math.min(INSPECT_TIMEOUT_MS, deadline - now), timers, late);',
      'clock.every(HEARTBEAT_MS, save);',
      'items.every(item => item.size > 2000);',
      'items.every(hasAtLeast(2000));',
    ]) passes(file, code);
  }
  for (const file of ['client/a.tsx', 'scripts/a.ts']) {
    for (const code of [
      'setTimeout(fire, 50);',
      'setInterval(tick, 10_000);',
      'globalThis.setTimeout(fire, 5 * 30_000);',
      'setTimeout(fire, options.pollMs ?? 50);',
      'clock.setTimeout(fire, 2000);',
      'waitWindow(work, 500, timers, late);',
      'await $.clock.every(5_000, save);',
      'AbortSignal.timeout(15_000);',
      'setTimeout(fire, .5);',
      'clock.every(500, read);',
    ]) flags(file, code, /CODING_STANDARDS\.md "Named timings"/);
    for (const code of [
      'setTimeout(fire, POLL_MS);',
      'setTimeout(fire, Math.max(0, at - now));',
      'setTimeout(fire, 0);',
      'waitWindow(work, Math.min(INSPECT_TIMEOUT_MS, deadline - now), timers, late);',
      'clock.every(HEARTBEAT_MS, save);',
      'items.every(item => item.size > 2000);',
      'items.every(hasAtLeast(2000));',
      'AbortSignal.timeout(REGISTRY_TIMEOUT_MS);',
    ]) passes(file, code);
  }
  // The suites wait only on the harness clock (their real-time rule), so its
  // timers are where their delays are written.
  for (const file of ['tests/simulation/a.mjs', 'tests/simulation/nested/a.mjs', 'tests/e2e/a.mjs', 'tests/snapshot.mjs']) {
    for (const code of [
      'clock.setTimeout(fire, 50);',
      'clock.setInterval(tick, 10_000);',
      'clock.setTimeout(fire, 5 * 30_000);',
      'clock.setTimeout(fire, options.pollMs ?? 50);',
      'clock.setTimeout(fire, 2000);',
      'waitWindow(work, 500, timers, late);',
      'await $.clock.every(5_000, save);',
      'clock.setTimeout(fire, .5);',
      'clock.every(500, read);',
    ]) flags(file, code, /CODING_STANDARDS\.md "Named timings"/);
    for (const code of [
      'clock.setTimeout(fire, POLL_MS);',
      'clock.setTimeout(fire, Math.max(0, at - now));',
      'clock.setTimeout(fire, 0);',
      'waitWindow(work, Math.min(INSPECT_TIMEOUT_MS, deadline - now), timers, late);',
      'clock.every(HEARTBEAT_MS, save);',
      'items.every(item => item.size > 2000);',
      'items.every(hasAtLeast(2000));',
    ]) passes(file, code);
  }
  // The harness waits: waitFor's limit, pause's duration and bounded's `ms`.
  for (const file of ['server/a.ts', 'client/a.tsx', 'scripts/a.mjs', 'tests/simulation/a.mjs', 'tests/simulation/nested/a.mjs', 'tests/e2e/a.mjs', 'tests/snapshot.mjs']) {
    for (const code of [
      "await waitFor(ready, 'row', 45_000, { clock, signal });",
      'await pause(2_750, { clock, signal });',
      "await bounded('close', work, { ms: 5_000, clock });",
      "await bounded('close', work, { clock, ms: 2 * 30_000 });",
      "await bounded('close', work, { 'ms': 500, clock });",
    ]) flags(file, code, /CODING_STANDARDS\.md "Named timings"/);
    for (const code of [
      "await waitFor(ready, 'row', ROW_MS, { clock, signal });",
      'await pause(BATCH_WAIT_MS, { clock, signal });',
      "await bounded('close', work, { ms: CLOSE_MS, clock });",
      "await bounded('close', work, { ms: Math.max(0, until - clock.now()), clock });",
      "await bounded('close', async () => { await step(5_000); }, { ms: CLOSE_MS, clock });",
      "await waitFor(() => attempts > 3, 'row', ROW_MS, { clock });",
    ]) passes(file, code);
  }
});

// A duration or token count is written through the units module, so no
// product or suite file holds the numbers of a second, a minute or an hour, in
// any spelling. The module itself names them; unit tests keep their own values.
test('product code and the suites write durations and token counts through the units module', () => {
  for (const file of ['server/a.ts', 'shared/a.ts', 'server/deadline.ts', 'server/observer-source.mjs',
    'shared/observer.ts', 'shared/queue.ts', 'index.server.ts', 'scripts/a.ts', 'scripts/a.mjs', 'tests/unit.mjs',
    'client/a.ts', 'client/a.tsx', 'index.client.tsx', 'tests/simulation/a.mjs', 'tests/simulation/nested/a.mjs', 'tests/e2e/a.mjs', 'tests/snapshot.mjs']) {
    for (const code of [
      'const tick = 10_000 / 10 * 1000;',
      'const LOOKBACK_MS = 3_600_000;',
      'const at = now - 60_000;',
      'const ms = seconds * 1e3;',
      'const ms = seconds * 1000.0;',
      'const ms = minutes * 60000;',
      'if (tokens < 1_000) return String(tokens);',
      'const before = -1000;',
    ]) flags(file, code, /CODING_STANDARDS\.md "Named timings"/);
    for (const code of [
      'const TICK_MS = 10 * SECOND_MS;',
      'const LIMIT = 2_000;',
      'const name = "1000";',
      'const at = now - MINUTE_MS;',
      'const big = 10_000_000;',
      'const ms = 100;',
    ]) passes(file, code);
  }
  passes('shared/units.ts', 'export const SECOND_MS = 1000; export const MINUTE_MS = 60_000; export const HOUR_MS = 3_600_000;');
  for (const file of ['server/a.test.ts', 'tests/a.test.mjs', 'tests/support/a.ts'])
    passes(file, 'const at = now - 60_000 + 1000;');
});

// A whole number of seconds written where a duration goes is a duration in
// milliseconds whose unit the reader must guess: the value of a *_MS name, an
// option or parameter named timeout, ms or *Ms, in any spelling. It is
// written through the units module; other numbers in those files are not.
test('product code, scripts and the suites write a duration where one goes through the units module', () => {
  for (const file of ['server/a.ts', 'shared/a.ts', 'index.server.ts', 'scripts/a.ts', 'scripts/a.mjs', 'tests/unit.mjs',
    'client/a.tsx', 'tests/simulation/a.mjs', 'tests/simulation/nested/a.mjs', 'tests/e2e/a.mjs', 'tests/snapshot.mjs']) {
    for (const code of [
      'const STEP_MS = 5_000;',
      'const STEP_MS = 5000;',
      'const STEP_MS = 5e3;',
      'const STEP_MS = 5000.0;',
      'const GRACEFUL_MS = STOP_MS + 30_000;',
      'export const READY_MS = 2_000;',
      'await run(command, { timeout: 30_000 });',
      'await run(command, { "timeout": 30000 });',
      'bounded(what, work, { ms: 2000, clock });',
      'start({ readyTimeoutMs: 180_000 });',
      'start({ graceMS: 4000 });',
      'function wait(limitMs = 10_000) {}',
      'const wait = ({ timeout = 30_000 } = {}) => timeout;',
      'function stop({ ms = 1_000_000 }) {}',
      // A default under a written duration key, renamed to a local name of its own.
      'function stop({ timeout: limit = 5000 }) {}',
      "const { 'ms': wait = 5_000 } = options;",
      'function wait({ graceMs: grace = 10_000 }) {}',
      // The decimal spellings lint reads: digits with separators, a fraction of zeros,
      // and a non-negative integer exponent written without separators.
      'const STEP_MS = 15e3;',
      'const STEP_MS = 50e2;',
      'const STEP_MS = 5E3;',
      'const STEP_MS = 1e4;',
      'const STEP_MS = 5_000.00;',
      'const STEP_MS = 5_000.0_0;',
      'const STEP_MS = 1e010;',
      // A computed key is not a written name: its value is not known to be a duration.
      'const LONG_MS = 2000 * table[INDEX_MS];',
      // A raw addend beside a count of a named duration is still a raw duration.
      'const LONG_MS = 3 * STEP_MS + 5_000;',
      'const LONG_MS = 2000 * STEP_MS + 5_000;',
      'start({ timeoutMs: 5_000 + 2000 * POLL_MS });',
      // Only bounded's own `ms` is the named-timing rule's.
      "bounded('close', work, { ms: CLOSE_MS, graceMs: 5_000, clock });",
    ]) flags(file, code, /CODING_STANDARDS\.md "Named timings"/);
    for (const code of [
      'const STEP_MS = 5 * SECOND_MS;',
      'const RETRY_MS = 250;',
      'const BACKOFF_MS = 1500;',
      'const NONE_MS = 0;',
      'await run(command, { timeout: STEP_MS });',
      'await run(command, { ms: 500 });',
      'const head = text.slice(0, 4000);',
      'const LIMIT = 2_000;',
      'const tokens = { limit: 200_000 };',
      'const big = 10_000_000;',
      "const flag = { timeout: '30' };",
      'function page(size = 2000) {}',
      // A count multiplied by a named duration, in either order, is a count.
      'const LONG_MS = 2000 * STEP_MS;',
      'const LONG_MS = STEP_MS * 3000;',
      'start({ timeoutMs: 5000 * POLL_MS });',
      'const LONG_MS = 2000 * timing.POLL_MS;',
      "const LONG_MS = timing['POLL_MS'] * 2000;",
      'const STEP_MS = 25e2;',
      'const STEP_MS = 5e2;',
    ]) passes(file, code);
  }
  passes('shared/units.ts', 'export const SECOND_MS = 1000; export const MINUTE_MS = 60 * SECOND_MS;');
  // The Mod embeds what it shares with the server and imports nothing
  // (scripts/build-observer.mjs), so the units module cannot reach it.
  for (const file of ['server/observer-source.mjs', 'shared/observer.ts', 'shared/queue.ts'])
    passes(file, 'const HEARTBEAT_MS = 5_000;');
  for (const file of ['server/a.test.ts', 'tests/a.test.mjs', 'tests/support/a.ts'])
    for (const code of ['const STEP_MS = 5_000;', 'await run(command, { timeout: 30_000 });', 'function wait(limitMs = 10_000) {}'])
      passes(file, code);
});

// The suites read real time only through the harness clock; its one real
// implementation (tests/simulation/real-clock.mjs) is the boundary. A page
// callback runs in the browser, where the harness clock does not reach, and
// writes window.setTimeout.
test('the suites wait on real time only through the harness clock', () => {
  const realTime = /the harness clock/;
  for (const file of ['tests/simulation/a.mjs', 'tests/simulation/nested/a.mjs', 'tests/e2e/a.mjs', 'tests/snapshot.mjs']) {
    for (const code of [
      'setTimeout(fire, POLL_MS);',
      'setInterval(tick, TICK_MS);',
      'setImmediate(fire);',
      'globalThis.setTimeout(fire, POLL_MS);',
      "global['setInterval'](tick, TICK_MS);",
      'const signal = AbortSignal.timeout(STEP_MS);',
      'const signal = globalThis.AbortSignal.timeout(STEP_MS);',
      "import { setTimeout as sleep } from 'node:timers/promises';",
      "import timers from 'timers';",
      "const { setTimeout: sleep } = await import('node:timers/promises');",
    ]) flags(file, code, realTime);
    for (const code of [
      'await page.evaluate(ms => window.setTimeout(() => {}, ms), SETTLE_MS);',
      'clock.setTimeout(fire, POLL_MS);',
      'await pause(POLL_MS, f.waits);',
    ]) passes(file, code);
  }
  for (const code of ['setTimeout(fire, POLL_MS);', 'const signal = AbortSignal.timeout(STEP_MS);',
    "import { setTimeout as sleep } from 'node:timers/promises';"])
    passes('tests/simulation/real-clock.mjs', code);
});

// Server code and the suites read real time through one boundary each, from
// one inventory of the ways real time is reached: every form either rule
// knows is a finding in both, each with its own boundary's message.
test('server code and the suites reject the same ways of reaching real time', () => {
  const forms = [
    'setTimeout(fire, POLL_MS);',
    'setInterval(tick, TICK_MS);',
    'new setTimeout(fire, POLL_MS);',
    'globalThis.setTimeout(fire, POLL_MS);',
    "global['setInterval'](tick, TICK_MS);",
    'AbortSignal.timeout(REGISTRY_TIMEOUT_MS);',
    "AbortSignal['timeout'](REGISTRY_TIMEOUT_MS);",
    'globalThis.AbortSignal.timeout(REGISTRY_TIMEOUT_MS);',
    "globalThis['AbortSignal'][`timeout`](REGISTRY_TIMEOUT_MS);",
    "import { setTimeout } from 'node:timers/promises';",
    "import timers from 'timers';",
    "export { setTimeout } from 'node:timers/promises';",
    "export * from 'timers';",
    "await import('node:timers');",
    "process.getBuiltinModule('node:timers/promises');",
    "process['getBuiltinModule'](`timers`);",
    "require('node:timers');",
  ];
  for (const code of forms) {
    flags('server/a.ts', code, /CODING_STANDARDS\.md "Decisions apart from effects"/);
    flags('tests/simulation/a.mjs', code, /the harness clock/);
    flags('tests/e2e/a.mjs', code, /the harness clock/);
  }
});

test('the timing rule leaves unit tests alone', () => {
  for (const file of ['server/a.test.ts', 'tests/a.test.mjs', 'tests/support/a.ts'])
    passes(file, 'waitWindow(work, 500, timers, late);');
});

// The one real Timers implementation is a boundary in the lint configuration:
// its module may call the global setTimeout and setInterval, and every other
// server rule still applies to it.
test('the real Timers module may call only the global setTimeout and setInterval', () => {
  passes('server/deadline.ts', 'const timer = setTimeout(callback, milliseconds);');
  passes('server/deadline.ts', 'const interval = setInterval(callback, milliseconds);');
  for (const code of [
    'setTimeout(fire, 50);',
    'timers.setTimeout(fire, 50);',
    'setInterval(tick, 50);',
    'setImmediate(fire);',
    'globalThis.setImmediate(fire);',
    'AbortSignal.timeout(REGISTRY_TIMEOUT_MS);',
    "import { setTimeout } from 'node:timers/promises';",
    "await import('node:timers');",
  ]) flags('server/deadline.ts', code, /CODING_STANDARDS\.md "(Decisions apart from effects|Named timings)"/);
  flags('server/a.ts', 'const timer = setTimeout(callback, milliseconds);', /CODING_STANDARDS\.md "Decisions apart from effects"/);
  flags('server/a.ts', 'const interval = setInterval(callback, milliseconds);', /CODING_STANDARDS\.md "Decisions apart from effects"/);
});

// The server entry point takes its timers as an option, so it waits on time
// only through them, as server code does; the wall clock it defaults stays.
test('the server entry point waits on time only through its timers', () => {
  for (const code of [
    'const pass = setInterval(tick, TICK_INTERVAL_MS);',
    'setTimeout(fire, POLL_MS);',
    'globalThis.setInterval(tick, TICK_INTERVAL_MS);',
    'setImmediate(fire);',
    'AbortSignal.timeout(REGISTRY_TIMEOUT_MS);',
    "import { setInterval } from 'node:timers';",
  ]) flags('index.server.ts', code, /CODING_STANDARDS\.md "Decisions apart from effects"/);
  for (const code of [
    'const pass = timers.setInterval(tick, TICK_INTERVAL_MS);',
    'timers.clearInterval(pass);',
    'const now = options.now ?? Date.now;',
    'const timers = options.timers ?? systemTimers;',
  ]) passes('index.server.ts', code);
});

// The cleanup scope's process time limit is the boundary for real timers in
// the support modules: its module may start a delayed global setTimeout, and
// every other test-support rule still applies to it.
test('the cleanup scope may start only a delayed global setTimeout', () => {
  passes('tests/support/scope.ts', 'const limit = setTimeout(() => { child.timedOut = true; }, timeout);');
  for (const code of [
    'setInterval(poll, 10);',
    'globalThis.setInterval(poll, 10);',
    'AbortSignal.timeout(50);',
    "import { setTimeout } from 'node:timers/promises';",
    'mock.timers.tick(1);',
    "mock.method(console, 'error');",
    'try { await run(); } finally { await rm(dir); }',
    'for (let i = 0; i < 100 && !done(); i++) await settle();',
  ]) flags('tests/support/scope.ts', code, /CODING_STANDARDS\.md "Tests"/);
  flags('tests/support/a.ts', 'const limit = setTimeout(() => { child.timedOut = true; }, timeout);', /CODING_STANDARDS\.md "Tests"/);
});

// Inline configuration is off, so no comment turns a rule off or declares a
// global: the directive is reported, and the rule it named still reports.
test('a directive comment has no effect and is reported', () => {
  const noEffect = /has no effect because you have 'noInlineConfig'/;
  const serverTime = /CODING_STANDARDS\.md "Decisions apart from effects"/;
  for (const code of [
    '// eslint-disable-next-line no-restricted-syntax -- the one real timer\nsetTimeout(fire, POLL_MS);',
    'setTimeout(fire, POLL_MS); // eslint-disable-line no-restricted-syntax',
    '/* eslint-disable no-restricted-syntax */\nsetTimeout(fire, POLL_MS);',
    '/* eslint-disable */\nsetTimeout(fire, POLL_MS);',
    '/* eslint no-restricted-syntax: off */\nsetTimeout(fire, POLL_MS);',
  ]) flags('server/a.ts', code, noEffect, serverTime);
  flags('tests/a.test.mjs', '// eslint-disable-next-line no-restricted-syntax\nsetTimeout(resolve, 50);', noEffect, /CODING_STANDARDS\.md "Tests"/);
  for (const file of ['server/a.ts', 'tests/a.test.mjs', 'scripts/a.mjs'])
    flags(file, '/* global fire */\nfire();', noEffect);
});

// A TypeScript directive changes from a comment what the type checker
// reports, so none is allowed, with or without a description, in any spelling
// TypeScript reads as one: it reads @ts-check and @ts-nocheck in any case.
test('every TypeScript directive is rejected', () => {
  const directive = /TypeScript directive \("@ts-[a-z-]+"\) changes from a comment what the type checker reports[^]*tsconfig\.json[^]*CODING_STANDARDS\.md "Comments say why"/;
  for (const file of ['server/a.ts', 'tests/a.test.mjs']) {
    for (const code of [
      '// @ts-ignore\nconst a = reply.count;',
      '//@ts-ignore because the reply is untyped\nconst a = reply.count;',
      '// @ts-expect-error\nconst a = reply.count;',
      '// @ts-expect-error: the host types lag behind its replies\nconst a = reply.count;',
      '/* @ts-expect-error */ const a = reply.count;',
      '/**\n * The reply is untyped.\n * @ts-ignore */\nconst a = reply.count;',
      '// @ts-nocheck\nconst a = 1;',
      '// @TS-NOCHECK\nconst a = 1;',
      '/// @Ts-NoCheck: the host types lag\nconst a = 1;',
      '// @ts-check\nconst a = 1;',
      '// @TS-CHECK\nconst a = 1;',
    ]) flags(file, code, directive);
  }
});

test('ordinary comments are not directives', () => {
  for (const file of ['server/a.ts', 'tests/support/scope.ts', 'tests/a.test.mjs']) {
    for (const code of [
      '// The host reports turns out of order, so the latest read wins.\nconst a = 1;',
      '/** The one real timer the scope keeps; eslint reads its boundary from the configuration. */\nconst a = 1;',
      '// global state lives in the store\nconst a = 1;',
      '/* A ts-expect-error pragma would hide the type error here. */\nconst a = 1;',
      '// @ts-checked by the compiler on every build\nconst a = 1;',
      '/* @ts-nocheck is read only from a line comment */\nconst a = 1;',
      '#!/@ts-ignore-tools/bin/run\nconst a = 1;',
    ]) passes(file, code);
  }
});

// A later entry's selector list replaces an earlier one's for the same file,
// so each group of files is pinned to the whole list it ends with in the real
// configuration, recommended configs included: a group that loses a rule an
// earlier entry gave it, or gains one, fails here.
test('each group of files ends with every selector it is meant to have', async () => {
  const g = ruleGroups;
  const unitTest = [...g.unitTestRules, ...g.mockTimersRules, ...g.ownTimerFakeRules, ...g.turnWaitRules, ...g.scopeRules,
    ...g.droppedErrorRules, ...g.combinatorRules, ...g.definiteRules, ...g.capturedResolverRules, ...g.voidRules,
    ...g.entryStartRules];
  const testSupport = [...g.unitTestRules, ...g.sharedMockTimersRules, ...g.droppedErrorRules, ...g.combinatorRules,
    ...g.definiteRules, ...g.capturedResolverRules, ...g.voidRules, ...g.entryStartRules];
  const server = [...g.namedTimingRules, ...g.unitLiteralRules, ...g.durationUnitRules, ...g.serverRealTimeRules, ...g.combinatorRules, ...g.plainErrorRules,
    ...g.definiteRules, ...g.realClockRules, ...g.randomRules, ...g.voidRules, ...g.fileSystemRules];
  const client = [...g.namedTimingRules, ...g.unitLiteralRules, ...g.durationUnitRules, ...g.droppedErrorRules, ...g.plainErrorRules,
    ...g.definiteRules, ...g.clientClockRules, ...g.clientRandomRules, ...g.combinatorRules, ...g.voidRules];
  const script = [...g.namedTimingRules, ...g.unitLiteralRules, ...g.durationUnitRules, ...g.plainErrorRules, ...g.definiteRules, ...g.droppedErrorRules,
    ...g.voidRules, ...g.combinatorRules, ...g.scriptClockRules];
  const suite = [...g.namedTimingRules, ...g.unitLiteralRules, ...g.durationUnitRules, ...g.plainErrorRules, ...g.combinatorRules,
    ...g.capturedResolverRules, ...g.voidRules, ...g.definiteRules, ...g.droppedErrorRules, ...g.suiteClockRules,
    ...g.suiteRealTimeRules];
  // The Mod's files cannot import the units module, so they write durations as numbers.
  const mod = server.filter(rule => !g.durationUnitRules.includes(rule));
  const expected = {
    'server/a.ts': [...server, ...g.droppedErrorRules],
    'shared/a.ts': [...server, ...g.droppedErrorRules],
    'server/deadline.ts': [...server, ...g.droppedErrorRules].filter(rule => rule !== g.globalTimer && rule !== g.realClockRules[1]),
    'server/files.ts': [...server, ...g.droppedErrorRules].filter(rule => !g.fileSystemRules.includes(rule)),
    'shared/units.ts': [...server, ...g.droppedErrorRules].filter(rule => !g.unitLiteralRules.includes(rule) && !g.durationUnitRules.includes(rule)),
    'server/observer-source.mjs': [...mod, ...g.droppedErrorRules, ...g.modLoaderRules],
    'shared/observer.ts': [...mod, ...g.droppedErrorRules, ...g.modLoaderRules],
    'shared/queue.ts': [...mod, ...g.droppedErrorRules, ...g.modLoaderRules],
    'index.server.ts': [...g.namedTimingRules, ...g.unitLiteralRules, ...g.durationUnitRules, ...g.serverRealTimeRules, g.realClockRules[1], ...g.combinatorRules, ...g.plainErrorRules, ...g.definiteRules,
      ...g.droppedErrorRules, ...g.voidRules, ...g.fileSystemRules],
    'client/a.tsx': client,
    'client/nested/a.ts': client,
    'index.client.tsx': client,
    'client/clock.ts': client.filter(rule => !g.clientClockRules.includes(rule)),
    'client/operation-id.ts': client.filter(rule => !g.clientRandomRules.includes(rule)),
    'scripts/a.mjs': script,
    'tests/unit.mjs': script,
    'scripts/claude-code-update-cli.ts': script.filter(rule => rule !== g.scriptClockRules[0]),
    'server/a.test.ts': unitTest,
    'server/nested/a.test.ts': unitTest,
    'scripts/a.test.ts': unitTest,
    'tests/a.test.mjs': unitTest,
    'tests/nested/a.test.mjs': unitTest,
    'client/nested/a.test.tsx': unitTest,
    'tests/fixtures/state-v1.0.2.generate.mts': unitTest,
    'tests/support/a.ts': testSupport,
    'tests/support/scope.ts': testSupport.filter(rule => rule !== g.delayedTimeout),
    'tests/support/gate.ts': testSupport.filter(rule => rule !== g.capturedResolver),
    'tests/support/plugin-host.ts': testSupport.filter(rule => !g.entryStartRules.includes(rule)),
    'tests/simulation/a.mjs': suite,
    'tests/e2e/a.mjs': suite,
    'tests/snapshot.mjs': suite,
    'tests/simulation/real-clock.mjs': suite.filter(rule => !g.suiteClockRules.includes(rule) && !g.suiteRealTimeRules.includes(rule)),
  };
  const eslint = new ESLint({ cwd: root });
  for (const [file, rules] of Object.entries(expected)) {
    const config = await eslint.calculateConfigForFile(join(root, file));
    const [, ...entries] = config.rules['no-restricted-syntax'] ?? [0];
    // Every group, the process suites included, also rejects a double type
    // assertion and a cast of a parsed JSON value.
    assert.deepEqual(entries.map(entry => entry.selector).sort(),
      [...rules, ...g.doubleAssertionRules, ...g.parsedAssertionRules].map(rule => rule.selector).sort(), file);
    // Every file but the unit-test runner rejects a non-null assertion.
    const nonNull = file !== 'tests/unit.mjs';
    assert.equal(config.rules['@typescript-eslint/no-non-null-assertion']?.[0] === 2, nonNull, `${file}: non-null`);
  }
});

// Claude's Mod loader reads which environment variables a Mod uses and which
// hooks it registers from the call itself, and refuses to load a Mod that
// names one any other way (measured on Claude Code 2.1.337).
test('the observer names each environment variable and hook it registers literally, as Claude\'s Mod loader requires', () => {
  const loader = /Claude's Mod loader/;
  for (const file of ['server/observer-source.mjs', 'shared/observer.ts', 'shared/queue.ts']) {
    for (const code of ['$.env.get(name);', '$.env.get(`CLAUDE_${name}`);', "$.env.get('CLAUDE_' + name);",
      '$.env.get(names.ttl);', '$.env.get();', '$.env.get(...names);', '$.env.get(1);', "$.env.set(name, '1');",
      'on(name, hook);', 'on(`hook.${name}`, hook);', "on(names.start, hook);", 'on();',
      "on('session.start', ...rest);", "on(...registration);", "on('session.start');", "on('session.start', hook, options, extra);",
      "on('command.run', run).catch();", "on('command.run', run).catch(first, second);",
      "on('command.run', run).catch(...handlers);", "on('command.run', run).catch(handle).then(next);",
      "on('command.run', run).then(next);", "const handler = on('command.run', run).catch;", "on('command.run', run).catch(null);"])
      flags(file, code, loader);
    for (const code of ["$.env.get('FORCE_PROMPT_CACHING_5M');", '$.env.get(`FORCE_PROMPT_CACHING_5M`);',
      "$.env.set('FORCE_PROMPT_CACHING_5M', value);", "on('session.start', start);", 'on(`session.start`, start, options);',
      "$.fs.read(path);", "other.on(name, hook);", "on('command.run', run).catch(handle);"])
      passes(file, code);
  }
  passes('server/a.ts', '$.env.get(name);');
  passes('server/a.ts', 'on(name, hook);');
});

// The observer runs inside Claude's Mod sandbox, which has the ECMAScript
// built-ins and a measured set of globals; Node's others are absent there.
test('the observer and the shared modules it embeds use only the globals Claude\'s Mod runtime has', () => {
  const absent = /Claude's Mod runtime has no such global/;
  for (const file of ['server/observer-source.mjs', 'shared/observer.ts', 'shared/queue.ts']) {
    for (const code of ['process.env.HOME;', 'Buffer.from(text);', "await fetch('https://example.com');",
      "require('node:fs');", 'queueMicrotask(run);', "new Event('x');", 'new EventTarget();',
      "new DOMException('x');", 'setTimeout(run, POLL_MS);'])
      flags(file, code, ...findings('server/a.ts', code).filter(message => !absent.test(message)).map(() => /./), absent);
    for (const code of ['crypto.randomUUID();', 'Temporal.Now.instant();', "new URL('https://example.com');",
      'new TextEncoder().encode(text);', 'structuredClone(value);', 'console.log(text);', 'performance.timeOrigin;',
      "atob('eA==');", 'new AbortController();', 'JSON.parse(text);', 'Number.isSafeInteger(value);'])
      passes(file, code);
  }
  passes('server/a.ts', 'process.env.HOME;');
});

// The client's components follow React's rules of hooks and list every value
// an effect reads; its queries follow TanStack Query's recommended rules, each
// as an error. The React Compiler's rules are not taken, and code that is not
// the client takes none of these.
test("the client is held to the rules of hooks and TanStack Query's recommended rules", async () => {
  const eslint = new ESLint({ cwd: root });
  const queryRules = pluginQuery.configs['flat/recommended'].flatMap(entry => Object.keys(entry.rules ?? {}));
  assert.ok(queryRules.length > 0, "TanStack Query's recommended rules");
  for (const file of ['client/a.tsx', 'client/nested/a.ts', 'index.client.tsx', 'client/nested/a.test.tsx']) {
    const { rules } = await eslint.calculateConfigForFile(join(root, file));
    assert.deepEqual(Object.keys(rules).filter(name => name.startsWith('react-hooks/')).sort(),
      ['react-hooks/exhaustive-deps', 'react-hooks/rules-of-hooks'], file);
    for (const rule of ['react-hooks/exhaustive-deps', 'react-hooks/rules-of-hooks', ...queryRules])
      assert.equal(rules[rule]?.[0], 2, `${file}: ${rule}`);
  }
  for (const file of ['server/a.ts', 'shared/a.ts', 'index.server.ts', 'scripts/a.ts', 'tests/a.test.mjs']) {
    const { rules } = await eslint.calculateConfigForFile(join(root, file));
    assert.deepEqual(Object.keys(rules).filter(name => /^(react-hooks|@tanstack)\//.test(name)), [], file);
  }
});
