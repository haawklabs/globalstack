import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

const sha256 = value => createHash('sha256').update(value).digest('hex');
const ROW = /^([A-Z][A-Za-z ]{1,60}) \| (-?(?:0|[1-9]\d{0,23})(?:\.\d{1,6})?)$/;
const METRICS = new Map([['Revenue', 'revenue'], ['Operating expenses', 'expenses'], ['Operating income', 'operatingIncome']]);

// Splits a synthetic filing into one chunk per page. Every chunk carries the source hash,
// revision, page and its own hash so a citation can be checked against the stored file.
// `ocrPages` supplies text for pages that arrived as scanned images (page number -> text).
export function chunkFiling(bytes, { acl, ocrPages = {} } = {}) {
  const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  assert.ok(buffer.length > 0 && buffer.length <= 64 * 1024, 'Filing size is out of bounds');
  assert.ok(Array.isArray(acl) && acl.length > 0 && acl.every(group => /^[a-z0-9-]{1,64}$/.test(group)), 'A filing needs at least one ACL group');
  const text = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  assert.ok(text.startsWith('SYNTHETIC REGULATORY-STYLE FILING.'), 'Not a synthetic seed filing');
  const header = Object.fromEntries([...text.matchAll(/^(Document ID|Issuer|Tenant|Reporting period|Revision): (.+)$/gm)].map(match => [match[1], match[2]]));
  const documentId = header['Document ID'], tenant = header.Tenant, period = header['Reporting period'], revision = Number(header.Revision);
  assert.match(documentId ?? '', /^[a-z0-9-]{1,80}$/); assert.match(tenant ?? '', /^tenant-[a-z0-9]+$/);
  assert.match(period ?? '', /^FY20\d\d H[12]$/); assert.ok(Number.isSafeInteger(revision) && revision > 0);
  const company = documentId.split('-')[0];
  const parts = text.split(/^Page (\d+) of (\d+)$/m);
  const pageCount = Number(parts[2]);
  const pages = [];
  for (let i = 1; i < parts.length; i += 3) pages.push({ page: Number(parts[i]), body: parts[i + 2].trim() });
  assert.equal(pages.length, pageCount, 'Page markers are inconsistent');
  const sourceSha256 = sha256(buffer);
  return pages.map(({ page, body }) => {
    const scanned = Object.hasOwn(ocrPages, page);
    const content = scanned ? String(ocrPages[page]).trim() : body;
    const facts = [];
    if (/^Consolidated operating results \(USD millions\)/.test(content)) {
      for (const line of content.split('\n')) {
        const row = ROW.exec(line.trim());
        if (row && METRICS.has(row[1])) facts.push({ metric: METRICS.get(row[1]), value: row[2], currency: 'USD', unit: 'millions' });
      }
    }
    const context = `${header.Issuer} ${period} filing, revision ${revision}, page ${page}.`;
    const chunk = { id: `${documentId}-p${page}`, tenantId: tenant, company, documentId, revision, period, page,
      kind: facts.length ? 'table' : 'narrative', extraction: scanned ? 'ocr' : 'text', acl: [...acl],
      sourceSha256, content: `${context}\n${content}`, facts: JSON.stringify(facts) };
    chunk.chunkSha256 = sha256(JSON.stringify([chunk.id, chunk.content, chunk.facts, sourceSha256]));
    return chunk;
  });
}

export const embeddingDimensions = 768;

// Shared index contract for Azure AI Search and GlobalStack.
export function indexDefinition(name) {
  const key = (n, extra = {}) => ({ name: n, type: 'Edm.String', filterable: true, retrievable: true, searchable: false, ...extra });
  return { name, fields: [
    key('id', { key: true }), key('tenantId'), key('company'), key('documentId'), key('period'), key('kind'), key('extraction'),
    key('sourceSha256'), key('chunkSha256'), key('facts', { filterable: false }),
    { name: 'revision', type: 'Edm.Int32', filterable: true, retrievable: true },
    { name: 'page', type: 'Edm.Int32', filterable: true, retrievable: true },
    { name: 'acl', type: 'Collection(Edm.String)', filterable: true, retrievable: true, searchable: false },
    { name: 'content', type: 'Edm.String', searchable: true, retrievable: true, analyzer: 'standard.lucene' },
    { name: 'contentVector', type: 'Collection(Edm.Single)', searchable: true, retrievable: false, dimensions: embeddingDimensions, vectorSearchProfile: 'vp' },
  ],
  vectorSearch: { algorithms: [{ name: 'hnsw', kind: 'hnsw', hnswParameters: { metric: 'cosine', m: 4, efConstruction: 400, efSearch: 500 } }],
    profiles: [{ name: 'vp', algorithm: 'hnsw' }] },
  semantic: { defaultConfiguration: 'filings', configurations: [{ name: 'filings', prioritizedFields: { prioritizedContentFields: [{ fieldName: 'content' }] } }] } };
}

// OData filter that confines retrieval to the caller's tenant and ACL groups.
export function accessFilter(tenant, groups) {
  assert.match(tenant, /^tenant-[a-z0-9]+$/);
  assert.ok(groups.length > 0 && groups.every(group => /^[a-z0-9-]{1,64}$/.test(group)));
  return `tenantId eq '${tenant}' and acl/any(g: search.in(g, '${groups.join(',')}', ','))`;
}
