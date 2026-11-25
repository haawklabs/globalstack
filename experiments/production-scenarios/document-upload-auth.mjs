import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

// Platform authentication may reject before the application executes. These
// A complete landing inventory can also establish current-blob absence. Neither
// observation establishes parity of the layer that rejected the request.
export async function verifyDocumentUploadAuthentication({ request, uploadKey = randomUUID(), readLandingInventory }) {
  const outcomes = [];
  const inventories = [];
  const requireEmpty = async () => {
    const inventory = await readLandingInventory();
    assert.equal(inventory.complete, true, 'Landing inventory must be complete');
    assert.equal(inventory.blobCount, 0, 'Denied uploads require an empty landing container');
    inventories.push(inventory);
  };
  if (readLandingInventory) await requireEmpty();
  for (const [name, extraHeaders] of [
    ['missing-identity', {}],
    ['forged-identity', { authorization: 'Bearer a.b.c', 'x-ms-client-principal': 'forged' }],
  ]) {
    const result = await request('/documents', { method: 'POST', body: Buffer.from('Unauthorized document probe'),
      headers: { 'content-type': 'text/plain', 'x-document-name': 'auth-probe.txt',
        'idempotency-key': uploadKey, ...extraHeaders } });
    assert.equal(result.status, 401, `${name} upload must be denied`);
    if (readLandingInventory) await requireEmpty();
    outcomes.push({ name, status: result.status,
      applicationInvalidTokenObserved: result.body?.error === 'invalid_token' });
  }
  return { rejectionVerified: true, backendAbsenceVerified: Boolean(readLandingInventory),
    ...(readLandingInventory ? { backendAbsenceScope: 'Current landing blobs, before and after each denied request', inventories } : {}),
    rejectionLayerParityVerified: false, outcomes };
}
