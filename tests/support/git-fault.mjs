// A preload the snapshot wrapper's tests give the wrapper's process
// (`--import`). It runs every git command the wrapper runs, and fails with a
// type error for one without a limit of a minute or less, so a wrapper that could wait for
// git forever stops at its first command. COMPACT_GIT_ADD names what
// happens once `git worktree add` has finished, one or both of: `gone`, its
// folder is removed; `cut`, it rejects as a command cut at its limit does, with
// its registration still locked, as a git that could not undo its work leaves it.
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { rm } from 'node:fs/promises';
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
  if (!args.includes('add')) return output;
  const faults = process.env.COMPACT_GIT_ADD?.split(' ') ?? [];
  const checkout = args.at(-2);
  if (faults.includes('cut')) await run(file, ['-C', args[args.indexOf('-C') + 1], 'worktree', 'lock', checkout], options);
  if (faults.includes('gone')) await rm(checkout, { recursive: true });
  if (faults.includes('cut'))
    throw Object.assign(new Error(`Command failed: ${file} ${args.join(' ')}`), { killed: true, signal: 'SIGTERM', code: null });
  return output;
}
