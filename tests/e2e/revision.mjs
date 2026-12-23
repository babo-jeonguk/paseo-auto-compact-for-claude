// The installed plugin's revision, checked against the commit its source gives
// for the ref a run asked for. The runners' one check of it: it ends verified,
// or, for a source it cannot ask, unverified in the report; all else fails.
import { mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';
import { exitedOnItsOwn, runCommand } from '../simulation/process-tree.mjs';
import { MINUTE_MS } from '../../shared/units.ts';

// How long one git command may take, a clone of the plugin's repository included.
const GIT_MS = 2 * MINUTE_MS;
const FULL_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

// The source has no commit for the ref.
export class RevisionUnresolved extends Error {
  name = 'RevisionUnresolved';

  constructor(remote, ref, cause) {
    super(`${remote} has no commit for ${ref}`, { cause });
    Object.assign(this, { remote, ref });
  }
}

// The installed revision is not the commit the ref names.
export class RevisionMismatch extends Error {
  name = 'RevisionMismatch';

  constructor(ref, expected, actual) {
    super(`installed ${actual || 'no revision'} for ${ref}, which is ${expected}`);
    Object.assign(this, { ref, expected, actual });
  }
}

// The repository of a GitHub shorthand source, or null for any other source.
export function githubRemote(source) {
  const [, repository] = /^(?:git|github):([\w.-]+\/[\w.-]+?)(?:\.git)?$/.exec(source) ?? [];
  return repository ? `https://github.com/${repository}.git` : null;
}

// The exit code of `git rev-parse --verify --quiet` for a name with no commit.
const NO_SUCH_COMMIT = 1;

// The commits of `remote`. The answer gives the full commit a ref names to
// Paseo's `action`, by the steps Paseo takes for it:
// - `install` reads an ordinary clone: a branch, then a tag, then whatever git
//   makes of the ref there, such as a SHA or a short one;
// - `update` takes a full SHA as the commit itself, then reads the refs the
//   remote lists: a branch, a tag, or a ref by its whole name
//   (`refs/heads/main`); a ref the remote does not list is read as an install
//   reads it.
// The clone goes to a folder of its own under `root` once a ref needs it, and is
// whole, so a lookup in it asks the remote for nothing. Git runs in `env`, the
// installer's own, so both read the same remote under the same configuration.
export function commitsOf(run, { remote, root, env, action }) {
  const git = (name, args, cwd) => runCommand(run, name, 'git', args, { timeout: GIT_MS, signal: run.signal, cwd, env });
  async function listed(ref) {
    // The commit an annotated tag leads to has a row of its own, `<tag>^{}`.
    const names = [`refs/heads/${ref}`, `refs/tags/${ref}^{}`, `refs/tags/${ref}`, `${ref}^{}`, ref];
    const { stdout } = await git('git ls-remote', ['ls-remote', '--', remote, ...names], root);
    const rows = new Map(stdout.split('\n').filter(Boolean).map(row => row.split('\t').reverse()));
    return rows.get(names.find(name => rows.has(name)));
  }
  async function clone() {
    const folder = await mkdtemp(join(root, 'revision-'));
    await git('git clone', ['clone', '--quiet', '--no-checkout', '--', remote, '.'], folder);
    return folder;
  }
  let cloning;
  async function cloned(ref) {
    const folder = await (cloning ??= clone());
    let missing;
    for (const name of [`refs/remotes/origin/${ref}`, `refs/tags/${ref}`, ref]) {
      try {
        return (await git('git rev-parse', ['rev-parse', '--verify', '--quiet', `${name}^{commit}`], folder)).stdout.trim();
      } catch (error) {
        if (!exitedOnItsOwn(error) || error.code !== NO_SUCH_COMMIT) throw error;
        missing = error;
      }
    }
    throw new RevisionUnresolved(remote, ref, missing);
  }
  return async (ref) => {
    // Git would read it as an option, and Paseo refuses it.
    if (ref.startsWith('-')) throw new RevisionUnresolved(remote, ref);
    if (action !== 'update') return cloned(ref);
    return FULL_SHA.test(ref) ? ref : await listed(ref) ?? cloned(ref);
  };
}

// Checks that `actual`, the revision Paseo reports after `action` (`install` or
// `update`), is the one `source` gives for `ref`, and keeps what it found in
// `checks[phase]` before it can fail. `fixture` is the one it was installed in.
export async function checkInstalledRevision({ run, fixture, source, ref, action, actual, phase, checks, remote = githubRemote(source) }) {
  const record = { source, ref, action, actual, status: 'failed' };
  checks[phase] = record;
  if (remote === null) {
    Object.assign(record, { status: 'unverified', reason: 'unsupported-source' });
    return;
  }
  record.expected = await commitsOf(run, { remote, root: fixture.root, env: fixture.env, action })(ref);
  if (actual !== record.expected) throw new RevisionMismatch(ref, record.expected, actual);
  record.status = 'verified';
}
