// The forced end of a process tree (tests/support/tree-force.ts): what one
// attempt established, for the unit tests' scope and the harness's stop alike.
// A real group's end is proven in scope.test.mjs and harness-process-tree.test.mjs.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { forceProcessGroup, forceRunningWindowsTree } from './support/tree-force.ts';

const coded = code => Object.assign(new Error(code), { code });

test('a group is killed as a whole; one with nobody left is gone, and any other refusal is the failure', () => {
  const kills = [];
  assert.equal(forceProcessGroup({ kill: (...call) => { kills.push(call); } }, 42), 'sent');
  assert.deepEqual(kills, [[-42, 'SIGKILL']]);
  assert.equal(forceProcessGroup({ kill: () => { throw coded('ESRCH'); } }, 42), 'gone');
  const refused = coded('EPERM');
  assert.equal(forceProcessGroup({ kill: () => { throw refused; } }, 42).cause, refused);
});

test('a taskkill that fails is the failure unless the child exited before it was reached', () => {
  const failed = { status: 128, stderr: 'not found' }, timedOut = { status: null, error: coded('ETIMEDOUT') };
  const running = () => true, exited = () => { throw coded('ESRCH'); }, unreadable = () => { throw coded('EPERM'); };
  for (const [name, reply, kill, expected, probed] of [
    ['it ended the tree', { status: 0 }, exited, 'sent', []],
    ['the child had exited', failed, exited, 'gone', [[42, 0]]],
    ['the child still runs', failed, running, failed, [[42, 0]]],
    ['the child cannot be asked about', failed, unreadable, failed, [[42, 0]]],
    // Whether the child is gone says nothing about a tree taskkill never finished with.
    ['it never finished', timedOut, exited, timedOut, []],
  ]) {
    const calls = [], probes = [];
    const host = { spawnSync: (...call) => { calls.push(call); return reply; }, kill: (...call) => { probes.push(call); return kill(); } };
    assert.equal(forceRunningWindowsTree(host, 42, 500), expected, name);
    assert.deepEqual(calls, [['taskkill', ['/pid', '42', '/T', '/F'], { windowsHide: true, encoding: 'utf8', timeout: 500 }]], name);
    assert.deepEqual(probes, probed, name);
  }
});
