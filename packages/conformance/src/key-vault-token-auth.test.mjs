import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { test } from 'node:test';
import { PassThrough } from 'node:stream';
import { readKeyVaultSecretBody } from '../../azure-data-plane/src/key-vault-router.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { createEmulatorRuntime } from '../../azure-data-plane/src/emulator-runtime.mjs';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { createManagedIdentityService } from '../../azure-data-plane/src/managed-identity-service.mjs';
import { keyVaultCertificateUserRole, keyVaultSecretsUserRole, keyVaultSecretsOfficerRole } from '../../azure-data-plane/src/key-vault-token-auth.mjs';
import { tagNetworkOrigin } from '../../azure-data-plane/src/private-link-access.mjs';

const sub = '00000000-0000-0000-0000-000000000000', group = `/subscriptions/${sub}/resourceGroups/vault-identity`;
const vaultId = `${group}/providers/Microsoft.KeyVault/vaults/tokenvault`;

async function fixture(t) {
  const store = new ResourceStore();
  const identity = await createManagedIdentityService({ store, tenantId: sub, subscriptionIds: [sub],
    audiences: ['https://vault.azure.net', 'https://storage.azure.com'] });
  const runtime = createEmulatorRuntime({ store, keyVaultTokenTrusts: [identity.trust] });
  t.after(() => { identity.dispose(); return runtime.dispose(); });
  async function listen(server) {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
    return `http://127.0.0.1:${server.address().port}`;
  }
  const arm = await listen(createArmServer({ store, onResourcePut: runtime.syncResource, onResourceDelete: runtime.unsyncResource }));
  async function management(method, id, body, version = '2023-07-01') {
    const response = await fetch(`${arm}${id}?api-version=${version}`, { method,
      headers: { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}) });
    const text = await response.text();
    assert.ok([200, 201, 202, 204].includes(response.status), `${method} ${id} ${response.status}`);
    return text ? JSON.parse(text) : null;
  }
  await management('PUT', group, { location: 'westus2' });
  const plan = `${group}/providers/Microsoft.Web/serverfarms/worker`, site = `${group}/providers/Microsoft.Web/sites/worker`;
  await management('PUT', plan, { location: 'westus2', sku: { name: 'Y1', tier: 'Dynamic' }, properties: {} }, '2023-12-01');
  const app = await management('PUT', site, { location: 'westus2', kind: 'functionapp', identity: { type: 'SystemAssigned' }, properties: { serverFarmId: plan } }, '2023-12-01');
  const binding = identity.bind(site), identityEndpoint = await listen(createServer(binding.handler));
  async function token(resource = 'https://vault.azure.net') {
    const response = await fetch(`${identityEndpoint}/MSI/token?api-version=2019-08-01&resource=${encodeURIComponent(resource)}`, {
      headers: { 'x-identity-header': binding.identityHeader } });
    assert.equal(response.status, 200);
    return (await response.json()).access_token;
  }
  for (const id of [vaultId, vaultId + 'other']) {
    await management('PUT', id, { location: 'westus2', properties: { tenantId: sub, sku: { name: 'standard', family: 'A' }, enableRbacAuthorization: true } });
    for (const name of ['database-password', 'unrelated']) await management('PUT', `${id}/secrets/${name}`, { properties: { value: 'synthetic-test-value' } });
  }
  const endpoint = await listen(createServer(runtime.keyVaultRouter.handler()));
  // The worker's own platform listener: requests carry the worker as their network origin.
  const workerEndpoint = await listen(createServer((req, res) => runtime.keyVaultRouter.handler()(tagNetworkOrigin(req, site), res)));
  async function send(path, signed, { method = 'GET', host = 'tokenvault.vault.azure.net', body, fromWorker = false } = {}) {
    return new Promise((resolve, reject) => {
      const payload = body === undefined ? undefined : JSON.stringify(body);
      const req = request(`${fromWorker ? workerEndpoint : endpoint}${path}`, { method, headers: { host, authorization: `Bearer ${signed}`, 'content-type': 'application/json', ...(payload === undefined ? {} : { 'content-length': Buffer.byteLength(payload) }) } }, res => {
        const chunks = []; res.on('data', chunk => chunks.push(chunk)); res.on('error', reject);
        res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString()), headers: res.headers }));
      });
      req.on('error', reject); req.end(payload);
    });
  }
  let roleCounter = 0;
  async function role(scope = `${vaultId}/secrets/database-password`, extra = {}) {
    const id = `${scope}/providers/Microsoft.Authorization/roleAssignments/11111111-1111-4111-8111-${String(++roleCounter).padStart(12, '0')}`;
    await management('PUT', id, { properties: { principalId: app.identity.principalId,
      roleDefinitionId: `/subscriptions/${sub}/providers/Microsoft.Authorization/roleDefinitions/${keyVaultSecretsUserRole}`, ...extra } }, '2022-04-01');
    return id;
  }
  function stalledWrite(signed, version = null) {
    const method = version ? 'PATCH' : 'PUT';
    let signalAuthorized;
    const authorized = new Promise(resolve => { signalAuthorized = resolve; });
    const original = runtime.keyVaultRouter.workloadAuthorization;
    runtime.keyVaultRouter.workloadAuthorization = async input => {
      const result = await original(input);
      if (input.req.method === method) signalAuthorized(result);
      return result;
    };
    let pending;
    const response = new Promise((resolve, reject) => {
      pending = request(`${endpoint}/secrets/database-password${version ? '/' + version : ''}?api-version=7.4`, { method, headers: {
        host: 'tokenvault.vault.azure.net', authorization: `Bearer ${signed}`, 'content-type': 'application/json',
      } }, res => {
        const chunks = []; res.on('data', chunk => chunks.push(chunk)); res.on('error', reject);
        res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString()) }));
      });
      pending.on('error', reject); pending.write(version ? '{"attributes":' : '{"value":');
    });
    t.after(() => pending.destroy());
    return { authorized, response, finish: () => pending.end(version ? '{"enabled":false}}' : '"synthetic-slow-upload"}') };
  }
  return { store, runtime, token, role, send, management, stalledWrite, site };
}

