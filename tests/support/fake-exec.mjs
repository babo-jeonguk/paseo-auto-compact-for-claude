// Shared core of the CI script preloads (claude-update-faults.mjs,
// watch-faults.mjs): replaces node:child_process execFile in the child that
// imports it. Every call is appended, in call order, as one JSON line
// `{ file, args, input }` to the file named by FAKE_EXEC_LOG, so a test can
// assert the exact commands a run issued. `answer(file, args)` returns
// `{ stdout }` or `{ code, stderr }`; a command it does not recognize
// (`undefined`) fails with exit code 127, so a write the test did not expect
// fails the run instead of passing unnoticed.
import childProcess from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

export function installFakeExec(answer) {
  const log = process.env.FAKE_EXEC_LOG;
  childProcess.execFile = (file, args, _options, callback) => {
    let input = null;
    queueMicrotask(() => {
      if (log) appendFileSync(log, `${JSON.stringify({ file, args, input })}\n`);
      const result = answer(file, args) ?? { code: 127, stderr: `fake-exec: unexpected command ${file} ${args.join(' ')}\n` };
      if ('stdout' in result) callback(null, result.stdout, '');
      else callback(Object.assign(new Error(`Command failed: ${file}`), { code: result.code }), '', result.stderr);
    });
    return { stdin: { end(text) { input = text ?? null; } } };
  };
  // The scripts import execFile by name; this makes that binding the fake.
  syncBuiltinESMExports();
}
