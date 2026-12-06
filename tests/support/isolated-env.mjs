// The environment a CI script test hands its child: only what Node and tsx
// need to start, a HOME that is the test's own folder (so no real gh or git
// credentials are found), a GIT_DIR that does not exist (so a real git command
// can never touch this checkout), and the test's own values. Nothing else is
// inherited from the runner, so GITHUB_*, npm_* and GH_TOKEN reach the child
// only when a test passes them.
import { join } from 'node:path';

export function isolatedEnv(home, values = {}) {
  const env = { PATH: process.env.PATH, HOME: home, USERPROFILE: home, GIT_DIR: join(home, 'no-git') };
  // Windows processes need SystemRoot to load system libraries.
  if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
  return { ...env, ...values };
}

// The faked commands a run issued, in order, as argv arrays, read from the
// FAKE_EXEC_LOG file; npm started as `node <npm_execpath>` reads as `npm`.
export function execCalls(text, npmExecPath) {
  return text.split('\n').filter(Boolean).map(line => JSON.parse(line)).map(({ file, args, input }) => ({
    argv: file === process.execPath && args[0] === npmExecPath ? ['npm', ...args.slice(1)] : [file, ...args],
    input,
  }));
}
