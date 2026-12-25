import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, realpath, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { PreflightMismatch, ToolsAbsent, resolveCli } from '../simulation/execution.mjs';
import { paseoPackages } from '../simulation/paseo-versions.mjs';
import { anInstanceOf, assertSame, sameAs } from '../support/same.ts';
import { cleanupScope } from '../support/scope.ts';

const VERSION = '0.16.2';
const ALIAS = paseoPackages.get(VERSION);
const PLAIN = '@getpaseo/cli';
const UNPINNED = '0.16.999';

// A tools folder of its own that holds the packages in `installed`, each
// name's `package.json` fields (its version alone when a string, or its text). `misses` is
// every lookup in it that failed, as [name, error]. Node also looks in folders
// above and in those the environment names, so a name this folder does not hold
// must not be found at all.
async function toolsWith(t, installed) {
  const folder = await realpath(await cleanupScope(t).folder('compact-tools-'));
  await writeFile(join(folder, 'package.json'), '{}');
  const manifest = name => join(folder, 'node_modules', name, 'package.json');
  for (const [name, fields] of Object.entries(installed)) {
    await mkdir(join(manifest(name), '..'), { recursive: true });
    await writeFile(manifest(name), fields.text ?? JSON.stringify(typeof fields === 'string' ? { name, version: fields } : { name, ...fields }));
  }
  const tools = createRequire(join(folder, 'package.json'));
  for (const name of [ALIAS, PLAIN].filter(name => !(name in installed)))
    assert.throws(() => tools.resolve(`${name}/package.json`), { code: 'MODULE_NOT_FOUND' }, `${name} is installed outside the test's folder`);
  const misses = [];
  const resolve = (path) => {
    try { return tools.resolve(path); } catch (error) { misses.push([path, error]); throw error; }
  };
  return { tools: { resolve }, manifest, misses };
}

test('each order takes the first name installed, and gives its path with the version read from it', async (t) => {
  const both = await toolsWith(t, { [ALIAS]: VERSION, [PLAIN]: VERSION });
  const aliasOnly = await toolsWith(t, { [ALIAS]: VERSION });
  const plainOnly = await toolsWith(t, { [PLAIN]: VERSION });
  for (const [{ tools, manifest }, names, found] of [
    [both, undefined, ALIAS], [both, 'alias-first', ALIAS], [both, 'plain-first', PLAIN], [both, 'alias-only', ALIAS],
    [aliasOnly, 'alias-first', ALIAS], [aliasOnly, 'plain-first', ALIAS], [aliasOnly, 'alias-only', ALIAS],
    [plainOnly, 'alias-first', PLAIN], [plainOnly, 'plain-first', PLAIN],
  ]) assert.deepEqual(await resolveCli(tools, VERSION, names), { cliPackage: manifest(found), version: VERSION }, `${names}: ${found}`);
});

test('a folder without the CLI says so, with one failed lookup for each name it tried', async (t) => {
  // The last also shows that the ordinary package is no pinned tool.
  for (const [installed, names, tried] of [[{}, 'alias-first', [ALIAS, PLAIN]], [{}, 'plain-first', [PLAIN, ALIAS]],
    [{ [PLAIN]: VERSION }, 'alias-only', [ALIAS]]]) {
    const { tools, misses } = await toolsWith(t, installed);
    const failure = await resolveCli(tools, VERSION, names).then(() => null, error => error);
    assert.deepEqual(misses.map(([path]) => path), tried.map(name => `${name}/package.json`), names);
    assertSame(failure, anInstanceOf(ToolsAbsent, { version: VERSION, causes: misses.map(([, error]) => error) }), names);
  }
});

test('an installed CLI of another version is refused, even when the other name holds the right one', async (t) => {
  const wrongAlias = await toolsWith(t, { [ALIAS]: '0.17.6', [PLAIN]: VERSION });
  const wrongPlain = await toolsWith(t, { [ALIAS]: VERSION, [PLAIN]: '0.17.6' });
  const wrongPlainOnly = await toolsWith(t, { [PLAIN]: '0.17.6' });
  for (const [{ tools }, names] of [[wrongAlias, 'alias-first'], [wrongAlias, 'alias-only'], [wrongPlain, 'plain-first'],
    [wrongPlainOnly, 'alias-first']])
    await assert.rejects(resolveCli(tools, VERSION, names),
      sameAs(anInstanceOf(PreflightMismatch, { check: 'Paseo CLI', found: '0.17.6', expected: VERSION })), names);
});

test('a version the tools do not pin is found only as the ordinary package', async (t) => {
  assert.equal(paseoPackages.has(UNPINNED), false);
  const { tools, manifest } = await toolsWith(t, { [PLAIN]: UNPINNED });
  for (const names of ['alias-first', 'plain-first'])
    assert.deepEqual(await resolveCli(tools, UNPINNED, names), { cliPackage: manifest(PLAIN), version: UNPINNED });
  await assert.rejects(resolveCli(tools, UNPINNED, 'alias-only'), sameAs(anInstanceOf(assert.AssertionError)));
});

test('a package that is there but cannot be read is not taken for a missing one', async (t) => {
  const closed = await toolsWith(t, { [ALIAS]: { version: VERSION, exports: { '.': './index.js' } }, [PLAIN]: VERSION });
  await assert.rejects(resolveCli(closed.tools, VERSION), sameAs(anInstanceOf(Error, { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' })));
  for (const [names, first, other] of [['alias-first', ALIAS, PLAIN], ['plain-first', PLAIN, ALIAS]]) {
    const unnamed = await toolsWith(t, { [first]: {}, [other]: VERSION });
    await assert.rejects(resolveCli(unnamed.tools, VERSION, names),
      sameAs(anInstanceOf(PreflightMismatch, { found: undefined, expected: VERSION })), `${names}: no version`);
    const broken = await toolsWith(t, { [first]: { text: '{' }, [other]: VERSION });
    const failure = await resolveCli(broken.tools, VERSION, names).then(() => null, error => error);
    assert.ok(failure instanceof Error && !(failure instanceof ToolsAbsent) && !(failure instanceof PreflightMismatch), `${names}: no JSON`);
  }
});
