import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CandidateTreeDiffers, checkCandidateTree } from '../ci/claude-candidate-tree.mjs';

const CLAUDE = '@anthropic-ai/claude-code';
const at = name => `node_modules/${name}`;
const PLATFORMS = { linux: { os: ['linux'], cpu: ['x64'], libc: ['glibc'] }, win32: { os: ['win32'], cpu: ['x64'] } };
const native = platform => `${CLAUDE}-${platform}-x64`;
const natives = Object.keys(PLATFORMS).map(native);
// What `npm query` reports of the simulation tools with one Claude Code
// release: the other platform's package is named, not installed. `extra` are
// more optional packages the release names, and `others` more that are installed.
function tools(version, { platform = 'linux', named = version, extra = {}, others = [] } = {}) {
  return [
    { name: 'tools', location: '' },
    { name: CLAUDE, version, location: at(CLAUDE), optionalDependencies: { ...Object.fromEntries(natives.map(name => [name, named])), ...extra } },
    { name: native(platform), version, location: at(native(platform)), ...PLATFORMS[platform] },
    { name: 'ws', version: '8.22.0', location: at('ws') },
    { name: 'react', version: '19.1.10', location: at('react') },
    ...others,
  ];
}
const changed = (name, before, after) => ({ location: at(name), before: before && `${name}@${before}`, after: after && `${name}@${after}` });
const without = (tree, name) => tree.filter(item => item.name !== name);
const edited = (tree, name, change) => tree.map(item => (item.name === name ? { ...item, ...change } : item));

for (const platform of Object.keys(PLATFORMS))
  test(`a candidate may change Claude Code and its native package on ${platform}`, () => {
    assert.deepEqual(checkCandidateTree('2.0.1', tools('2.0.0', { platform }), tools('2.0.1', { platform })),
      [changed(CLAUDE, '2.0.0', '2.0.1'), changed(native(platform), '2.0.0', '2.0.1')]);
  });

test('the locked release as the candidate changes nothing', () => {
  assert.deepEqual(checkCandidateTree('2.0.0', tools('2.0.0'), tools('2.0.0')), []);
});

test('a candidate may stop having a native package', () => {
  const after = edited(without(tools('2.0.1'), native('linux')), CLAUDE, { optionalDependencies: {} });
  assert.deepEqual(checkCandidateTree('2.0.1', tools('2.0.0'), after),
    [changed(CLAUDE, '2.0.0', '2.0.1'), changed(native('linux'), '2.0.0', null)]);
});

const helper = version => ({ name: 'helper', version, location: at('helper') });
const withHelper = version => tools(version, { extra: { helper: version }, others: [helper(version)] });
for (const [name, before, after, problem] of [
  ['another tool changed', tools('2.0.0'), edited(tools('2.0.1'), 'ws', { version: '8.23.4' }), changed('ws', '8.22.0', '8.23.4')],
  ['another tool was removed', tools('2.0.0'), without(tools('2.0.1'), 'react'), changed('react', '19.1.10', null)],
  ['another package was added', tools('2.0.0'), tools('2.0.1', { others: [helper('1.0.0')] }), changed('helper', null, '1.0.0')],
  ['another package took a tool\'s place at the same version', tools('2.0.0'), edited(tools('2.0.1'), 'ws', { name: 'fork' }),
    { location: at('ws'), before: 'ws@8.22.0', after: 'fork@8.22.0' }],
  ['it brought a helper for every platform', tools('2.0.0'), withHelper('2.0.1'), changed('helper', null, '2.0.1')],
  ['the locked release\'s helper for every platform is gone', withHelper('2.0.0'), tools('2.0.1'), changed('helper', '2.0.0', null)],
  ['Claude Code stayed at the locked release', tools('2.0.0'), tools('2.0.0'), changed(CLAUDE, '2.0.0', '2.0.0')],
  ['its native package is named by a range', tools('2.0.0'), tools('2.0.1', { named: '^2.0.0' }), changed(native('linux'), '2.0.0', '2.0.1')],
  ['its native package is of another release', tools('2.0.0'), edited(tools('2.0.1'), native('linux'), { version: '2.0.2' }),
    changed(native('linux'), '2.0.0', '2.0.2')],
])
  test(`the candidate is refused when ${name}, naming only that`, () => {
    assert.throws(() => checkCandidateTree('2.0.1', before, after), error => {
      assert.ok(error instanceof CandidateTreeDiffers, String(error));
      assert.deepEqual(error.problems, [problem]);
      return true;
    });
  });

test('the candidate is refused when Claude Code is gone', () => {
  assert.throws(() => checkCandidateTree('2.0.1', tools('2.0.0'), without(tools('2.0.0'), CLAUDE)),
    error => error instanceof CandidateTreeDiffers && error.problems.some(({ location, after }) => location === at(CLAUDE) && after === null));
});
