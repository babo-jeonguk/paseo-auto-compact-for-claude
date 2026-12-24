import assert from 'node:assert/strict';
import { test } from 'node:test';
import { settingsFields } from '../client/settings-fields.ts';
import { DEFAULT_SETTINGS, SettingsSchema } from '../shared/settings.ts';

test('the settings screen accepts exactly the values the settings contract accepts', () => {
  const fields = settingsFields();
  for (const [name, min, max] of /** @type {const} */ ([['threshold', 1, 10_000_000], ['idleMinutes', 1, 1_440]])) {
    const accepted = (value) => SettingsSchema.safeParse({ ...DEFAULT_SETTINGS, [name]: value }).success;
    for (const [value, read] of [[min - 1, null], [min, min], [max, max], [max + 1, null]]) {
      assert.equal(fields[name].parse(String(value)), read, `${name} ${value}`);
      assert.equal(accepted(value), read !== null, `${name} ${value}, by the contract`);
    }
  }
});

test('a saved value opens as text that reads back as the same value', () => {
  const fields = settingsFields();
  assert.deepEqual([1, 999, 1001, 200_000, 245_312, 10_000_000].map(value => fields.threshold.format(value)),
    ['1', '999', '1.001k', '200k', '245.312k', '10m']);
  assert.deepEqual([1, 55, 1440].map(value => fields.idleMinutes.format(value)), ['1', '55', '1440']);
  for (const [name, values] of /** @type {const} */ ([['threshold', [245_312, 1_000_001]], ['idleMinutes', [1440]]]))
    for (const value of [...values, DEFAULT_SETTINGS[name]])
      assert.equal(fields[name].parse(fields[name].format(value)), value, `${name} ${value}`);
});

test('the threshold reads token amounts, and the idle delay plain digits only', () => {
  const { threshold, idleMinutes } = settingsFields();
  const zeros = (length) => '1'.padStart(length, '0');
  for (const [text, tokens] of [[' 1.001K ', 1001], ['0.001k', 1], ['200000', 200_000], ['10.000001m', null], ['0.0001k', null],
    [zeros(64), 1], [` ${zeros(64)} `, 1], [zeros(65), null], ['', null], ['-1', null], ['1,000', null], ['5e1', null]])
    assert.equal(threshold.parse(text), tokens, `threshold ${JSON.stringify(text)}`);
  for (const [text, minutes] of [['055', 55], [zeros(65), 1], [' 55 ', null], ['', null], ['+55', null], ['55.0', null],
    ['5e1', null], ['1,000', null], ['1k', null], ['9007199254740993', null]])
    assert.equal(idleMinutes.parse(text), minutes, `idle delay ${JSON.stringify(text)}`);
});

test('only the idle delay asks for a number pad, which has no letters for k and m', () => {
  const { threshold, idleMinutes } = settingsFields();
  assert.deepEqual([threshold.keyboardType, idleMinutes.keyboardType], ['default', 'number-pad']);
});

test('the out-of-range texts and the Reset hint name the contract\'s bounds and defaults, the same on every device', () => {
  const { threshold, idleMinutes, resetHint } = settingsFields();
  const amounts = (text) => text.match(/\d[\d.,]*[km]?/g)?.map(amount => threshold.parse(amount.replaceAll(',', '')));
  assert.deepEqual(amounts(threshold.outOfRange)?.slice(-2), [1, 10_000_000]);
  assert.deepEqual(amounts(idleMinutes.outOfRange.replace(/\.$/, '')), [1, 1_440]);
  assert.deepEqual(amounts(resetHint), [DEFAULT_SETTINGS.threshold, DEFAULT_SETTINGS.idleMinutes]);
});
