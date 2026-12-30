// Stands in for npm in the SDK lock tests: `npm install --package-lock-only
// ... <name>@<version>...` pins the named packages in the working folder's
// package.json and package-lock.json, as npm does for an exact save. It takes
// only a command that resolves without installing, saves exactly and runs no
// script. `fakeNpmAlsoPins` in that package.json gives, by the version asked
// for, packages it changes besides those named.
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';

const read = async path => JSON.parse(await readFile(path, 'utf8'));
const write = (path, value) => writeFile(path, `${JSON.stringify(value, null, 2)}\n`);
const [command, ...words] = process.argv.slice(2);
assert.equal(command, 'install');
// npm 11 refuses a project install that gets allow-scripts from the
// environment, where `npm run` puts a user's setting.
assert.equal(process.env.npm_config_allow_scripts, undefined, 'EALLOWSCRIPTS');
assert.equal(process.env.npm_config_registry, 'https://registry.test', "npm's other settings");
for (const flag of ['--package-lock-only', '--save-dev', '--save-exact', '--ignore-scripts']) assert.ok(words.includes(flag), flag);
const asked = words.filter(word => !word.startsWith('--')).map(word => {
  const at = word.lastIndexOf('@');
  return [word.slice(0, at), word.slice(at + 1)];
});
const manifest = await read('package.json');
const lock = await read('package-lock.json');
Object.assign(manifest.devDependencies, Object.fromEntries(asked), manifest.fakeNpmAlsoPins?.[asked[0][1]]);
lock.packages[''].devDependencies = manifest.devDependencies;
for (const [name, version] of asked) lock.packages[`node_modules/${name}`].version = version;
await write('package.json', manifest);
await write('package-lock.json', lock);
