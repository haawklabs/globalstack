import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { request } from 'node:http';
import { test } from 'node:test';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';

const expectationsPath = new URL('../../../fixtures/local-expectations/azure-derived-local-expectations.json', import.meta.url);
const localAccessToken = process.env.GLOBALSTACK_AZURE_ACCESS_TOKEN ?? 'globalstack-local-token';
const localSubscriptionId = process.env.GLOBALSTACK_AZURE_SUBSCRIPTION_ID ?? process.env.ARM_SUBSCRIPTION_ID ?? '00000000-0000-0000-0000-000000000000';
const localTenantId = process.env.GLOBALSTACK_AZURE_TENANT_ID ?? process.env.ARM_TENANT_ID ?? '00000000-0000-0000-0000-000000000000';

function httpJson(port, method, path, body) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined || body === null ? undefined : JSON.stringify(body);
    const req = request({
      hostname: '127.0.0.1',
      port,
      path,
      method,
      headers: {
        authorization: `Bearer ${localAccessToken}`,
        'content-type': 'application/json',
        ...(payload ? { 'content-length': Buffer.byteLength(payload) } : {}),
      },
    }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', chunk => {
        text += chunk;
      });
      res.on('end', () => {
        let parsed = text;
        try {
          parsed = text ? JSON.parse(text) : null;
        } catch {
          // keep text
        }
        resolve({ status: res.statusCode, body: parsed });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

// Captures record the region they ran in; older ones predate that and ran in eastus.
function interpolate(value, location = 'eastus') {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    return value
      .replaceAll('{location}', location)
      .replaceAll('{tenantId}', '00000000-0000-0000-0000-000000000000')
      .replaceAll('{serverFarmId}', `/subscriptions/${localSubscriptionId}/resourceGroups/rg-local/providers/Microsoft.Web/serverfarms/plan-local`);
  }
  if (Array.isArray(value)) return value.map(item => interpolate(item, location));
  if (typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, nested]) => [key, interpolate(nested, location)]));
  }
  return value;
}

function localPath(path) {
  return path.replaceAll('<subscription-id>', localSubscriptionId).replaceAll('<tenant-id>', localTenantId);
}

function resourceGroupFromPath(path) {
  return /\/resourceGroups\/([^/?]+)/i.exec(path)?.[1] ?? null;
}

function errorCode(body) {
  return body?.error?.code ?? body?.code ?? null;
}

async function withServer(fn) {
  const server = createArmServer({ persist: false });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  try {
    return await fn(port);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

const expectationDoc = JSON.parse(await readFile(expectationsPath, 'utf8'));
const knownMessageMismatches = new Set(JSON.parse(await readFile(new URL('../../../fixtures/local-expectations/message-mismatches.json', import.meta.url), 'utf8')).ids);
const maskIds = text => text == null ? null : String(text).replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|<subscription-id>|<tenant-id>/gi, '<id>').trim();
test('Azure expectation manifest is consistent', () => {
  assert.equal(expectationDoc.expectationCount, expectationDoc.expectations.length);
  assert.ok(expectationDoc.allowedDepths.includes('provider-validation'));
});

const withTestSecrets = value => Array.isArray(value) ? value.map(withTestSecrets) : value && typeof value === 'object'
  ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, /password/i.test(key) && item === '<redacted>' ? 'Synthetic-test-0nly' : withTestSecrets(item)]))
  : value;

for (const expectation of expectationDoc.expectations) {
  test(`Azure replay: ${expectation.id}`, async () => {
    await withServer(async port => {
      const path = localPath(expectation.request.path);
      const rg = resourceGroupFromPath(path);
      if (rg) {
        await httpJson(port, 'PUT', `/subscriptions/${localSubscriptionId}/resourceGroups/${rg}?api-version=2021-04-01`, { location: 'eastus' });
      }
      if (expectation.expected.errorCode === 'StorageAccountIsNotProvisioned') {
        const parent = path.match(/^(.*\/providers\/Microsoft.Storage\/storageAccounts\/[^/]+)/i)?.[1];
        assert.ok(parent, 'provisioning expectation requires a storage account parent');
        const created = await httpJson(port, 'PUT', `${parent}?api-version=2023-01-01`, {
          location: 'eastus', kind: 'StorageV2', sku: { name: 'Standard_LRS' }, properties: {},
        });
        assert.equal(created.status, 202);
      }
      // Rebuild the parents the capture seeded; redacted seed passwords become a synthetic test value.
      for (const step of expectation.setup ?? []) {
        const stepPath = localPath(step.path);
        const created = await httpJson(port, step.method, stepPath, withTestSecrets(interpolate(step.body, expectation.location)));
        for (let attempt = 0; created.status === 202 && attempt < 10; attempt += 1) {
          const read = await httpJson(port, 'GET', stepPath);
          if (read.body?.properties?.provisioningState === 'Succeeded') break;
        }
      }
      const response = await httpJson(port, expectation.request.method, path, interpolate(expectation.request.body, expectation.location));
      assert.equal(response.status, expectation.expected.status, `${expectation.id} status`);
      // An empty captured error body establishes status only, not an error-code contract.
      if (expectation.expected.errorCode !== null) {
        assert.equal(errorCode(response.body), expectation.expected.errorCode, `${expectation.id} error code`);
      }
      // The message text is held to Azure's too, except for the listed expectations that do not match yet.
      if (expectation.expected.message != null) {
        const local = response.body?.error?.message ?? response.body?.message ?? null;
        const matches = maskIds(local) === maskIds(expectation.expected.message);
        if (knownMessageMismatches.has(expectation.id)) assert.equal(matches, false, `${expectation.id} now matches Azure's message; remove it from message-mismatches.json`);
        else assert.equal(maskIds(local), maskIds(expectation.expected.message), `${expectation.id} error message`);
      }
    });
  });
}
