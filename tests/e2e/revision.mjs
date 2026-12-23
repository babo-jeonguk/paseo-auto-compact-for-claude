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

// The commits of `remote`, read from a clone in a folder of its own under
// `root`. The answer gives the full commit a ref names, as Paseo reads it: a
// branch, then a tag, then whatever git makes of it, such as a short SHA.
export async function commitsOf(run, { remote, root }) {
  const folder = await mkdtemp(join(root, 'revision-'));
  const git = (name, args) => runCommand(run, name, 'git', args, { timeout: GIT_MS, signal: run.signal, cwd: folder });
  await git('git clone', ['clone', '--quiet', '--no-checkout', '--filter=blob:none', '--', remote, '.']);
  return async (ref) => {
    // Git would read it as an option, and Paseo refuses it.
    if (ref.startsWith('-')) throw new RevisionUnresolved(remote, ref);
    let missing;
    for (const name of [`refs/remotes/origin/${ref}`, `refs/tags/${ref}`, ref]) {
      try {
        return (await git('git rev-parse', ['rev-parse', '--verify', '--quiet', `${name}^{commit}`])).stdout.trim();
      } catch (error) {
        if (!exitedOnItsOwn(error)) throw error;
        missing = error;
      }
    }
    throw new RevisionUnresolved(remote, ref, missing);
  };
}

// Checks that `actual`, the revision Paseo reports, is the one `source` gives
// for `ref`, and keeps what it found in `checks[phase]` before it can fail.
export async function checkInstalledRevision({ run, root, source, ref, actual, phase, checks, remote = githubRemote(source) }) {
  const record = { source, ref, actual, status: 'failed' };
  checks[phase] = record;
  if (remote === null) {
    Object.assign(record, { status: 'unverified', reason: 'unsupported-source' });
    return;
  }
  // A full SHA is the commit itself, so nothing is asked for it.
  record.expected = FULL_SHA.test(ref) ? ref : await (await commitsOf(run, { remote, root }))(ref);
  if (actual !== record.expected) throw new RevisionMismatch(ref, record.expected, actual);
  record.status = 'verified';
}
