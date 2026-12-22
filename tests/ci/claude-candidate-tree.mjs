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

// `problems` lists each package that changed without being part of the candidate.
export class CandidateTreeDiffers extends Error {
  name = 'CandidateTreeDiffers';
  constructor(candidate, problems) {
    super(`Installing Claude Code ${candidate} changed more than Claude Code:\n${problems.join('\n')}`);
    this.candidate = candidate;
    this.problems = problems;
  }
}

const byLocation = inventory => new Map(inventory.filter(({ location }) => location !== '').map(item => [item.location, item]));
// Where a Claude Code release's native packages are installed, by the exact
// versions its own manifest names. A range there is not a pinned package.
const nativeOf = claude => new Map(Object.entries(claude?.optionalDependencies ?? {})
  .map(([name, version]) => [`node_modules/${name}`, version]));

// Returns what changed, each as `<location>: <before> -> <after>`.
export function checkCandidateTree(candidate, before, after) {
  const [old, installed] = [byLocation(before), byLocation(after)];
  const home = `node_modules/${CLAUDE}`;
  const problems = [];
  const changes = [];
  if (installed.get(home)?.version !== candidate)
    problems.push(`${home}: expected ${candidate}, installed ${installed.get(home)?.version ?? 'nothing'}`);
  const [oldNative, native] = [nativeOf(old.get(home)), nativeOf(installed.get(home))];
  for (const location of new Set([...old.keys(), ...installed.keys()])) {
    const from = old.get(location)?.version;
    const to = installed.get(location)?.version;
    if (from === to) continue;
    const change = `${location}: ${from ?? 'nothing'} -> ${to ?? 'nothing'}`;
    changes.push(change);
    // What was there belonged to the old release, and what is there now to the candidate.
    const wasClaude = from === undefined || location === home || oldNative.get(location) === from;
    const isCandidate = to === undefined || location === home || (to === candidate && native.get(location) === candidate);
    if (!wasClaude || !isCandidate) problems.push(change);
  }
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
    console.log(`Claude Code ${candidate} is the only change to the simulation tools:\n${changes.join('\n') || 'none: it is the locked release'}`);
  }
}
