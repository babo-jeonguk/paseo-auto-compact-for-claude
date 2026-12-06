// Loaded with --import into the Claude Code update script's child process only:
// fakes the gh CLI and the npm registry so tests exercise real CLI parsing,
// boundary validation, and error reporting without contacting GitHub or npm.
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';

const fault = process.env.CLAUDE_UPDATE_FAULT ?? 'ok';
const ghStderr = process.env.CLAUDE_UPDATE_GH_STDERR ?? '';
const openPrs = process.env.CLAUDE_UPDATE_OPEN_PRS ?? '[]';
const issues = process.env.CLAUDE_UPDATE_ISSUES ?? '[]';

// Fixed dates far in the past (always mature) and far in the future (always immature)
// so tests remain deterministic without touching the real clock.
const defaultPackument = {
  'dist-tags': { latest: '2.9.999' },
  versions: {
    '2.1.306': {},
    '2.9.998': {},
    '2.9.999': {},
  },
  time: {
    created: '2020-01-01T00:00:00.000Z',
    modified: '2020-01-02T00:00:00.000Z',
    '2.1.306': '2020-01-01T00:00:00.000Z',
    '2.9.998': '2020-01-02T00:00:00.000Z',
    '2.9.999': '2099-01-01T00:00:00.000Z',
  },
};

childProcess.execFile = (_file, args, _options, callback) => {
  queueMicrotask(() => {
    if (fault === 'gh') {
      callback(Object.assign(new Error('Command failed: gh'), { code: 4 }), '', `${ghStderr}\n`);
      return;
    }
    if (args[0] === 'pr' && args[1] === 'list') {
      callback(null, openPrs, '');
      return;
    }
    if (args[0] === 'issue' && args[1] === 'list') {
      callback(null, issues, '');
      return;
    }
    callback(null, '', '');
  });
  return { stdin: { end() {} } };
};
syncBuiltinESMExports();

globalThis.fetch = async () => {
  if (fault === 'registry') return new Response('{}', { status: 503 });
  if (fault === 'packument') return Response.json({ versions: { '2.9.998': {} } });
  return Response.json(defaultPackument);
};
