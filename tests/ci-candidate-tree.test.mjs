import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CandidateTreeDiffers, checkCandidateTree } from './ci/claude-candidate-tree.mjs';

const CLAUDE = 'node_modules/@anthropic-ai/claude-code';
const LINUX = `${CLAUDE}-linux-x64`;
const names = [`${LINUX}`, `${CLAUDE}-win32-x64`].map(location => location.replace('node_modules/', ''));
// What `npm query` reports of the simulation tools with one Claude Code
// release, on Linux: the other platform's package is named, not installed.
const tools = (version, native = version) => [
  { name: 'tools', location: '' },
  { name: '@anthropic-ai/claude-code', version, location: CLAUDE, optionalDependencies: Object.fromEntries(names.map(name => [name, native])) },
  { name: names[0], version, location: LINUX },
  { name: 'ws', version: '8.22.0', location: 'node_modules/ws' },
  { name: 'react', version: '19.1.10', location: 'node_modules/react' },
];

test('a candidate may change Claude Code and its native package', () => {
  assert.deepEqual(checkCandidateTree('2.0.1', tools('2.0.0'), tools('2.0.1')), [`${CLAUDE}: 2.0.0 -> 2.0.1`, `${LINUX}: 2.0.0 -> 2.0.1`]);
});

test('the locked release as the candidate changes nothing', () => {
  assert.deepEqual(checkCandidateTree('2.0.0', tools('2.0.0'), tools('2.0.0')), []);
});

test('a candidate may stop using a native package', () => {
  const after = tools('2.0.1').filter(item => item.location !== LINUX);
  assert.deepEqual(checkCandidateTree('2.0.1', tools('2.0.0'), after), [`${CLAUDE}: 2.0.0 -> 2.0.1`, `${LINUX}: 2.0.0 -> nothing`]);
});

const helper = { name: 'helper', version: '1.0.0', location: 'node_modules/helper' };
for (const [name, after, location] of [
  ['another tool changed', tools('2.0.1').map(item => (item.name === 'ws' ? { ...item, version: '8.23.4' } : item)), 'node_modules/ws'],
  ['another tool was removed', tools('2.0.1').filter(item => item.name !== 'react'), 'node_modules/react'],
  ['another package was added', [...tools('2.0.1'), helper], 'node_modules/helper'],
  ['Claude Code stayed at the locked release', tools('2.0.0'), CLAUDE],
  ['Claude Code is gone', tools('2.0.0').filter(item => item.location !== CLAUDE), CLAUDE],
  ['its native package is named by a range', tools('2.0.1', '^2.0.0'), LINUX],
  ['its native package is of another release', tools('2.0.1').map(item => (item.location === LINUX ? { ...item, version: '2.0.2' } : item)), LINUX],
])
  test(`the candidate is refused when ${name}, naming it`, () => {
    assert.throws(() => checkCandidateTree('2.0.1', tools('2.0.0'), after),
      error => error instanceof CandidateTreeDiffers && error.problems.some(problem => problem.startsWith(`${location}:`)));
  });
