import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile, readdir } from 'node:fs/promises';

const workflows = new URL('../.github/workflows/', import.meta.url);
// The npm commands a workflow runs that install packages. A comment is not one.
const installs = async name => (await readFile(new URL(name, workflows), 'utf8')).split('\n')
  .filter(line => !line.trimStart().startsWith('#'))
  .filter(line => /\bnpm (ci|install|i|add)\b/.test(line)).map(line => line.trim());

// An install npm may resolve anew passes on the day it is written and changes
// with the registry, so the command itself is what can be checked.
test('the Check workflow installs only what the commit locks', async () => {
  const commands = await installs('check.yml');
  assert.ok(commands.length > 0, 'the workflow installs packages');
  assert.deepEqual(commands.filter(line => !/\bnpm ci\b/.test(line)), []);
});

for (const name of (await readdir(workflows)).filter(file => file.endsWith('.yml')))
  test(`${name} never installs with the lock file turned off`, async () => {
    assert.deepEqual((await installs(name)).filter(line => /--package-lock[= ]false|--no-package-lock/.test(line)), []);
  });
