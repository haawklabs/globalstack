import test from 'node:test';
import assert from 'node:assert/strict';
import { verifyDocumentNetworkDenial } from './document-network-denial.mjs';

function fixture({ neverDenied = false, otherAlsoDenied = false, roleDropped = false, failAfter = false } = {}) {
  let clock = 0, present = true; const calls = [];
  const rule = { properties: { startIpAddress: '203.0.113.7', endIpAddress: '203.0.113.7' } };
  return { calls, state: () => present, options: {
    deadline: 600000, restorationDeadline: 900000, expectedRole: 'gsabc_worker', now: () => clock, sleep: async ms => { clock += ms; },
    readRule: async () => present ? { status: 200, body: rule } : { status: 404 },
    deleteRule: async () => { calls.push('delete'); present = false; return { status: 202 }; },
    restoreRule: async ({ range }) => { calls.push('restore'); assert.equal(range.startIpAddress, '203.0.113.7'); present = true; return { status: 201 }; },
    readWorkerDatabase: async () => present || neverDenied ? { status: 200, body: { database: 'ready', role: 'gsabc_worker' } }
      : { status: 502, body: { database: 'unavailable' } },
    readRoleExists: async () => ({ exists: !roleDropped }),
    readOtherSource: async () => ({ reachable: !otherAlsoDenied }),
    healthyControl: async ({ phase }) => ({ succeeded: !(failAfter && phase === 'after') }),
  } };
}

test('removing the worker rule denies its SQL path and restoring it recovers', async () => {
  const f = fixture(), r = await verifyDocumentNetworkDenial(f.options);
  assert.equal(r.succeeded, true); assert.equal(r.denied.status, 502); assert.equal(r.recovered.role, 'gsabc_worker');
  assert.deepEqual(f.calls, ['delete', 'restore']); assert.equal(f.state(), true);
  assert.match(r.scope, /not private-endpoint/);
});

test('a target that keeps serving the worker after rule removal fails and is restored', async () => {
  const f = fixture({ neverDenied: true });
  await assert.rejects(verifyDocumentNetworkDenial(f.options), /deadline exhausted/);
  assert.equal(f.state(), true); assert.deepEqual(f.calls, ['delete', 'restore']);
});

test('denial must be source-specific and independent of identity', async () => {
  for (const options of [{ otherAlsoDenied: true }, { roleDropped: true }]) {
    const f = fixture(options);
    await assert.rejects(verifyDocumentNetworkDenial(f.options));
    assert.equal(f.state(), true);
  }
});

test('a failed healthy flow after restoration is reported without a second restore', async () => {
  const f = fixture({ failAfter: true });
  await assert.rejects(verifyDocumentNetworkDenial(f.options));
  assert.deepEqual(f.calls, ['delete', 'restore']);
});
