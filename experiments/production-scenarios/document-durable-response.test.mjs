import assert from 'node:assert/strict';
import { test } from 'node:test';
import { verifyDurableInstanceResponse } from './document-durable-response.mjs';

test('documented in-progress Durable status responses are accepted as observations only', () => {
  for (const runtimeStatus of ['Pending', 'Running', 'Suspended', 'ContinuedAsNew']) {
    assert.equal(verifyDurableInstanceResponse({ status: 202, body: { runtimeStatus } }).runtimeStatus, runtimeStatus);
  }
  assert.equal(verifyDurableInstanceResponse({ status: 200, body: { runtimeStatus: 'Completed' } }).runtimeStatus, 'Completed');
});

test('missing instances, authorization failures and generic accepted responses cannot qualify', () => {
  for (const response of [{ status: 404, body: {} }, { status: 403, body: {} }, { status: 202, body: {} },
    { status: 202, body: { runtimeStatus: 'Completed' } }, { status: 202, body: { runtimeStatus: 'Failed' } }]) {
    assert.throws(() => verifyDurableInstanceResponse(response));
  }
});
