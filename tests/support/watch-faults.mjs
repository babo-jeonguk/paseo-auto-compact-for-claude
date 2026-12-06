// Loaded with --import into the Paseo release watch's child process only: it
// fakes the two things the watch reaches, the gh CLI (through fake-exec.mjs,
// which logs every command) and the npm registry, so a test can make one of
// them fail or assert the exact commands issued without contacting GitHub or
// npm. WATCH_FAULT names a failure: "gh" fails every gh call, printing
// WATCH_GH_STDERR, "registry" answers 503, "tags" answers dist-tags of the
// wrong shape. WATCH_ISSUES is the JSON `gh issue list` prints.
import { installFakeExec } from './fake-exec.mjs';
import { PASEO_BETA, PASEO_LATEST } from './update-fixtures.mjs';

const fault = process.env.WATCH_FAULT;
const ghStderr = process.env.WATCH_GH_STDERR ?? '';
const issues = process.env.WATCH_ISSUES ?? '[]';
const writes = new Set(['label create', 'issue create', 'issue edit', 'issue comment']);

installFakeExec((file, args) => {
  if (file !== 'gh') return undefined;
  if (fault === 'gh') return { code: 4, stderr: `${ghStderr}\n` };
  const command = `${args[0]} ${args[1]}`;
  if (command === 'issue list') return { stdout: issues };
  if (writes.has(command)) return { stdout: '' };
  return undefined;
});

globalThis.fetch = async () => {
  if (fault === 'registry') return new Response('{}', { status: 503 });
  if (fault === 'tags') return Response.json({ latest: 19 });
  return Response.json({ latest: PASEO_LATEST, beta: PASEO_BETA });
};
