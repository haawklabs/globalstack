import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { createVerifiedSeedFacts } from './verified-seed-facts.mjs';

// Operator configuration selects the endpoint. Callers cannot choose a host or
// turn an arbitrary tenant label into authorization.
export async function loadBlobSeedFacts({ manifest, account, container, origin, credential,
  authorizedTenant, deadline = Date.now() + 30000, observe = () => {} }) {
  assert.match(account, /^[a-z0-9]{3,24}$/);
  assert.match(container, /^[a-z0-9](?:[a-z0-9-]{1,61}[a-z0-9])$/);
  assert.match(authorizedTenant, /^tenant-[a-z0-9]+$/);
  const base = new URL(origin);
  assert.ok(base.href === `https://${account}.blob.core.windows.net/`
    || base.protocol === 'http:' && base.hostname === '127.0.0.1' && base.pathname === '/' && !base.search && !base.hash);
  assert.ok(!base.username && !base.password);
  assert.equal(manifest?.schemaVersion, 1);
  assert.ok(Array.isArray(manifest.documents) && manifest.documents.length <= 100);
  const documents = manifest.documents.filter(entry => entry.tenant === authorizedTenant);
  assert.ok(documents.length > 0, 'No authorized seed documents');
  for (const entry of documents) {
    assert.match(entry.id, /^[a-z0-9-]+$/);
    assert.equal(entry.file, `${entry.id}.txt`);
    assert.match(entry.sha256, /^[a-f0-9]{64}$/);
  }
  assert.ok(Number.isFinite(deadline) && deadline > Date.now(), 'Seed download deadline exceeded');
  const authController = new AbortController();
  let authTimer;
  const token = await Promise.race([
    Promise.resolve().then(() => credential.getToken('https://storage.azure.com/.default', { abortSignal: authController.signal })),
    new Promise((_, reject) => { authTimer = setTimeout(() => {
      authController.abort(); reject(new Error('Seed credential deadline exceeded'));
    }, Math.min(10000, deadline - Date.now())); }),
  ]).finally(() => clearTimeout(authTimer));
  assert.ok(typeof token?.token === 'string' && token.token.length > 0);
  const files = Object.create(null);
  let totalBytes = 0;
  for (const entry of documents) {
    assert.ok(Date.now() < deadline, 'Seed download deadline exceeded');
    const bytes = await new Promise((resolve, reject) => {
      const url = new URL(`/${container}/${authorizedTenant}/${entry.file}`, base);
      const req = (url.protocol === 'https:' ? httpsRequest : httpRequest)(url, {
        method: 'GET', signal: AbortSignal.timeout(Math.min(10000, deadline - Date.now())),
        headers: { host: `${account}.blob.core.windows.net`, authorization: `Bearer ${token.token}`, 'x-ms-version': '2023-11-03' },
      }, res => {
        observe({ method: 'GET', file: entry.file, status: res.statusCode });
        if (res.statusCode !== 200) { res.destroy(); reject(new Error(`Seed Blob read rejected with HTTP ${res.statusCode}`)); return; }
        const chunks = []; let size = 0;
        res.on('data', chunk => {
          size += chunk.length; totalBytes += chunk.length;
          if (size > 65536 || totalBytes > 1048576) res.destroy(new Error('Seed download exceeds byte limit'));
          else chunks.push(chunk);
        });
        res.on('error', reject);
        res.on('end', () => resolve(Buffer.concat(chunks)));
      });
      req.on('error', reject); req.end();
    });
    files[entry.file] = bytes;
  }
  const facts = createVerifiedSeedFacts({ manifest: { ...manifest, documents }, files });
  return { fact: selector => facts.fact({ ...selector, tenant: authorizedTenant }),
    calculate: selection => facts.calculate({ ...selection, tenant: authorizedTenant }),
    sources: documents.map(entry => ({ documentId: entry.id, sha256: entry.sha256 })) };
}