test('signed Key Vault secret reads follow deployed scopes and role removal', async t => {
  const f = await fixture(t), token = await f.token(), path = '/secrets/database-password?api-version=7.4';
  assert.equal((await f.send(path, token)).status, 403);
  const role = await f.role();
  const response = await f.send(path, token);
  assert.equal(response.status, 200); assert.equal(response.body.value, 'synthetic-test-value');
  const versionPath = new URL(response.body.id).pathname + '?api-version=7.4';
  assert.equal((await f.send(versionPath, token)).status, 200);
  assert.equal((await f.send('///secrets/database-password/?api-version=7.4', token)).status, 200);
  assert.equal((await f.send('//secrets/unrelated/?api-version=7.4', token)).status, 403);
  assert.equal((await f.send('/secrets/unrelated?api-version=7.4', token)).status, 403);
  assert.equal((await f.send(path, token, { host: 'tokenvaultother.vault.azure.net' })).status, 403);
  await f.management('DELETE', role, undefined, '2022-04-01');
  assert.equal((await f.send(path, token)).status, 403);
  await f.role(vaultId);
  assert.equal((await f.send('/secrets/unrelated?api-version=7.4', token)).status, 200);
  assert.equal((await f.send(path, token, { host: 'tokenvaultother.vault.azure.net' })).status, 403);
});

test('wrong credentials, conditions and unsupported operations cannot return secrets', async t => {
  const f = await fixture(t), token = await f.token(), path = '/secrets/database-password?api-version=7.4';
  await f.role(undefined, { condition: 'unsupported', conditionVersion: '2.0' });
  assert.equal((await f.send(path, token)).status, 403);
  await f.role();
  for (const credential of ['globalstack-local-token', 'invalid', await f.token('https://storage.azure.com')]) {
    const response = await f.send(path, credential);
    assert.equal(response.status, 401); assert.equal(response.body.value, undefined);
    assert.equal(response.headers['www-authenticate'].split(', ')[1], 'resource="https://vault.azure.net"');
  }
  for (const [url, method] of [['/keys/key?api-version=7.4', 'GET'],
    ['/secrets/database-password/versions?api-version=7.4', 'PUT']]) {
    assert.equal((await f.send(url, token, { method })).status, 501);
  }
  assert.equal((await f.send('/_globalstack/key-vault/vaults/tokenvault/secrets', token)).status, 403);
  assert.equal((await f.send('/secrets/database-password?api-version=7.4', token)).status, 200);
});

