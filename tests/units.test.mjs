import assert from 'node:assert/strict';
import test from 'node:test';
import { DAY_MS, HOUR_MS, MINUTE_MS, SECOND_MS, TOKENS_PER_K, TOKENS_PER_M } from '../shared/units.ts';

test('the units every duration and token count is written in have their agreed values', () => {
  assert.equal(SECOND_MS, 1_000);
  assert.equal(MINUTE_MS, 60_000);
  assert.equal(HOUR_MS, 3_600_000);
  assert.equal(DAY_MS, 86_400_000);
  assert.equal(TOKENS_PER_K, 1_000);
  assert.equal(TOKENS_PER_M, 1_000_000);
});
