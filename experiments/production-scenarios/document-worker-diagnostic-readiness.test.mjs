import test from 'node:test';
import assert from 'node:assert/strict';
import { readBoundedWorkerDiagnostic } from './document-worker-diagnostic-readiness.mjs';

test('worker observation retries a reset and returns the actual HTTP response unchanged', async () => {
  let calls = 0, clock = 0; const events = [], actual = { status: 502, body: { database: 'unavailable' } };
  const result = await readBoundedWorkerDiagnostic({ deadline: 2000, now: () => clock,
    sleep: async ms => { clock += ms; }, observe: event => events.push(event),
    read: async () => { if (++calls === 1) throw Object.assign(Error('Synthetic reset'), { code: 'ECONNRESET' }); return actual; } });
  assert.equal(result, actual); assert.equal(calls, 2); assert.equal(events.length, 1);
});
test('authentication and certificate errors are not transport-readiness retries', async () => {
  for (const code of ['UnauthorizedAccess', 'CERT_HAS_EXPIRED']) {
    let calls = 0;
    await assert.rejects(readBoundedWorkerDiagnostic({ deadline: 1000, now: () => 0,
      read: async () => { calls++; throw Object.assign(Error('Synthetic denial'), { code }); } }), { code });
    assert.equal(calls, 1);
  }
});
test('persistent transport failure is bounded and a late HTTP success cannot pass', async () => {
  let clock = 0, calls = 0;
  await assert.rejects(readBoundedWorkerDiagnostic({ deadline: 1000, now: () => clock,
    sleep: async ms => { clock += ms; }, read: async () => { calls++; throw Object.assign(Error('Reset'), { code: 'ECONNRESET' }); } }), /deadline/);
  assert.equal(calls, 2); clock = 0;
  await assert.rejects(readBoundedWorkerDiagnostic({ deadline: 1000, now: () => clock,
    read: async () => { clock = 1100; return { status: 200 }; } }), /deadline/);
});
