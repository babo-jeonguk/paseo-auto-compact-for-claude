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

// The commits of `remote`, read from a clone in a folder of its own under
// `root`. The answer gives the full commit a ref names to Paseo's `action`:
// - `install` reads a branch, then a tag, then whatever git makes of the ref in
//   an ordinary clone, such as a SHA or a short one;
// - `update` takes a full SHA as the commit itself, and reads any other ref as
//   an install does, after which a ref the remote lists by its whole name
//   (`refs/heads/main`) is that one.
// The clone is whole, so a lookup asks the remote for nothing.
export async function commitsOf(run, { remote, root, action }) {
  const updating = action === 'update';
  const folder = await mkdtemp(join(root, 'revision-'));
  const git = (name, args) => runCommand(run, name, 'git', args, { timeout: GIT_MS, signal: run.signal, cwd: folder });
  await git('git clone', ['clone', '--quiet', '--no-checkout',
    ...(updating ? ['--config', 'remote.origin.fetch=+refs/*:refs/listed/*'] : []), '--', remote, '.']);
  return async (ref) => {
    // Git would read it as an option, and Paseo refuses it.
    if (ref.startsWith('-')) throw new RevisionUnresolved(remote, ref);
    if (updating && FULL_SHA.test(ref)) return ref;
    const listed = updating && ref.startsWith('refs/') ? [ref.replace('refs/', 'refs/listed/')] : [];
    let missing;
    for (const name of [`refs/remotes/origin/${ref}`, `refs/tags/${ref}`, ...listed, ref]) {
      try {
        return (await git('git rev-parse', ['rev-parse', '--verify', '--quiet', `${name}^{commit}`])).stdout.trim();
      } catch (error) {
        if (!exitedOnItsOwn(error) || error.code !== NO_SUCH_COMMIT) throw error;
        missing = error;
      }
    }
    throw new RevisionUnresolved(remote, ref, missing);
  };
}

// Checks that `actual`, the revision Paseo reports after `action` (`install` or
// `update`), is the one `source` gives for `ref`, and keeps what it found in `checks[phase]` before it can fail.
export async function checkInstalledRevision({ run, root, source, ref, action, actual, phase, checks, remote = githubRemote(source) }) {
  const record = { source, ref, action, actual, status: 'failed' };
  checks[phase] = record;
  if (remote === null) {
    Object.assign(record, { status: 'unverified', reason: 'unsupported-source' });
    return;
  }
  record.expected = await (await commitsOf(run, { remote, root, action }))(ref);
  if (actual !== record.expected) throw new RevisionMismatch(ref, record.expected, actual);
  record.status = 'verified';
}
