// Loaded with --import into the Claude Code update script's child process only:
// fakes the gh CLI, git, npm and the npm registry (through fake-exec.mjs, which
// logs every command) so tests exercise real CLI parsing, boundary validation,
// planning and the exact commands issued without contacting GitHub or npm.
// CLAUDE_UPDATE_FAULT: "gh" fails every gh call printing CLAUDE_UPDATE_GH_STDERR,
// "registry" answers 503, "packument" answers a packument without `time`.
// CLAUDE_UPDATE_ISSUES / CLAUDE_UPDATE_PULLS are the slurped REST pages the
// issues and pulls reads print, CLAUDE_UPDATE_COMMENTS maps an issue number to
// its comment pages, and CLAUDE_UPDATE_GIT_STATUS is what
// `git status --porcelain` prints.
import { apiRead, installFakeExec, restPages } from './fake-exec.mjs';
import { CLAUDE_IMMATURE, CLAUDE_MATURE } from './update-fixtures.mjs';

const fault = process.env.CLAUDE_UPDATE_FAULT ?? 'ok';
const ghStderr = process.env.CLAUDE_UPDATE_GH_STDERR ?? '';
const fixtures = {
  issues: process.env.CLAUDE_UPDATE_ISSUES ?? '[[]]',
  comments: process.env.CLAUDE_UPDATE_COMMENTS ?? '{}',
  pulls: process.env.CLAUDE_UPDATE_PULLS ?? '[[]]',
};
const gitStatus = process.env.CLAUDE_UPDATE_GIT_STATUS ?? ' M tests/simulation/package.json\n';
const npm = process.env.npm_execpath;

const writes = new Set(['label create', 'issue create', 'issue comment', 'pr create', 'pr edit']);
const gitWrites = new Set(['config', 'checkout', 'add', 'commit', 'push']);

installFakeExec((file, args, options) => {
  if (file === 'gh') {
    if (fault === 'gh') return { code: 4, stderr: `${ghStderr}\n` };
    const endpoint = apiRead(args);
    if (endpoint !== undefined) {
      const pages = restPages(endpoint, fixtures);
      return pages === undefined ? undefined : { stdout: pages };
    }
    return writes.has(`${args[0]} ${args[1]}`) ? { stdout: '' } : undefined;
  }
  if (file === 'git') {
    if (args[0] === 'status') return { stdout: gitStatus };
    if (gitWrites.has(args[0])) return { stdout: '' };
    return undefined;
  }
  if (file === process.execPath && npm && args[0] === npm) {
    // npm 11 refuses a project install that gets allow-scripts from the
    // environment, where `npm run` puts a user's setting.
    if (args[1] === 'install' && (options.env ?? process.env).npm_config_allow_scripts !== undefined)
      return { code: 1, stderr: 'npm error code EALLOWSCRIPTS\n' };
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
