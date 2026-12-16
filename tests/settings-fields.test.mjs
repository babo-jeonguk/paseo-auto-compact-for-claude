import assert from 'node:assert/strict';
import { test } from 'node:test';
import { settingsFields } from '../client/settings-fields.ts';
import { DEFAULT_SETTINGS, SettingsSchema } from '../shared/settings.ts';

test('the settings screen accepts exactly the values the settings contract accepts', () => {
  const fields = settingsFields();
  for (const name of /** @type {const} */ (['threshold', 'idleMinutes'])) {
    const { min, max } = fields[name];
    const accepted = (value) => SettingsSchema.safeParse({ ...DEFAULT_SETTINGS, [name]: value }).success;
    assert.deepEqual([accepted(min - 1), accepted(min), accepted(max), accepted(max + 1)], [false, true, true, false], name);
  }
});

test('the bounds have their agreed values', () => {
  const { threshold, idleMinutes } = settingsFields();
  assert.deepEqual([threshold.min, threshold.max], [1, 10_000_000]);
  assert.deepEqual([idleMinutes.min, idleMinutes.max], [1, 1_440]);
});

test('the out-of-range texts and the Reset hint name the contract\'s bounds and defaults, the same on every device', () => {
  const fields = settingsFields();
  assert.equal(fields.threshold.outOfRange, 'Use 200k or 1.5m (1–10m).');
  assert.equal(fields.idleMinutes.outOfRange, 'Enter a number from 1 to 1,440.');
  assert.equal(fields.resetHint, '200,000 tokens · 55 min');
});
