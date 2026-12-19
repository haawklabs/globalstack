import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { maskIds, replayRequest } from './azure-request-replay.mjs';

const expectationsPath = new URL('../../../fixtures/local-expectations/azure-derived-local-expectations.json', import.meta.url);
const expectationDoc = JSON.parse(await readFile(expectationsPath, 'utf8'));
const knownMessageMismatches = new Set(JSON.parse(await readFile(new URL('../../../fixtures/local-expectations/message-mismatches.json', import.meta.url), 'utf8')).ids);
test('Azure expectation manifest is consistent', () => {
  assert.equal(knownMessageMismatches.size, 0);
  assert.equal(expectationDoc.expectationCount, expectationDoc.expectations.length);
  assert.ok(expectationDoc.allowedDepths.includes('provider-validation'));
});

for (const expectation of expectationDoc.expectations) {
  test(`Azure replay: ${expectation.id}`, async () => {
    const response = await replayRequest(expectation);
    assert.equal(response.status, expectation.expected.status, `${expectation.id} status`);
    // An empty captured error body establishes status only, not an error-code contract.
    if (expectation.expected.errorCode !== null) {
      assert.equal(response.errorCode, expectation.expected.errorCode, `${expectation.id} error code`);
    }
    if (expectation.expected.message != null) {
      assert.equal(maskIds(response.message), maskIds(expectation.expected.message), `${expectation.id} error message`);
    }
  });
}
