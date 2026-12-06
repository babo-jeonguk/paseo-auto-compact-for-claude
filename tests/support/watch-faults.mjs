// Loaded with --import into the Paseo release watch's child process only: it
// fakes the two things the watch reaches, the gh CLI (through fake-exec.mjs,
// which logs every command) and the npm registry, so a test can make one of
// them fail or assert the exact commands issued without contacting GitHub or
// npm. WATCH_FAULT names a failure: "gh" fails every gh call, printing
// WATCH_GH_STDERR, "registry" answers 503, "tags" answers dist-tags of the
// wrong shape. WATCH_ISSUES is the slurped REST pages the issues read prints;
// WATCH_COMMENTS maps an issue number to its comment pages.
import { apiRead, installFakeExec, restPages } from './fake-exec.mjs';
import { PASEO_BETA, PASEO_LATEST } from './update-fixtures.mjs';

const fault = process.env.WATCH_FAULT;
const ghStderr = process.env.WATCH_GH_STDERR ?? '';
const fixtures = { issues: process.env.WATCH_ISSUES ?? '[[]]', comments: process.env.WATCH_COMMENTS ?? '{}' };
const writes = new Set(['label create', 'issue create', 'issue comment']);

installFakeExec((file, args) => {
  if (file !== 'gh') return undefined;
  if (fault === 'gh') return { code: 4, stderr: `${ghStderr}\n` };
  const endpoint = apiRead(args);
  if (endpoint !== undefined) {
    const pages = restPages(endpoint, fixtures);
    return pages === undefined ? undefined : { stdout: pages };
  }
  return writes.has(`${args[0]} ${args[1]}`) ? { stdout: '' } : undefined;
});

globalThis.fetch = async () => {
  if (fault === 'registry') return new Response('{}', { status: 503 });
  if (fault === 'tags') return Response.json({ latest: 19 });
  return Response.json({ latest: PASEO_LATEST, beta: PASEO_BETA });
};
