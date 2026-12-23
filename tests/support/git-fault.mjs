// A preload the snapshot wrapper's tests give the wrapper's process
// (`--import`). It runs every git command the wrapper runs, and fails with a
// type error for one without a limit of a minute or less, so a wrapper that could wait for
// git forever stops at its first command. With COMPACT_GIT_CUT set, `git
// worktree add` finishes and then rejects as a command cut at its limit does,
// leaving what a killed git leaves on Windows, or anywhere when it cannot
// clean up after itself: the checkout and its registration, still locked.
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { promisify } from 'node:util';

// The longest one git command may take, as the development guide says.
const GIT_LIMIT_MS = 60_000;
const run = promisify(childProcess.execFile);
// The wrapper promisifies execFile, which takes this property for its promise form.
childProcess.execFile = Object.assign(() => { throw new TypeError('the wrapper runs git through promisify(execFile)'); },
  { [promisify.custom]: runGit });
syncBuiltinESMExports();

async function runGit(file, args, options) {
  if (!(options?.timeout > 0 && options.timeout <= GIT_LIMIT_MS)) throw new TypeError(`git runs without its time limit: ${args.join(' ')}`);
  const output = await run(file, args, options);
  if (process.env.COMPACT_GIT_CUT !== undefined && args.includes('add')) {
    const root = args[args.indexOf('-C') + 1];
    await run(file, ['-C', root, 'worktree', 'lock', args.at(-2)], options);
    throw Object.assign(new Error(`Command failed: ${file} ${args.join(' ')}`), { killed: true, signal: 'SIGTERM', code: null });
  }
  return output;
}
