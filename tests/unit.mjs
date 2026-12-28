// The unit-test command (`npm test`): runs every unit test the discovery in
// tests/support/unit-files.mjs finds, nested ones included, in one process
// with the focused run's flags, with any arguments npm passes on. Node's test
// runner takes globs but cannot leave folders out, so the files are named.
// `--sdk` leaves out the tests no Paseo SDK version changes.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { unitRunArgs } from './support/unit-files.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const args = process.argv.slice(2);
const sdk = args[0] === '--sdk';
const run = spawnSync(process.execPath, [...unitRunArgs(root, { sdk }), ...(sdk ? args.slice(1) : args)], { cwd: root, stdio: 'inherit' });
if (run.error) throw run.error;
// A runner ended by a signal has no exit code of its own; it failed.
process.exitCode = run.status ?? 1;
