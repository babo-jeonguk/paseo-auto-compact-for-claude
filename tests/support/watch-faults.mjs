// Loaded with --import into the Paseo release watch's child process only: it
// fakes the two things the watch reaches, the gh CLI and the npm registry, so
// a test can make one of them fail without contacting GitHub or npm.
// WATCH_FAULT names which: "gh" fails every gh call, printing WATCH_GH_STDERR,
// "registry" answers 503. Importing it patches the process that imports it, so
// a test only hands its path to the child.
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';

const fault = process.env.WATCH_FAULT;
const ghStderr = process.env.WATCH_GH_STDERR ?? '';

childProcess.execFile = (_file, _args, _options, callback) => {
  queueMicrotask(() => fault === 'gh'
    ? callback(Object.assign(new Error('Command failed: gh'), { code: 4 }), '', `${ghStderr}\n`)
    : callback(null, '[]', ''));
  return { stdin: { end() {} } };
};
// The script imports execFile by name; this makes that binding the fake.
syncBuiltinESMExports();
globalThis.fetch = async () => fault === 'registry'
  ? new Response('{}', { status: 503 })
  : Response.json({ latest: '0.18.0', beta: '0.19.0-beta.1' });
