import assert from 'node:assert/strict';
import test from 'node:test';
import { createPublicationDiagnostic } from './publication-diagnostic.mjs';

test('publication diagnostics expose only the effective index and stable process identity', async () => {
  const env = { SEARCH_INDEX: 'documents', DATABASE_PASSWORD: 'synthetic-private' };
  const handler = createPublicationDiagnostic({ env });
  const first = await handler(), second = await handler();
  assert.deepEqual(first, second);
  assert.deepEqual(Object.keys(first.jsonBody).sort(), ['searchIndex', 'worker']);
  assert.ok(first.jsonBody.worker.instanceId && first.jsonBody.worker.processId);
  env.SEARCH_INDEX = 'missing-index';
  assert.equal((await handler()).jsonBody.searchIndex, 'missing-index');
  assert.deepEqual((await handler()).jsonBody.worker, first.jsonBody.worker);
});

test('missing effective publication configuration cannot report readiness', async () => {
  assert.equal((await createPublicationDiagnostic({ env: {} })()).status, 502);
});
