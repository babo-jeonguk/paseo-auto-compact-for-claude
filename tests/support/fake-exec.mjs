// Shared core of the CI script preloads (claude-update-faults.mjs,
// watch-faults.mjs): replaces node:child_process execFile in the child that
// imports it. Every call is appended, in call order, as one JSON line
// `{ file, args, input }` to the file named by FAKE_EXEC_LOG, so a test can
// assert the exact commands a run issued and what each wrote to stdin.
// `answer(file, args, options)` returns `{ stdout }` or `{ code, stderr }`; a command it
// does not recognize (`undefined`) fails with exit code 127, so a write the
// test did not expect fails the run instead of passing unnoticed.
// FAKE_EXEC_STDIN_ERROR names a command by its leading arguments (such as
// "issue comment"): writing its input fails with EPIPE while the command
// itself exits 0, as when a real command exits without reading its input.
import childProcess from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { Writable } from 'node:stream';

export function installFakeExec(answer) {
  const log = process.env.FAKE_EXEC_LOG;
  const stdinError = process.env.FAKE_EXEC_STDIN_ERROR?.split(' ');
  childProcess.execFile = (file, args, options, callback) => {
    const failing = stdinError !== undefined && stdinError.every((word, index) => args[index] === word);
    const chunks = [];
    const stdin = new Writable({
      write(chunk, _encoding, done) {
        chunks.push(chunk);
        done(failing ? Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }) : null);
      },
    });
    queueMicrotask(() => {
      const input = Buffer.concat(chunks).toString('utf8');
      if (log) appendFileSync(log, `${JSON.stringify({ file, args, input })}\n`);
      const result = failing ? { stdout: '' } : answer(file, args, options)
        ?? { code: 127, stderr: `fake-exec: unexpected command ${file} ${args.join(' ')}\n` };
      if ('stdout' in result) callback(null, result.stdout, '');
      else callback(Object.assign(new Error(`Command failed: ${file}`), { code: result.code }), '', result.stderr);
    });
    return { stdin };
  };
  // The scripts import execFile by name; this makes that binding the fake.
  syncBuiltinESMExports();
}

// The endpoint of a `gh api --paginate --slurp <endpoint>` read, or undefined
// for any other gh call (a write through `gh api` is not a read).
export function apiRead(args) {
  return args.length === 4 && args[0] === 'api' && args[1] === '--paginate' && args[2] === '--slurp'
    ? args[3] : undefined;
}

// The slurped REST pages a fake answers for `endpoint` from the issues,
// comments (issue number → pages) and pulls fixtures; undefined for any other.
export function restPages(endpoint, { issues, comments, pulls }) {
  if (/^repos\/\{owner\}\/\{repo\}\/issues\?/.test(endpoint)) return issues;
  const comment = /^repos\/\{owner\}\/\{repo\}\/issues\/(\d+)\/comments\?/.exec(endpoint);
  if (comment) return JSON.stringify(JSON.parse(comments)[comment[1]] ?? [[]]);
  if (pulls !== undefined && /^repos\/\{owner\}\/\{repo\}\/pulls\?/.test(endpoint)) return pulls;
  return undefined;
}
