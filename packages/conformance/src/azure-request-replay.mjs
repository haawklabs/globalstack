import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';

const localAccessToken = process.env.GLOBALSTACK_AZURE_ACCESS_TOKEN ?? 'globalstack-local-token';
const localSubscriptionId = process.env.GLOBALSTACK_AZURE_SUBSCRIPTION_ID ?? process.env.ARM_SUBSCRIPTION_ID ?? '00000000-0000-0000-0000-000000000000';
const localTenantId = process.env.GLOBALSTACK_AZURE_TENANT_ID ?? process.env.ARM_TENANT_ID ?? '00000000-0000-0000-0000-000000000000';

// The historical subscription and parent states are inputs, separate from
// the response assertions. Fresh comparisons can override the context.
const groups = JSON.parse(readFileSync(new URL('../../../fixtures/local-expectations/azure-replay-contexts.json', import.meta.url), 'utf8'));
export const contexts = new Map();
for (const [context, ids] of Object.entries(groups)) {
  for (const id of ids) {
    assert.ok(!contexts.has(id), `duplicate replay context: ${id}`);
    contexts.set(id, context);
  }
}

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
        resolve({ status: res.statusCode, headers: res.headers, body: parsed });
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

async function withServer(options, fn) {
  const server = createArmServer({ persist: false, ...options });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  try {
    return await fn(port);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

export const maskIds = text => text == null ? null : String(text).replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|<subscription-id>|<tenant-id>/gi, '<id>').trim();

const withTestSecrets = value => Array.isArray(value) ? value.map(withTestSecrets) : value && typeof value === 'object'
  ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, /password/i.test(key) && item === '<redacted>' ? 'Synthetic-test-0nly' : withTestSecrets(item)]))
  : value;

export function replayRequest(expectation, context = contexts.get(expectation.id) ?? 'default', providerCatalog = null, postgresRegions = null) {
  return withServer({
    providerCatalog, postgresRegions,
    subscriptionAvailable: context !== 'unavailable-subscription',
    unregisteredProviders: context === 'unregistered-provider' ? [expectation.resourceType.split('/')[0]] : [],
    redisCreationRetired: context === 'redis-retired',
  }, async port => {
    const path = localPath(expectation.request.path);
    const rg = resourceGroupFromPath(path);
    if (rg && context !== 'unavailable-subscription') {
      const created = await httpJson(port, 'PUT', `/subscriptions/${localSubscriptionId}/resourceGroups/${rg}?api-version=2021-04-01`, { location: 'eastus' });
      assert.equal(created.status, 201, 'resource group setup');
    }
    // The storage version checks need an existing parent to reach version validation.
    const storageVersion = context === 'ready-account';
    if (storageVersion || context === 'creating-account') {
      const parent = path.match(/^(.*\/providers\/Microsoft.Storage\/storageAccounts\/[^/]+)/i)?.[1];
      assert.ok(parent, 'provisioning expectation requires a storage account parent');
      const created = await httpJson(port, 'PUT', `${parent}?api-version=2023-01-01`, {
        location: expectation.location ?? 'eastus', kind: 'StorageV2', sku: { name: 'Standard_LRS' }, properties: {},
      });
      assert.equal(created.status, 202);
      if (storageVersion) {
        for (let attempt = 0; attempt < 10; attempt += 1) {
          const account = await httpJson(port, 'GET', `${parent}?api-version=2023-01-01`);
          if (account.body?.properties?.provisioningState === 'Succeeded') break;
          assert.ok(attempt < 9, 'storage account setup did not complete');
        }
      }
    }
    if (context === 'ready-vault' || context === 'creating-namespace') {
      const vault = context === 'ready-vault';
      const parent = path.split('/').slice(0, 9).join('/');
      const api = vault ? '2023-07-01' : '2021-11-01';
      const url = `${parent}?api-version=${api}`;
      const response = await httpJson(port, 'PUT', url, {
        location: expectation.location ?? 'eastus',
        ...(vault ? { properties: { tenantId: localTenantId, sku: { family: 'A', name: 'standard' }, accessPolicies: [] } }
          : { sku: { name: 'Standard', tier: 'Standard' }, properties: {} }),
      });
      assert.ok([200, 201, 202].includes(response.status), `parent setup: ${expectation.id} ${response.status}`);
      if (vault) {
        assert.equal((await httpJson(port, 'GET', response.headers['azure-asyncoperation'] ? new URL(response.headers['azure-asyncoperation']).pathname + new URL(response.headers['azure-asyncoperation']).search : url)).body?.status, 'Succeeded');
        assert.equal((await httpJson(port, 'GET', url)).body.properties.provisioningState, 'Succeeded');
      }
    }
    if (context === 'one-assignment') {
      const id = '11111111-1111-4111-8111-111111111111';
      const created = await httpJson(port, 'PUT', path.replace('?', `/${id}?`), { properties: {
        principalId: '22222222-2222-4222-8222-222222222222', principalType: 'User',
        roleDefinitionId: `/subscriptions/${localSubscriptionId}/providers/Microsoft.Authorization/roleDefinitions/8e3af657-a8ff-443c-a75c-2fe8c4bcb635`,
      } });
      assert.equal(created.status, 201, 'role assignment setup');
    }
    // Rebuild the parents the capture seeded; redacted seed passwords become a synthetic test value.
    for (const step of expectation.setup ?? []) {
      const stepPath = localPath(step.path);
      const created = await httpJson(port, step.method, stepPath, withTestSecrets(interpolate(step.body, expectation.location)));
      assert.ok(created.status >= 200 && created.status < 300, 'parent setup');
      for (let attempt = 0; created.status === 202 && attempt < 10; attempt += 1) {
        const read = await httpJson(port, 'GET', stepPath);
        if (read.body?.properties?.provisioningState === 'Succeeded') break;
        assert.ok(attempt < 9, 'parent setup did not complete');
      }
    }
    const body = expectation.request.body;
    // The original generator used the same suffix for a web site and its plan.
    const site = /\/Microsoft\.Web\/sites\/site-([a-f0-9]+)\?/i.exec(path);
    const raw = JSON.stringify(body ?? null);
    const resolved = site ? raw.replaceAll('{serverFarmId}',
      `/subscriptions/${localSubscriptionId}/resourceGroups/${rg}/providers/Microsoft.Web/serverfarms/plan-${site[1]}`) : raw;
    const payload = body == null ? null : JSON.parse(JSON.stringify(interpolate(JSON.parse(resolved), expectation.location))
      .replaceAll('{subscriptionId}', localSubscriptionId)
      .replaceAll('{resourceGroupName}', rg ?? 'rg-local'));

    // A redacted password otherwise shifts the reported JSON column. The capture
    // generator used a 13-character value for this server.
    if (expectation.resourceType === 'Microsoft.DBforPostgreSQL/flexibleServers'
      && payload?.properties?.administratorLoginPassword === '<redacted>') {
      payload.properties.administratorLoginPassword = 'Test-value-8!';
    }
    const response = await httpJson(port, expectation.request.method, path, payload);
    let operation;
    if (response.status === 202 && response.headers['azure-asyncoperation']) {
      const url = new URL(response.headers['azure-asyncoperation']);
      assert.equal(url.origin, `http://127.0.0.1:${port}`);
      const poll = await httpJson(port, 'GET', url.pathname + url.search);
      assert.equal(poll.status, 200);
      operation = poll.body;
    }
    return {
      ...response, operation,
      errorCode: errorCode(response.body),
      message: response.body?.error?.message ?? response.body?.message ?? null,
    };
  });
}
