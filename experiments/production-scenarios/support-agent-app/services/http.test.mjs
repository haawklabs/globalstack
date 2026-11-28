import assert from 'node:assert/strict';
import test from 'node:test';
import { ServiceError, withRetries } from './http.mjs';

test('exhausted retries keep the last response body so callers can see which dependency failed', async () => {
  const body = { error: 'dependency-unavailable', service: 'contentsafety', status: 403 };
  await assert.rejects(withRetries('agent', async () => ({ status: 503, body, headers: {} }), { attempts: 2, sleep: async () => {} }),
    error => error instanceof ServiceError && error.status === 503 && error.body === body);
});
