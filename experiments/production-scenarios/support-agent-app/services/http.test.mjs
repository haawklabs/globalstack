import assert from 'node:assert/strict';
import test from 'node:test';
import { jsonExchange, ServiceError, withRetries } from './http.mjs';

test('exhausted retries keep the last response body so callers can see which dependency failed', async () => {
  const body = { error: 'dependency-unavailable', service: 'contentsafety', status: 403 };
  await assert.rejects(withRetries('agent', async () => ({ status: 503, body, headers: {} }), { attempts: 2, sleep: async () => {} }),
    error => error instanceof ServiceError && error.status === 503 && error.body === body);
});

test('network failures surface as a ServiceError naming the dependency, keeping the code for retries', async () => {
  await assert.rejects(jsonExchange({ service: 'orders', url: 'http://127.0.0.1:1/api/refunds', method: 'GET', timeoutMs: 5000 }),
    error => error instanceof ServiceError && error.service === 'orders' && error.status === 0 && error.code === 'ECONNREFUSED');
});
