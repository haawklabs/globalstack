import assert from 'node:assert/strict';
import { test } from 'node:test';
import { acceptedWrites, replayWrite } from './azure-accepted-writes.mjs';

const fixtures = await acceptedWrites();
test('the accepted PUT suite retains all release cases and types', () => {
  assert.ok(fixtures.length >= 28);
  assert.ok(new Set(fixtures.map(item => item.resourceType.toLowerCase())).size >= 17);
});
for (const item of fixtures) {
  test(`Azure accepted PUT: ${item.id}`, async () => {
    const { observed, expected } = await replayWrite(item);
    assert.deepEqual(observed, expected);
  });
}
