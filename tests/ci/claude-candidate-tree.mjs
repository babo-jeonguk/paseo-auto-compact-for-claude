// The weekly Claude Code update installs a release chosen at run time over
// the locked simulation tools. This checks that nothing but Claude Code and
// its native packages changed, so a lane tests the candidate with the tools
// the commit locks (docs/testing.md "CI").
//
//   node tests/ci/claude-candidate-tree.mjs <candidate> <before.json> <after.json>
//
// Both files are `npm query '*' --prefix tests/simulation --json`, taken before
// and after the candidate's install.
import { readFile } from 'node:fs/promises';

const CLAUDE = '@anthropic-ai/claude-code';
const HOME = `node_modules/${CLAUDE}`;
const described = ({ location, before, after }) => `${location}: ${before ?? 'nothing'} -> ${after ?? 'nothing'}`;

// More than the candidate changed. Each of `problems` holds a `location` with the
// package `before` and `after` there as `name@version`, null for none.
export class CandidateTreeDiffers extends Error {
  name = 'CandidateTreeDiffers';
  constructor(candidate, problems) {
    super(`Installing Claude Code ${candidate} changed more than Claude Code:\n${problems.map(described).join('\n')}`);
    this.candidate = candidate;
    this.problems = problems;
  }
}

const byLocation = inventory => new Map(inventory.filter(({ location }) => location !== '').map(item => [item.location, item]));
const identity = item => (item === undefined ? null : `${item.name}@${item.version}`);

// The locations of what belongs to the Claude Code release in a tree: its own
// package, and the native packages installed for this platform. Those are the
// optional packages its manifest names at the release's exact version, which
// state the OS and CPU they are for; a helper for every platform states none.
function releaseOf(tree) {
  const claude = tree.get(HOME);
  if (claude?.name !== CLAUDE) return new Set();
  return new Set([HOME, ...Object.entries(claude.optionalDependencies ?? {}).filter(([name, spec]) => {
    const item = tree.get(`node_modules/${name}`);
    return item?.name === name && spec === claude.version && item.version === claude.version && item.os?.length > 0 && item.cpu?.length > 0;
  }).map(([name]) => `node_modules/${name}`)]);
}

// Returns what changed, each as a problem is reported.
export function checkCandidateTree(candidate, before, after) {
  const [old, installed] = [byLocation(before), byLocation(after)];
  const [oldRelease, release] = [releaseOf(old), releaseOf(installed)];
  const changes = [...new Set([...old.keys(), ...installed.keys()])]
    .map(location => ({ location, before: identity(old.get(location)), after: identity(installed.get(location)) }))
    .filter(change => change.before !== change.after);
  // What was there belonged to the old release, and what is there now to the candidate.
  const problems = changes.filter(({ location, before: was, after: is }) =>
    (was !== null && !oldRelease.has(location)) || (is !== null && !release.has(location)));
  const claude = identity(installed.get(HOME));
  if (claude !== `${CLAUDE}@${candidate}` && !problems.some(({ location }) => location === HOME))
    problems.push({ location: HOME, before: identity(old.get(HOME)), after: claude });
  if (problems.length) throw new CandidateTreeDiffers(candidate, problems);
  return changes;
}

if (import.meta.main) {
  const [candidate, before, after, ...rest] = process.argv.slice(2);
  if (after === undefined || rest.length) {
    console.error('usage: node tests/ci/claude-candidate-tree.mjs <candidate> <before.json> <after.json>');
    process.exitCode = 2;
  } else {
    const read = async path => JSON.parse(await readFile(path, 'utf8'));
    const changes = checkCandidateTree(candidate, await read(before), await read(after));
    console.log(`Claude Code ${candidate} is the only change to the simulation tools:\n${changes.map(described).join('\n') || 'none: it is the locked release'}`);
  }
}
