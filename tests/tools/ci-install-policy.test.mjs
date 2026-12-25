import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile, readdir } from 'node:fs/promises';

const workflows = new URL('../../.github/workflows/', import.meta.url);
const files = (await readdir(workflows)).filter(name => /\.ya?ml$/.test(name));
// The commands a workflow runs that install npm packages, each whole and on
// its own: continued lines are joined and joined commands are split. Prose,
// such as a step's name or a comment, does not start with the command.
const installs = async name => (await readFile(new URL(name, workflows), 'utf8')).replaceAll(/\\\n\s*/g, ' ').split('\n')
  .flatMap(line => line.replace(/^\s*(- )?(run: )?/, '').replace(/\s#.*$/, '').split(/&&|\|\||[;|]/))
  .map(command => command.trim()).filter(command => /^npm (ci|install|i|add)\b/.test(command));

// An install npm may resolve anew passes on the day it is written and changes
// with the registry, so the command itself is what can be checked.
test('the Check workflow installs only what the commit locks', async () => {
  const commands = await installs('check.yml');
  assert.ok(commands.length > 0, 'the workflow installs packages');
  assert.deepEqual(commands.filter(command => !command.startsWith('npm ci')), []);
});

for (const name of files)
  test(`${name} never installs with the lock file turned off`, async () => {
    assert.deepEqual((await installs(name)).filter(command => /--package-lock[= ]false|--no-package-lock/.test(command)), []);
  });