test('a private vault serves only workloads that reach it over Private Link', async t => {
  const f = await fixture(t), token = await f.token(), path = '/secrets/database-password?api-version=7.4';
  await f.role();
  const vault = f.store.resources.get(vaultId.toLowerCase());
  vault.properties.publicNetworkAccess = 'Disabled';
  const publicCall = await f.send(path, token);
  assert.equal(publicCall.status, 403);
  assert.equal(publicCall.body.error.innererror.code, 'ForbiddenByConnection');
  assert.equal((await f.send(path, token, { fromWorker: true })).status, 403, 'the worker is not integrated with a network yet');
  const put = (id, type, properties = {}) => f.store.resources.set(id.toLowerCase(), { id, name: id.split('/').at(-1), type, properties });
  const vnet = `${group}/providers/Microsoft.Network/virtualNetworks/net`, endpoint = `${group}/providers/Microsoft.Network/privateEndpoints/pe-vault`;
  const zone = `${group}/providers/Microsoft.Network/privateDnsZones/privatelink.vaultcore.azure.net`;
  put(vnet, 'Microsoft.Network/virtualNetworks', { addressSpace: { addressPrefixes: ['10.40.0.0/16'] } });
  f.store.resources.get(f.site.toLowerCase()).properties.virtualNetworkSubnetId = `${vnet}/subnets/functions`;
  put(endpoint, 'Microsoft.Network/privateEndpoints', { subnet: { id: `${vnet}/subnets/endpoints` },
    privateLinkServiceConnections: [{ name: 'vault', properties: { privateLinkServiceId: vaultId, groupIds: ['vault'] } }] });
  put(zone, 'Microsoft.Network/privateDnsZones');
  put(`${zone}/virtualNetworkLinks/link`, 'Microsoft.Network/privateDnsZones/virtualNetworkLinks', { virtualNetwork: { id: vnet } });
  put(`${endpoint}/privateDnsZoneGroups/default`, 'Microsoft.Network/privateEndpoints/privateDnsZoneGroups', { privateDnsZoneConfigs: [{ name: 'vault', properties: { privateDnsZoneId: zone } }] });
  assert.equal((await f.send(path, token, { fromWorker: true })).status, 200);
  assert.equal((await f.send(path, token)).status, 403, 'a public caller stays denied');
});

test('IP-rule and legacy-policy vaults stay unsupported and tenant mismatch is denied', async t => {
  const f = await fixture(t), token = await f.token(), path = '/secrets/database-password?api-version=7.4';
  await f.role();
  const vault = f.store.resources.get(vaultId.toLowerCase());
  vault.properties.networkAcls = { defaultAction: 'Deny' };
  assert.equal((await f.send(path, token)).status, 501);
  delete vault.properties.networkAcls;
  vault.properties.enableRbacAuthorization = false;
  assert.equal((await f.send(path, token)).status, 501);
  vault.properties.enableRbacAuthorization = true;
  vault.properties.tenantId = '11111111-1111-4111-8111-111111111111';
  assert.equal((await f.send(path, token)).status, 401);
});


