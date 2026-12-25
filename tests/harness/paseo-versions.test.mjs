import assert from 'node:assert/strict';
import { test } from 'node:test';
import { requiredPaseoChecks } from '../simulation/paseo-versions.mjs';

test('a stable Paseo from 0.19.0 on may not skip timeline rewind or provider switching, pinned or not', () => {
  for (const version of ['0.19.0', '0.19.3', '0.21.2', '0.100.0', '1.0.0'])
    assert.deepEqual([...requiredPaseoChecks(version)], ['timeline rewind', 'provider switching'], version);
});

test('an older or prerelease Paseo, or no exact version, may skip both', () => {
  for (const version of ['0.9.9', '0.18.99', '0.17.0-beta.1', '0.22.0-beta.1', 'next', '^0.21.0', ''])
    assert.deepEqual([...requiredPaseoChecks(version)], [], version);
});
