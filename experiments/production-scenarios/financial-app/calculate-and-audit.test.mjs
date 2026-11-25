import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createVerifiedSeedFacts } from './verified-seed-facts.mjs';
import { calculateAndAudit } from './calculate-and-audit.mjs';

const manifest = JSON.parse(await readFile(new URL('./corpus/manifest.json', import.meta.url)));
const files = Object.fromEntries(await Promise.all(manifest.documents.map(async entry => [entry.file,
  await readFile(new URL(`./corpus/${entry.file}`, import.meta.url))])));
const verified = createVerifiedSeedFacts({ manifest, files });
const selection = { operation: 'subtract', selectors: [
  { company: 'alpha', period: 'FY2025 H2', metric: 'revenue' },
  { company: 'alpha', period: 'FY2025 H2', metric: 'expenses' },
] };
const options = { authorizedTenant: 'tenant-alpha', requestId: 'request-1', selection,
  facts: { calculate: input => verified.calculate({ ...input, tenant: 'tenant-alpha' }) } };
const acknowledge = record => ({ id: record.id, tenantId: record.tenantId,
  recordHash: createHash('sha256').update(JSON.stringify(record)).digest('hex') });
test('verified calculation waits for a matching audit acknowledgement', async () => {
  let release, observed;
  const gate = new Promise(resolve => { release = resolve; });
  let settled = false;
  const pending = calculateAndAudit({ ...options, audit: { async create(record) { observed = record; await gate; return acknowledge(record); } } })
    .then(result => { settled = true; return result; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(settled, false);
  assert.equal(observed.tenantId, 'tenant-alpha');
  assert.equal(observed.result.sourceSha256.length, 2);
  release();
  assert.equal((await pending).audit.requestId, 'request-1');
});
test('audit outage and mismatched acknowledgement cannot return success', async () => {
  for (const create of [async () => { throw Error('database unavailable'); },
    async record => ({ ...acknowledge(record), tenantId: 'tenant-beta' }),
    async record => ({ ...acknowledge(record), recordHash: 'a'.repeat(64) })]) {
    await assert.rejects(calculateAndAudit({ ...options, audit: { create } }));
  }
});
test('tenant and source overrides fail before audit', async () => {
  for (const changed of [{ ...selection, tenant: 'tenant-beta' },
    { ...selection, selectors: selection.selectors.map(value => ({ ...value, tenant: 'tenant-beta' })) }]) {
    await assert.rejects(calculateAndAudit({ ...options, selection: changed,
      audit: { create() { assert.fail('Audit reached for an invalid selector'); } } }), /override/);
  }
});
test('stalled audit is aborted at the shared deadline', async () => {
  let signal;
  await assert.rejects(calculateAndAudit({ ...options, deadline: Date.now() + 50,
    audit: { create(_record, options) { signal = options.signal; return new Promise(() => {}); } } }), /deadline/);
  assert.equal(signal.aborted, true);
});
test('audit transport mutation cannot change the returned calculation', async () => {
  await assert.rejects(calculateAndAudit({ ...options, audit: { async create(record) {
    record.result.value = 'corrupted'; return acknowledge(record);
  } } }), /does not match/);
});

test('stalled fact calculation cannot bypass the shared deadline', async () => {
  await assert.rejects(calculateAndAudit({ ...options, deadline: Date.now() + 50,
    facts: { calculate() { return new Promise(() => {}); } },
    audit: { create() { assert.fail('Audit reached after a stalled calculation'); } } }), /Calculation deadline/);
});
