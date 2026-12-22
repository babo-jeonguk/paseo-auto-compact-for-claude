// Stands in for npm in the SDK lock tests: `npm install --package-lock-only
// ... <name>@<version>...` pins the named packages in the working folder's
// package.json and package-lock.json, as npm does for an exact save. A
// `fakeNpmAlsoPins` field in that package.json names packages it changes
// besides those it was asked for.
import { readFile, writeFile } from 'node:fs/promises';

const read = async path => JSON.parse(await readFile(path, 'utf8'));
const write = (path, value) => writeFile(path, `${JSON.stringify(value, null, 2)}\n`);
const asked = process.argv.slice(2).filter(word => /^@.+@/.test(word)).map(word => {
  const at = word.lastIndexOf('@');
  return [word.slice(0, at), word.slice(at + 1)];
});
const manifest = await read('package.json');
const lock = await read('package-lock.json');
Object.assign(manifest.devDependencies, Object.fromEntries(asked), manifest.fakeNpmAlsoPins);
lock.packages[''].devDependencies = manifest.devDependencies;
for (const [name, version] of asked) lock.packages[`node_modules/${name}`].version = version;
await write('package.json', manifest);
await write('package-lock.json', lock);
