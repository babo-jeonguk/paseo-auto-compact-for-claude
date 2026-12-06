// Loaded with --import into the Claude Code update script's child process only:
// fakes the gh CLI, git, npm and the npm registry (through fake-exec.mjs, which
// logs every command) so tests exercise real CLI parsing, boundary validation,
// planning and the exact commands issued without contacting GitHub or npm.
// CLAUDE_UPDATE_FAULT: "gh" fails every gh call printing CLAUDE_UPDATE_GH_STDERR,
// "registry" answers 503, "packument" answers a packument without `time`.
// CLAUDE_UPDATE_OPEN_PRS / CLAUDE_UPDATE_ISSUES are the JSON gh lists;
// CLAUDE_UPDATE_GIT_STATUS is what `git status --porcelain` prints.
import { installFakeExec } from './fake-exec.mjs';
import { CLAUDE_IMMATURE, CLAUDE_MATURE } from './update-fixtures.mjs';

const fault = process.env.CLAUDE_UPDATE_FAULT ?? 'ok';
const ghStderr = process.env.CLAUDE_UPDATE_GH_STDERR ?? '';
const openPrs = process.env.CLAUDE_UPDATE_OPEN_PRS ?? '[]';
const issues = process.env.CLAUDE_UPDATE_ISSUES ?? '[]';
const gitStatus = process.env.CLAUDE_UPDATE_GIT_STATUS ?? ' M tests/simulation/package.json\n';
const npm = process.env.npm_execpath;

const writes = new Set(['label create', 'issue create', 'issue edit', 'issue comment', 'pr create', 'pr edit']);
const gitWrites = new Set(['config', 'checkout', 'add', 'commit', 'push']);

installFakeExec((file, args) => {
  if (file === 'gh') {
    if (fault === 'gh') return { code: 4, stderr: `${ghStderr}\n` };
    const command = `${args[0]} ${args[1]}`;
    if (command === 'pr list') return { stdout: openPrs };
    if (command === 'issue list') return { stdout: issues };
    if (writes.has(command)) return { stdout: '' };
    return undefined;
  }
  if (file === 'git') {
    if (args[0] === 'status') return { stdout: gitStatus };
    if (gitWrites.has(args[0])) return { stdout: '' };
    return undefined;
  }
  if (file === process.execPath && npm && args[0] === npm) {
    if (args[1] === 'install' || (args[1] === 'run' && args[2] === 'check')) return { stdout: '' };
  }
  return undefined;
});

globalThis.fetch = async () => {
  if (fault === 'registry') return new Response('{}', { status: 503 });
  if (fault === 'packument') return Response.json({ versions: { [CLAUDE_MATURE]: {} } });
  return Response.json({
    'dist-tags': { latest: CLAUDE_IMMATURE },
    versions: { [CLAUDE_MATURE]: {}, [CLAUDE_IMMATURE]: {} },
    time: {
      created: '2020-01-01T00:00:00.000Z',
      modified: '2020-01-02T00:00:00.000Z',
      [CLAUDE_MATURE]: '2020-01-02T00:00:00.000Z',
      [CLAUDE_IMMATURE]: '2999-01-01T00:00:00.000Z',
    },
  });
};
