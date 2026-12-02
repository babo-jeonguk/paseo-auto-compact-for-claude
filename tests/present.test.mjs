import assert from 'node:assert/strict';
import { test } from 'node:test';
import { present, ValueMissing } from './support/present.ts';
import { anInstanceOf, sameAs } from './support/same.ts';

test('a value that is there is given back as it is, whatever it is', () => {
  const row = { status: 'running' };
  assert.equal(present(row, 'the row'), row);
  assert.equal(present(new Map([['a', row]]).get('a'), 'the row of a').status, 'running', 'in place, as an expression');
  for (const value of [0, '', false, Number.NaN]) assert.equal(present(value, 'a falsy value'), value);
});

test('a value that is missing fails the test with what was missing and what was found instead', () => {
  for (const actual of [null, undefined])
    assert.throws(() => present(actual, 'the row of a'),
      sameAs(anInstanceOf(ValueMissing, { what: 'the row of a', actual })));
  assert.throws(() => present(undefined, 'the row of a'), assert.AssertionError, 'an assertion failure, as the runner shows one');
});