test('signed secret permissions distinguish metadata reads from mutations and preserve scope', async t => {
  const f = await fixture(t), token = await f.token(), path = '/secrets/database-password?api-version=7.4';
  await f.role();
  assert.equal((await f.send('/secrets?api-version=7.4', token)).status, 403);
  const versions = await f.send('/secrets/database-password/versions?api-version=7.4', token);
  assert.equal(versions.status, 200);
  assert.ok(versions.body.value.length > 0);
  assert.ok(versions.body.value.every(item => !Object.hasOwn(item, 'value')));
  for (const method of ['PUT', 'DELETE']) {
    assert.equal((await f.send(path, token, { method, body: { value: 'synthetic-updated-value' } })).status, 403);
  }
  const id = vaultId + '/secrets/database-password';
  await f.management('PUT', id, { properties: { value: 'current', attributes: { exp: 1, nbf: 0 } } });
  assert.equal((await f.send(path, token)).body.attributes.exp, 1);
  const metadataPath = new URL((await f.send(path, token)).body.id).pathname + '?api-version=7.4';
  const patch = { method: 'PATCH', body: { tags: { stage: 'updated' } } };
  assert.equal((await f.send(metadataPath, token, patch)).status, 403);
  assert.equal((await f.send(path, token, patch)).status, 403);
  const officer = await f.role(undefined, {
    roleDefinitionId: `/subscriptions/${sub}/providers/Microsoft.Authorization/roleDefinitions/${keyVaultSecretsOfficerRole}`,
  });
  assert.equal((await f.send(path, token, { method: 'PATCH', body: { attributes: { exp: 2 } } })).status, 200);
  assert.deepEqual((await f.management('GET', id)).properties.attributes, { enabled: true, exp: 2, nbf: 0 });
  const updated = await f.send(metadataPath, token, patch);
  assert.equal(updated.status, 200);
  assert.equal(Object.hasOwn(updated.body, 'value'), false);
  assert.equal((await f.send(path, token)).body.tags.stage, 'updated');
  assert.equal((await f.send(path, token, { method: 'PUT', body: { value: 'synthetic-updated-value' } })).status, 200);
  assert.equal((await f.send(path, token)).body.value, 'synthetic-updated-value');
  assert.equal((await f.send('/secrets/unrelated?api-version=7.4', token, { method: 'DELETE' })).status, 403);
  assert.equal((await f.send('/secrets?api-version=7.4', token)).status, 403);
  const version = new URL((await f.send(path, token)).body.id).pathname;
  assert.equal((await f.send(`${version}?api-version=7.4`, token, { method: 'PUT', body: { value: 'must-not-write' } })).status, 501);
  await f.management('DELETE', officer, undefined, '2022-04-01');
  assert.equal((await f.send(path, token, { method: 'PUT', body: { value: 'must-not-write' } })).status, 403);
  await f.role(vaultId, { roleDefinitionId: `/subscriptions/${sub}/providers/Microsoft.Authorization/roleDefinitions/${keyVaultSecretsOfficerRole}` });
  assert.equal((await f.send(path, token, { method: 'DELETE' })).status, 200);
  assert.equal((await f.send(path, token)).status, 404);
  const listing = await f.send('/secrets?api-version=7.4', token);
  assert.equal(listing.status, 200);
  assert.ok(listing.body.value.every(item => !Object.hasOwn(item, 'value')));
  assert.equal((await f.send('/secrets?api-version=7.4', token, { host: 'tokenvaultother.vault.azure.net' })).status, 403);
});


test('a slow secret PUT cannot outlive role revocation', async t => {
  const f = await fixture(t), token = await f.token();
  const role = await f.role(vaultId, {
    roleDefinitionId: `/subscriptions/${sub}/providers/Microsoft.Authorization/roleDefinitions/${keyVaultSecretsOfficerRole}`,
  });
  const pending = f.stalledWrite(token);
  assert.equal(await pending.authorized, null);
  await f.management('DELETE', role, undefined, '2022-04-01');
  pending.finish();
  assert.equal((await pending.response).status, 403);
  assert.equal(f.runtime.keyVaultRouter.vaults.get('tokenvault').secrets.get('database-password').value, 'synthetic-test-value');
});

test('a vault that API version 2026-02-01 creates without a permission model checks roles', async t => {
  const f = await fixture(t), token = await f.token();
  for (const [name, version, status] of [['modelnew', '2026-02-01', 200], ['modelold', '2023-07-01', 501]]) {
    const id = vaultId.replace(/[^/]+$/, name);
    await f.management('PUT', id, { location: 'westus2', properties: { tenantId: sub, sku: { name: 'standard', family: 'A' }, accessPolicies: [] } }, version);
    await f.management('PUT', `${id}/secrets/database-password`, { properties: { value: 'synthetic-test-value' } });
    await f.role(id);
    assert.equal((await f.send('/secrets/database-password?api-version=7.4', token, { host: `${name}.vault.azure.net` })).status, status, name);
  }
});

test('a slow secret PUT cannot cross a deleted and recreated vault lifetime', async t => {
  const f = await fixture(t), token = await f.token();
  const grant = { roleDefinitionId: `/subscriptions/${sub}/providers/Microsoft.Authorization/roleDefinitions/${keyVaultSecretsOfficerRole}` };
  await f.role(vaultId, grant);
  const originalVault = f.runtime.keyVaultRouter.vaults.get('tokenvault');
  const pending = f.stalledWrite(token);
  assert.equal(await pending.authorized, null);
  await f.management('DELETE', vaultId);
  // The name is free again only after the soft-deleted vault is purged.
  await f.management('POST', `/subscriptions/${sub}/providers/Microsoft.KeyVault/locations/westus2/deletedVaults/tokenvault/purge`);
  await f.management('PUT', vaultId, { location: 'westus2', properties: { tenantId: sub,
    sku: { name: 'standard', family: 'A' }, enableRbacAuthorization: true } });
  await f.role(vaultId, grant);
  assert.notEqual(f.runtime.keyVaultRouter.vaults.get('tokenvault'), originalVault);
  pending.finish();
  assert.equal((await pending.response).status, 409);
  assert.equal(f.runtime.keyVaultRouter.vaults.get('tokenvault').secrets.size, 0);
});

