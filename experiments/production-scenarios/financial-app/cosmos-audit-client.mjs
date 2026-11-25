import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';

// This transport creates and reads immutable audit items. It never upserts,
// follows redirects, or treats an unverified conflict as a successful retry.
export function createCosmosAuditClient({ account, database, container, origin, authorizedTenant, credential }) {
  assert.match(account, /^[a-z0-9-]{3,44}$/);
  for (const value of [database, container]) assert.match(value, /^[a-zA-Z0-9_-]{1,128}$/);
  assert.match(authorizedTenant, /^tenant-[a-z0-9]+$/);
  const base = new URL(origin);
  // A port is allowed so a local platform can serve the declared Azure host on another port.
  assert.ok(base.protocol === 'https:' && base.hostname === `${account}.documents.azure.com` && base.pathname === '/' && !base.search && !base.hash
    || base.protocol === 'http:' && base.hostname === '127.0.0.1' && base.pathname === '/' && !base.search && !base.hash);
  assert.ok(!base.username && !base.password);
  const collection = `/dbs/${database}/colls/${container}/docs`;
  async function exchange(method, path, record, { deadline, signal, token, session, query, continuation }) {
    const remaining = deadline - Date.now();
    assert.ok(remaining > 0 && !signal?.aborted, 'Audit transport deadline exceeded');
    const payload = record || query ? Buffer.from(JSON.stringify(record ?? query)) : null;
    assert.ok(!payload || payload.length <= 65536, 'Audit item exceeds byte limit');
    return new Promise((resolve, reject) => {
      const url = new URL(path, base);
      const req = (url.protocol === 'https:' ? httpsRequest : httpRequest)(url, {
        method, signal: AbortSignal.any([AbortSignal.timeout(Math.min(10000, remaining)), ...(signal ? [signal] : [])]),
        headers: { host: `${account}.documents.azure.com`,
          authorization: encodeURIComponent(`type=aad&ver=1.0&sig=${token}`),
          'x-ms-date': new Date().toUTCString(), 'x-ms-version': '2018-12-31',
          'x-ms-documentdb-partitionkey': JSON.stringify([authorizedTenant]),
          ...(session ? { 'x-ms-session-token': session } : {}),
          ...(query ? { 'x-ms-documentdb-isquery': 'True', 'x-ms-max-item-count': '100' } : {}),
          ...(continuation ? { 'x-ms-continuation': continuation } : {}),
          ...(payload ? { 'content-type': query ? 'application/query+json' : 'application/json', 'content-length': payload.length } : {}) },
      }, res => {
        const chunks = []; let size = 0;
        res.on('data', chunk => {
          size += chunk.length;
          if (size > 131072) res.destroy(new Error('Audit response exceeds byte limit'));
          else chunks.push(chunk);
        });
        res.on('error', reject);
        res.on('end', () => {
          try {
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            resolve({ status: res.statusCode, body, session: res.headers['x-ms-session-token'], continuation: res.headers['x-ms-continuation'] });
          } catch { reject(new Error('Audit service returned invalid JSON')); }
        });
      });
      req.on('error', reject); req.end(payload);
    });
  }
  const strip = body => Object.fromEntries(Object.entries(body).filter(([key]) => !['_rid', '_self', '_etag', '_attachments', '_ts'].includes(key)));
  async function token(deadline, signal) {
    const value = await credential.getToken('https://cosmos.azure.com/.default', { abortSignal: AbortSignal.any([AbortSignal.timeout(Math.max(1, Math.min(10000, deadline - Date.now()))), ...(signal ? [signal] : [])]) });
    assert.ok(typeof value?.token === 'string' && value.token.length > 0 && value.token.length <= 16384);
    return value.token;
  }
  return {
  // Point read of an existing audit, used to replay an idempotent request. Returns null when absent.
  async read(id, { deadline = Date.now() + 15000, signal } = {}) {
    assert.match(id, /^[a-zA-Z0-9_-]{1,128}$/);
    const found = await exchange('GET', `${collection}/${id}`, null, { deadline, signal, token: await token(deadline, signal) });
    if (found.status === 404) return null;
    assert.equal(found.status, 200, `Audit point read returned HTTP ${found.status}`);
    return strip(found.body);
  },
  // Single-partition SQL query for the dashboard, following continuation tokens up to `maxPages`.
  async query(sql, parameters = [], { deadline = Date.now() + 15000, signal, maxPages = 20 } = {}) {
    const items = []; let continuation;
    for (let page = 0; page < maxPages; page++) {
      const result = await exchange('POST', collection, null, { deadline, signal, token: await token(deadline, signal),
        query: { query: sql, parameters }, continuation });
      assert.equal(result.status, 200, `Audit query returned HTTP ${result.status}`);
      items.push(...result.body.Documents.map(strip));
      continuation = result.continuation;
      if (!continuation) return items;
    }
    throw new Error('Audit query exceeded its page limit');
  },
  async create(record, { deadline = Date.now() + 30000, signal } = {}) {
    assert.equal(record.tenantId, authorizedTenant, 'Audit tenant differs from the authorized partition');
    assert.match(record.id, /^[a-zA-Z0-9_-]{1,128}$/);
    const expected = structuredClone(record);
    assert.ok(!Object.keys(expected).some(key => key.startsWith('_')), 'Audit cannot supply system metadata');
    assert.ok(Number.isFinite(deadline) && deadline > Date.now() && !signal?.aborted, 'Audit credential deadline exceeded');
    const controller = new AbortController(); let timer;
    const token = await Promise.race([
      Promise.resolve().then(() => credential.getToken('https://cosmos.azure.com/.default', {
        abortSignal: AbortSignal.any([controller.signal, ...(signal ? [signal] : [])]),
      })),
      new Promise((_, reject) => { timer = setTimeout(() => {
        controller.abort(); reject(new Error('Audit credential deadline exceeded'));
      }, Math.min(10000, deadline - Date.now())); }),
    ]).finally(() => clearTimeout(timer));
    assert.ok(typeof token?.token === 'string' && token.token.length > 0 && token.token.length <= 16384);
    const options = { deadline, signal, token: token.token };
    const created = await exchange('POST', collection, expected, options);
    assert.ok([201, 409].includes(created.status), `Audit create rejected with HTTP ${created.status}`);
    // Verify persistence through a point read, including the retry/conflict path.
    const read = await exchange('GET', `${collection}/${expected.id}`, null, { ...options, session: created.session });
    assert.equal(read.status, 200, 'Audit point read was not successful');
    const actual = Object.fromEntries(Object.entries(read.body).filter(([key]) => !['_rid', '_self', '_etag', '_attachments', '_ts'].includes(key)));
    assert.deepEqual(actual, expected, 'Committed audit differs from the calculation');
    return { id: expected.id, tenantId: authorizedTenant,
      recordHash: createHash('sha256').update(JSON.stringify(expected)).digest('hex') };
  } };
}
