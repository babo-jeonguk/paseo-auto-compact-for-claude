// Child entry for the CI script tests (`ci-entry.mjs <module> ...args`): runs the
// module's `main` with the arguments and records how it settled in CI_RESULT_FILE,
// so the parent names a failure by its type and fields, never by what the script
// printed. A failure has the expected type only when it is an instance of that
// export of `from`, the same module the script imports, and only then are its
// fields read. A field the error lacks stays absent, so it cannot match an
// expected `undefined`; v8 serialization keeps the `undefined` values JSON would drop.
import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { inspect } from 'node:util';
import { serialize } from 'node:v8';

const [module, ...args] = process.argv.slice(2);
const load = path => import(pathToFileURL(resolve(path)).href);
const expected = process.env.CI_EXPECTED_ERROR === undefined ? undefined : JSON.parse(process.env.CI_EXPECTED_ERROR);

async function rejected(error) {
  process.exitCode = 1;
  const matched = expected !== undefined && error instanceof (await load(expected.from))[expected.type];
  const fields = matched ? Object.fromEntries(expected.keys.filter(key => key in error).map(key => [key, error[key]])) : {};
  return { outcome: 'rejected', type: matched ? expected.type : null, fields, inspected: inspect(error) };
}

const { main } = await load(module);
const outcome = await main(args).then(() => ({ outcome: 'resolved' }), rejected);
await writeFile(process.env.CI_RESULT_FILE, serialize(outcome));