test('workload secret bodies have byte limits and an absolute deadline', async () => {
  const oversized = new PassThrough();
  const body = readKeyVaultSecretBody(oversized, { maxBytes: 8, timeoutMs: 1000 });
  oversized.write(Buffer.alloc(9, 65));
  assert.equal((await body).error.status, 413);
  assert.equal(oversized.listenerCount('data'), 0);
  const stalled = new PassThrough();
  const started = Date.now();
  const result = await readKeyVaultSecretBody(stalled, { timeoutMs: 30 });
  assert.equal(result.error.status, 408);
  assert.ok(Date.now() - started < 1000);
  assert.equal(stalled.listenerCount('data'), 0);
  oversized.destroy(); stalled.destroy();
});

test('oversized authenticated secret writes make no changes', async t => {
  const f = await fixture(t), token = await f.token();
  await f.role(vaultId, { roleDefinitionId: `/subscriptions/${sub}/providers/Microsoft.Authorization/roleDefinitions/${keyVaultSecretsOfficerRole}` });
  const result = await f.send('/secrets/database-password?api-version=7.4', token,
    { method: 'PUT', body: { value: 'x'.repeat(65536) } });
  assert.equal(result.status, 413);
  assert.equal(f.runtime.keyVaultRouter.vaults.get('tokenvault').secrets.get('database-password').value, 'synthetic-test-value');
});


test('body rejection tolerates terminal errors until the request closes', async () => {
  for (const outcome of ['abort', 'timeout', 'already-aborted']) {
    const req = new PassThrough();
    if (outcome === 'already-aborted') req.aborted = true;
    const body = readKeyVaultSecretBody(req, { timeoutMs: 20 });
    if (outcome === 'abort') req.emit('aborted');
    assert.equal((await body).error.status, outcome === 'timeout' ? 408 : 400);
    assert.doesNotThrow(() => req.emit('error', new Error('synthetic reset')));
    req.emit('close');
    assert.equal(req.listenerCount('error'), 0);
    req.destroy();
  }
});

test('Key Vault Certificate User reads secrets and cannot write them, and Certificates Officer reads none', async t => {
  const f = await fixture(t), token = await f.token(), path = '/secrets/database-password?api-version=7.4';
  const definition = id => ({ roleDefinitionId: `/subscriptions/${sub}/providers/Microsoft.Authorization/roleDefinitions/${id}` });
  await f.role(vaultId, definition('a4417e6f-fecd-4de8-b567-7b0420556985'));
  assert.equal((await f.send(path, token)).status, 403);
  await f.role(vaultId, definition(keyVaultCertificateUserRole));
  assert.equal((await f.send(path, token)).status, 200);
  assert.equal((await f.send(path, token, { method: 'PUT', body: { value: 'must-not-write' } })).status, 403);
});

test('a slow secret PATCH rechecks authorization after role revocation', async t => {
  const f = await fixture(t), token = await f.token();
  const role = await f.role(vaultId, {
    roleDefinitionId: `/subscriptions/${sub}/providers/Microsoft.Authorization/roleDefinitions/${keyVaultSecretsOfficerRole}`,
  });
  const secret = f.runtime.keyVaultRouter.vaults.get('tokenvault').secrets.get('database-password');
  const pending = f.stalledWrite(token, secret.version);
  assert.equal(await pending.authorized, null);
  await f.management('DELETE', role, undefined, '2022-04-01');
  pending.finish();
  assert.equal((await pending.response).status, 403);
  assert.equal(secret.attributes.enabled, true);
  assert.equal(secret.versions.get(secret.version).attributes.enabled, true);
});

test('a custom group reader cannot read secrets', async t => {
  const { management, role, send, token } = await fixture(t);
  const guid = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const definition = `/providers/Microsoft.Authorization/roleDefinitions/${guid}`;
  const action = 'Microsoft.Resources/subscriptions/resourceGroups/read';
  await management('PUT', group + definition, { properties: { roleName: 'Group reader',
    permissions: [{ actions: [action] }], assignableScopes: [group] } }, '2022-04-01');
  await role(group, { roleDefinitionId: `/subscriptions/${sub}${definition}` });
  await role(vaultId, { roleDefinitionId: `/subscriptions/${sub}${definition}` });
  assert.equal((await send('/secrets/database-password?api-version=7.4', await token())).status, 403);
});
