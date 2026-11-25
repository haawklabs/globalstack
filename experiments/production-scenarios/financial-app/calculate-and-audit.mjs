import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
async function bounded(operation, deadline, label) {
  const remaining = deadline - Date.now();
  assert.ok(remaining > 0, `${label} deadline exceeded`);
  const controller = new AbortController();
  let timer;
  return Promise.race([
    Promise.resolve().then(() => operation(controller.signal)),
    new Promise((_, reject) => { timer = setTimeout(() => {
      controller.abort(); reject(new Error(`${label} deadline exceeded`));
    }, remaining); }),
  ]).finally(() => clearTimeout(timer));
}

// The caller supplies a verified, tenant-bound fact source. An answer is not
// returned until the audit transport acknowledges the same immutable record.
export async function calculateAndAudit({ facts, selection, requestId, authorizedTenant, audit,
  deadline = Date.now() + 30000 }) {
  assert.match(authorizedTenant, /^tenant-[a-z0-9]+$/);
  assert.match(requestId, /^[a-zA-Z0-9_-]{1,128}$/);
  assert.ok(Number.isFinite(deadline) && deadline > Date.now(), 'Calculation deadline exceeded');
  assert.ok(selection && Object.keys(selection).every(key => ['operation', 'selectors'].includes(key)),
    'The calculation cannot override its authorized tenant');
  assert.ok(Array.isArray(selection.selectors) && selection.selectors.length === 2);
  const input = {
    operation: selection.operation,
    selectors: selection.selectors.map(selector => {
      assert.ok(selector && Object.keys(selector).every(key => ['company', 'period', 'metric'].includes(key)),
        'A source selector cannot override its tenant or source');
      return { company: selector.company, period: selector.period, metric: selector.metric };
    }),
  };
  const result = structuredClone(await bounded(() => facts.calculate(input), deadline, 'Calculation'));
  assert.ok(Array.isArray(result.sourceSha256) && result.sourceSha256.length === 2
    && result.sourceSha256.every(value => /^[a-f0-9]{64}$/.test(value)), 'Verified source hashes are required');
  const record = { id: requestId, tenantId: authorizedTenant, schemaVersion: 1,
    inputHash: hash(input), resultHash: hash(result), input, result };
  const recordHash = hash(record);
  const acknowledged = await bounded(signal => audit.create(structuredClone(record), { deadline, signal }),
    deadline, 'Audit acknowledgement');
  assert.ok(Date.now() < deadline, 'Calculation deadline exceeded after audit');
  assert.equal(acknowledged?.id, requestId, 'Audit acknowledgement has the wrong request identity');
  assert.equal(acknowledged?.tenantId, authorizedTenant, 'Audit acknowledgement has the wrong tenant');
  assert.equal(acknowledged?.recordHash, recordHash, 'Audit acknowledgement does not match the calculation');
  return { ...result, audit: { requestId, recordHash } };
}
