import assert from 'node:assert/strict';
import test from 'node:test';
import { createDeadlineRequest } from './deadline-request.mjs';

test('a refresh exhausting the work window cannot start an HTTP request', async () => {
  let time = 0, sends = 0;
  const request = createDeadlineRequest({ deadline: 10, now: () => time,
    getToken: async () => { time = 11; return 'synthetic'; }, send: async () => { sends++; } });
  await assert.rejects(request('/probe', { method: 'DELETE' }), /refresh reached/);
  assert.equal(sends, 0);
});

test('HTTP timeout uses remaining time after refresh', async () => {
  let time = 0;
  const request = createDeadlineRequest({ deadline: 10, now: () => time,
    getToken: async () => { time = 7; return 'synthetic'; }, send: async (_path, supplied) => {
      assert.equal(supplied.timeoutMs, 3); assert.equal(supplied.headers.authorization, 'Bearer synthetic');
      return { status: 200 };
    } });
  assert.equal((await request('/probe', { timeoutMs: 8 })).status, 200);
});

test('a late successful response cannot satisfy evidence', async () => {
  let time = 0;
  const request = createDeadlineRequest({ deadline: 10, now: () => time,
    getToken: async () => 'synthetic', send: async () => { time = 10; return { status: 200 }; } });
  await assert.rejects(request('/probe'), /response exceeded/);
});
