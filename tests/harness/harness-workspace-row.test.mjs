// The sidebar row of a conversation's own workspace (workspaceRow in
// tests/simulation/fixture.mjs): Paseo's test ID for the row, made of the
// server ID the daemon announced and the workspace ID, so a runner opens the
// conversation it holds by its IDs and never another one with the same title.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NoServerInfo, workspaceRow } from '../simulation/fixture.mjs';
import { anInstanceOf, sameAs } from '../support/same.ts';

test('a workspace row is named by the announced server ID and the workspace ID', () => {
  assert.equal(workspaceRow({ serverId: 'srv_xY4ymIjeIPbw' }, 'wks_f2537236d1fd8fcd'),
    'sidebar-workspace-row-srv_xY4ymIjeIPbw:wks_f2537236d1fd8fcd');
});

test('a client that has heard no server info yet fails with its own type', () => {
  assert.throws(() => workspaceRow(null, 'wks_1'), sameAs(anInstanceOf(NoServerInfo, { workspaceId: 'wks_1' })));
});
