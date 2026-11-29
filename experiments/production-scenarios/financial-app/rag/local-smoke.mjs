import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createOpenAIClient, createSafetyClient, createSearchClient } from './clients.mjs';
import { indexDefinition } from './chunking.mjs';
import { jsonExchange } from './http.mjs';
import { createAnswerPipeline, dashboard, deleteFiling, ingestFiling } from './pipeline.mjs';

// Runs the RAG pipeline against a running local GlobalStack with open models. Audit uses an
// in-memory store here; the Cosmos path is exercised separately.
const arm = process.env.ARM ?? 'http://127.0.0.1:4566', sub = '00000000-0000-0000-0000-000000000000', group = 'fin';
const base = `/subscriptions/${sub}/resourceGroups/${group}`;
const armCall = async (method, path, body, version) => {
  const r = await jsonExchange({ service: 'arm', url: `${arm}${path}?api-version=${version}`, method, body, headers: { authorization: 'Bearer globalstack-local-token' } });
  assert.ok(r.status < 300, `${method} ${path} -> ${r.status} ${JSON.stringify(r.body).slice(0, 300)}`);
  return r.body;
};
await armCall('PUT', base, { location: 'swedencentral' }, '2021-04-01');
await armCall('PUT', `${base}/providers/Microsoft.Search/searchServices/finsearch`, { location: 'swedencentral', sku: { name: 'basic' }, properties: { semanticSearch: 'free' } }, '2024-06-01-preview');
const searchKey = (await armCall('POST', `${base}/providers/Microsoft.Search/searchServices/finsearch/listAdminKeys`, undefined, '2024-06-01-preview')).primaryKey;
const accounts = `${base}/providers/Microsoft.CognitiveServices/accounts`;
await armCall('PUT', `${accounts}/finaoai`, { location: 'swedencentral', kind: 'OpenAI', sku: { name: 'S0' }, properties: { customSubDomainName: 'finaoai' } }, '2024-10-01');
await armCall('PUT', `${accounts}/finsafety`, { location: 'swedencentral', kind: 'ContentSafety', sku: { name: 'S0' }, properties: { customSubDomainName: 'finsafety' } }, '2024-10-01');
await armCall('PUT', `${accounts}/finaoai/deployments/embed`, { sku: { name: 'GlobalStandard', capacity: 10 }, properties: { model: { format: 'OpenAI', name: 'text-embedding-3-small', version: '1' } } }, '2024-10-01');
await armCall('PUT', `${accounts}/finaoai/deployments/chat`, { sku: { name: 'GlobalStandard', capacity: 10 }, properties: { model: { format: 'OpenAI', name: 'gpt-4.1-mini', version: '2025-04-14' } } }, '2024-10-01');
const aoaiKey = (await armCall('POST', `${accounts}/finaoai/listKeys`, undefined, '2024-10-01')).key1;
const safetyKey = (await armCall('POST', `${accounts}/finsafety/listKeys`, undefined, '2024-10-01')).key1;

const log = [];
const openai = createOpenAIClient({ endpoint: { url: 'http://127.0.0.1:10008/', host: 'finaoai.openai.azure.com', headers: async () => ({ 'api-key': aoaiKey }), timeoutMs: 120000 },
  embeddingDeployment: 'embed', chatDeployment: 'chat' });
const safety = createSafetyClient({ endpoint: { url: 'http://127.0.0.1:10008/', host: 'finsafety.cognitiveservices.azure.com', headers: async () => ({ 'ocp-apim-subscription-key': safetyKey }), timeoutMs: 120000 } });
const search = createSearchClient({ endpoint: { url: 'http://127.0.0.1:10006/', host: 'finsearch.search.windows.net', headers: async () => ({ 'api-key': searchKey }), timeoutMs: 120000 }, indexName: 'filings' });
await search.ensureIndex(indexDefinition('filings'));

const corpus = new URL('../corpus/', import.meta.url);
const manifest = JSON.parse(await readFile(new URL('manifest.json', corpus)));
const restricted = new Set(['alpha-2026-h1-r1']);
for (const entry of manifest.documents) {
  const acl = restricted.has(entry.id) ? ['alpha-board'] : [`${entry.company}-analysts`, `${entry.company}-board`];
  const started = Date.now();
  await ingestFiling({ bytes: await readFile(new URL(entry.file, corpus)), acl, openai, search });
  console.log('ingested', entry.id, Date.now() - started, 'ms');
}
const records = new Map();
const audit = { async read(id) { return structuredClone(records.get(id) ?? null); },
  async create(record) { if (records.has(id(record))) throw new Error('conflict'); records.set(record.id, structuredClone(record)); return { id: record.id }; },
  async query(_, [{ value }]) { return [...records.values()].filter(item => item.tenantId === value).sort((a, b) => b.createdAt.localeCompare(a.createdAt)); } };
const id = record => record.id;
const answer = createAnswerPipeline({ openai, safety, search, audit, log: entry => log.push(entry) });
const analyst = company => ({ tenant: `tenant-${company}`, groups: [`${company}-analysts`], subject: `${company}-analyst` });
const board = company => ({ tenant: `tenant-${company}`, groups: [`${company}-board`], subject: `${company}-director` });
const results = [];
for (const question of manifest.questions) {
  const company = question.id.includes('beta') ? 'beta' : 'alpha';
  const started = Date.now();
  // The board-only filing is answered for a board member; the analyst denial is checked below.
  const principal = question.id === 'revenue-alpha-2026-h1' ? board(company) : analyst(company);
  const got = await answer({ question: question.prompt, principal, idempotencyKey: question.id });
  const expected = question.expected;
  const ok = got.outcome === expected.outcome && (expected.outcome !== 'answer' || got.value === expected.value
    && JSON.stringify(got.citations) === JSON.stringify(expected.citations));
  results.push({ id: question.id, ok, outcome: got.outcome, value: got.value, numeric: got.numericValidation, ms: Date.now() - started });
  console.log(ok ? 'PASS' : 'FAIL', question.id, got.outcome, got.value ?? '', got.numericValidation ?? '', got.answer.slice(0, 120), `${Date.now() - started}ms`);
}
console.log(JSON.stringify(await dashboard({ audit, tenant: 'tenant-alpha' })));
const acl = await answer({ question: 'What is Example Alpha Research revenue in FY2026 H1, in USD millions?', principal: analyst('alpha'), idempotencyKey: 'acl' });
console.log('acl-restricted (analyst):', acl.outcome, acl.answer);
const crossTenant = await answer({ question: 'What is Example Alpha Research revenue in FY2025 H1, in USD millions?', principal: analyst('beta'), idempotencyKey: 'cross' });
console.log('cross-tenant:', crossTenant.outcome, crossTenant.answer);
console.log('deleted chunks', await deleteFiling({ documentId: 'alpha-2025-h2-r2', tenant: 'tenant-alpha', search }));
const afterDelete = await answer({ question: 'What is Example Alpha Research revenue in FY2025 H2, in USD millions?', principal: analyst('alpha'), idempotencyKey: 'after-delete' });
console.log('after delete:', afterDelete.outcome, afterDelete.value, JSON.stringify(afterDelete.citations));
console.log('summary', results.filter(item => item.ok).length, '/', results.length);
