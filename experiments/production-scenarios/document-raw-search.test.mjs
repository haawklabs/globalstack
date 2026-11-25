import assert from 'node:assert/strict';
import test from 'node:test';
import { verifyDocumentRawSearch } from './document-raw-search.mjs';

const row = { document_id: 'doc', tenant_id: 'tenant', revision_id: 'current', scan_status: 'CLEAN', extracted_text: 'replacement content' };
const options = { documentId: 'doc', tenantId: 'tenant', revisionId: 'current', expectedText: 'replacement' };
function fixture(responses) {
  let time = 0;
  return { now: () => time, sleep: async ms => { time += ms; }, deadline: 10,
    request: async () => ({ status: 200, body: responses.shift() ?? { '@odata.count': 1, value: [row] } }) };
}

test('raw lifecycle evidence checks current revision and old-marker absence', async () => {
  const calls = [];
  const f = fixture([]);
  const result = await verifyDocumentRawSearch({ ...options, ...f, obsoleteText: 'originalmarker',
    request: async (path, supplied) => {
      calls.push({ path, ...supplied });
      return { status: 200, body: supplied.body.search === '*' ? { '@odata.count': 1, value: [row] } : { '@odata.count': 0, value: [] } };
    } });
  assert.equal(result.directlyObserved, true);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].body.filter, "document_id eq 'doc'");
  assert.equal(calls[1].body.searchFields, 'extracted_text');
});

for (const [label, stored] of [['stale revision', { ...row, revision_id: 'old' }], ['stale content', { ...row, extracted_text: 'originalmarker' }]]) {
  test(`public success cannot compensate for raw ${label}`, async () => {
    const f = fixture([]);
    await assert.rejects(verifyDocumentRawSearch({ ...options, ...f,
      request: async () => ({ status: 200, body: { '@odata.count': 1, value: [stored] } }) }), /deadline/);
  });
}

test('public deletion cannot compensate for a retained indexed document', async () => {
  await assert.rejects(verifyDocumentRawSearch({ ...options, ...fixture([]), absent: true }), /deadline/);
});

test('raw deletion requires an empty index response', async () => {
  const result = await verifyDocumentRawSearch({ ...options, ...fixture([{ '@odata.count': 0, value: [] }]), absent: true });
  assert.equal(result.absent, true);
});

for (const [label, response] of [['authorization failure', { status: 403 }], ['malformed count', { status: 200, body: { value: [] } }],
  ['wrong tenant', { status: 200, body: { '@odata.count': 1, value: [{ ...row, tenant_id: 'other' }] } }]]) {
  test(`raw evidence rejects ${label}`, async () => {
    await assert.rejects(verifyDocumentRawSearch({ ...options, ...fixture([]), request: async () => response }));
  });
}

test('raw query escapes OData identifiers without adding tenant filtering', async () => {
  let body;
  await verifyDocumentRawSearch({ ...options, documentId: "doc'quote", ...fixture([]), absent: true,
    request: async (_path, supplied) => { body = supplied.body; return { status: 200, body: { '@odata.count': 0, value: [] } }; } });
  assert.equal(body.filter, "document_id eq 'doc''quote'");
});

for (const continuation of ['@odata.nextLink', '@search.nextPageParameters']) {
  test(`raw evidence rejects ${continuation}`, async () => {
    await assert.rejects(verifyDocumentRawSearch({ ...options, ...fixture([]), absent: true,
      request: async () => ({ status: 200, body: { '@odata.count': 0, value: [], [continuation]: {} } }) }), /Malformed/);
  });
}

test('raw evidence rejects a count smaller than its returned rows', async () => {
  await assert.rejects(verifyDocumentRawSearch({ ...options, ...fixture([]),
    request: async () => ({ status: 200, body: { '@odata.count': 0, value: [row] } }) }), /Malformed/);
});

test('raw evidence rejects a successful response arriving after its deadline', async () => {
  let time = 0;
  await assert.rejects(verifyDocumentRawSearch({ ...options, deadline: 10, now: () => time,
    request: async () => { time = 11; return { status: 200, body: { '@odata.count': 1, value: [row] } }; } }), /exceeded evidence deadline/);
});
