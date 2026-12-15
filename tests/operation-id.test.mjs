import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomOperationId } from '../client/operation-id.ts';

const version4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

test("an operation ID is Web Crypto's own UUID when the device has one", () => {
  const crypto = { randomUUID: () => 'from-web-crypto', getRandomValues: () => assert.fail('the UUID is enough') };
  assert.equal(randomOperationId(crypto), 'from-web-crypto');
});

test("without Web Crypto's UUID, the ID is a version 4 UUID made from Web Crypto's random bytes", () => {
  const crypto = { getRandomValues: bytes => bytes.fill(0xff) };
  assert.equal(randomOperationId(crypto), 'ffffffff-ffff-4fff-bfff-ffffffffffff');
});

test('without Web Crypto, the ID is still a version 4 UUID, a new one each time', () => {
  const [first, second] = [randomOperationId({}), randomOperationId({})];
  assert.match(first, version4);
  assert.match(second, version4);
  assert.notEqual(first, second);
});
