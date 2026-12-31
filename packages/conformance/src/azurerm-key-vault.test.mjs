import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';
import { updatedAccessPolicies } from '../../azure-control-plane/src/key-vault-management.mjs';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { createKeyVaultRouter } from '../../azure-data-plane/src/key-vault-router.mjs';
import { isLoopbackVaultHost, keyVaultEndpointSuffixFor, localVaultUri, vaultFromHost } from '../../core/src/key-vault-endpoints.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';

// The 2026-12-09 captures exclude the repeated slash test.
const subscriptionId = '00000000-0000-0000-0000-000000000000';
const tenantId = '00000000-0000-0000-0000-000000000000';
const objectId = '22222222-2222-2222-2222-222222222222';
const groupName = 'vault-check';
const vaultName = 'kv-azurerm-check01';
const groupPath = `/subscriptions/${subscriptionId}/resourceGroups/${groupName}`;
const vaultPath = `${groupPath}/providers/Microsoft.KeyVault/vaults/${vaultName}`;
const deletedPath = `/subscriptions/${subscriptionId}/providers/Microsoft.KeyVault/locations/eastus/deletedVaults/${vaultName}`;
const api = 'api-version=2023-07-01';
const azurerm = { 'x-forwarded-proto': 'https', 'user-agent': 'HashiCorp Terraform/1.17.1 terraform-provider-azurerm/4.81.0' };
const vaultBody = { location: 'eastus', properties: { tenantId, sku: { family: 'A', name: 'standard' }, accessPolicies: [], softDeleteRetentionInDays: 7 } };
const policy = permissions => ({ tenantId, objectId, permissions });

async function fixture(t) {
  const store = new ResourceStore();
  store.putResourceGroup(subscriptionId, groupName, { location: 'eastus' });
  const router = createKeyVaultRouter();
  router.registerVault({ vaultName });
  const server = createArmServer({ store, keyVaultHostHandler: req => router.loopbackHostHandler(req) });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const port = server.address().port;
  // node:http keeps the Host header as given, which fetch does not allow.
  const call = (method, path, { body, headers = {}, host = `127.0.0.1:${port}` } = {}) => new Promise((resolve, reject) => {
    const request = http.request({ host: '127.0.0.1', port, path, method,
      headers: { host, authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json', ...headers } }, response => {
      let text = '';
      response.on('data', chunk => { text += chunk; });
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body: text ? JSON.parse(text) : null }));
    });
    request.on('error', reject);
    request.end(body === undefined ? undefined : JSON.stringify(body));
  });
  const created = await call('PUT', `${vaultPath}?${api}`, { body: vaultBody });
  assert.ok([200, 201].includes(created.status), `vault PUT answered ${created.status}`);
  return { call, port };
}

test('vault hostnames resolve under vault.azure.net and vault.localhost only', () => {
  assert.equal(vaultFromHost('kv-one.vault.azure.net'), 'kv-one');
  assert.equal(vaultFromHost('KV-One.vault.localhost:4770'), 'kv-one');
  assert.equal(vaultFromHost('kv-one.blob.localhost'), null);
  assert.equal(vaultFromHost('a.kv-one.vault.localhost'), null);
  assert.equal(vaultFromHost('vault.localhost'), null);
  assert.equal(isLoopbackVaultHost('kv-one.vault.localhost:4770'), true);
  assert.equal(isLoopbackVaultHost('kv-one.vault.azure.net'), false);
  assert.equal(isLoopbackVaultHost('kv-one.vault.localhost:1"},"x'), false);
  assert.equal(isLoopbackVaultHost('kv-one.vault.localhost.example.test'), false);
  assert.equal(keyVaultEndpointSuffixFor('terraform-provider-azurerm/4.81.0'), 'vault.localhost');
  assert.equal(keyVaultEndpointSuffixFor('azsdk-js-keyvault-secrets/4.9.0'), null);
  assert.equal(keyVaultEndpointSuffixFor('terraform-provider-azurerm/4.81.0', 'localhost:4771'), 'vault.localhost');
  assert.equal(keyVaultEndpointSuffixFor('terraform-provider-azurerm/4.81.0', 'management.azure.com'), null);
  assert.equal(localVaultUri('https://kv-one.vault.azure.net/', 'https://localhost:4443', 'vault.localhost'), 'https://kv-one.vault.localhost:4443/');
  assert.equal(localVaultUri('https://kv-one.example.test/', 'https://localhost:4443', 'vault.localhost'), 'https://kv-one.example.test/');
});

test('azurerm gets a vaultUri that leads back to the emulator and other clients keep the Azure one', async t => {
  const { call, port } = await fixture(t);
  const plain = await call('GET', `${vaultPath}?${api}`);
  assert.equal(plain.body.properties.vaultUri, `https://${vaultName}.vault.azure.net/`);
  const local = await call('GET', `${vaultPath}?${api}`, { headers: azurerm });
  assert.equal(local.body.properties.vaultUri, `https://${vaultName}.vault.localhost:${port}/`);
  const listed = await call('GET', `/subscriptions/${subscriptionId}/providers/Microsoft.KeyVault/vaults?${api}`, { headers: azurerm });
  assert.deepEqual(listed.body.value.map(item => item.properties.vaultUri), [`https://${vaultName}.vault.localhost:${port}/`]);
});

test('a vault host on the management port serves secrets with identifiers on the host the caller used', async t => {
  const { call, port } = await fixture(t);
  const host = `${vaultName}.vault.localhost:${port}`;
  const local = `https://${host}`;
  const set = await call('PUT', '/secrets/db-password?api-version=7.4', { host, headers: { 'x-forwarded-proto': 'https' }, body: { value: 'first' } });
  assert.equal(set.status, 200);
  assert.ok(set.body.id.startsWith(`${local}/secrets/db-password/`), set.body.id);
  const read = await call('GET', '/secrets/db-password?api-version=7.4', { host, headers: { 'x-forwarded-proto': 'https' } });
  assert.equal(read.body.id, set.body.id);
  assert.equal(read.body.value, 'first');
  const proxied = await call('GET', '/secrets/db-password?api-version=7.4', { host, headers: { 'x-forwarded-proto': 'https, http' } });
  assert.equal(proxied.body.id, set.body.id);
  const overHttp = await call('GET', '/secrets/db-password?api-version=7.4', { host });
  assert.ok(overHttp.body.id.startsWith(`http://${host}/secrets/db-password/`), overHttp.body.id);
  const removed = await call('DELETE', '/secrets/db-password?api-version=7.4', { host, headers: { 'x-forwarded-proto': 'https' } });
  assert.equal(removed.body.recoveryId, `${local}/deletedsecrets/db-password`);
  const unknownVault = await call('GET', '/secrets/db-password?api-version=7.4', { host: `kv-missing.vault.localhost:${port}` });
  assert.equal(unknownVault.status, 404);
  assert.equal(unknownVault.body.error.code, 'VaultNotFound');
  const arm = await call('GET', `${groupPath}?api-version=2022-09-01`);
  assert.equal(arm.body.name, groupName);
});

test('a deleted vault stays recoverable, keeps its name taken and can be purged', async t => {
  const { call } = await fixture(t);
  const missing = await call('GET', `${deletedPath}?${api}`);
  assert.equal(missing.status, 404);
  assert.equal(missing.body.error.code, 'DeletedVaultNotFound');
  assert.match(missing.body.error.message, new RegExp(`^The specified deleted vault '${vaultName}' does not exist\\. `));

  const removed = await call('DELETE', `${vaultPath}?${api}`);
  assert.equal(removed.status, 200);
  assert.equal(removed.body, null);
  assert.equal((await call('GET', `${vaultPath}?${api}`)).status, 404);

  const deleted = await call('GET', `${deletedPath}?${api}`);
  assert.equal(deleted.status, 200);
  assert.deepEqual(Object.keys(deleted.body).sort(), ['id', 'name', 'properties', 'type']);
  assert.equal(deleted.body.id, deletedPath);
  assert.equal(deleted.body.type, 'Microsoft.KeyVault/deletedVaults');
  assert.deepEqual(Object.keys(deleted.body.properties).sort(), ['deletionDate', 'location', 'scheduledPurgeDate', 'tags', 'vaultId']);
  assert.equal(deleted.body.properties.vaultId, vaultPath);
  assert.match(deleted.body.properties.deletionDate, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
  assert.equal(Date.parse(deleted.body.properties.scheduledPurgeDate) - Date.parse(deleted.body.properties.deletionDate), 7 * 86_400_000);
  const list = await call('GET', `/subscriptions/${subscriptionId}/providers/Microsoft.KeyVault/deletedVaults?${api}`);
  assert.deepEqual(list.body.value.map(item => item.id), [deletedPath]);
  assert.equal((await call('GET', deletedPath.replace('/eastus/', '/westus2/') + `?${api}`)).status, 404);

  const conflict = await call('PUT', `${vaultPath}?${api}`, { body: vaultBody });
  assert.equal(conflict.status, 409);
  assert.deepEqual(conflict.body, { error: { code: 'ConflictError', message: 'A vault with the same name already exists in deleted state. You need to either recover or purge existing key vault. Follow this link https://go.microsoft.com/fwlink/?linkid=2149745 for more information on soft delete.' } });

  const purge = await call('POST', `${deletedPath}/purge?${api}`);
  assert.equal(purge.status, 202);
  assert.equal(purge.body, null);
  const poll = new URL(purge.headers.location);
  assert.match(poll.pathname, new RegExp(`^/subscriptions/${subscriptionId}/providers/Microsoft\\.KeyVault/locations/eastus/operationResults/[^/]+$`));
  const result = await call('GET', `${poll.pathname}${poll.search}`);
  assert.equal(result.status, 200);
  assert.equal(result.body.status, 'Succeeded');
  assert.match(result.body.createdDateTime, /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\dZ$/);
  assert.equal((await call('GET', `${deletedPath}?${api}`)).status, 404);
  assert.equal((await call('POST', `${deletedPath}/purge?${api}`)).body.error.code, 'DeletedVaultNotFound');
  assert.ok([200, 201].includes((await call('PUT', `${vaultPath}?${api}`, { body: vaultBody })).status));
});

test('createMode recover releases a deleted vault name and deleting a resource group soft-deletes its vaults', async t => {
  const { call } = await fixture(t);
  await call('DELETE', `${vaultPath}?${api}`);
  const recovered = await call('PUT', `${vaultPath}?${api}`, { body: { ...vaultBody, properties: { ...vaultBody.properties, createMode: 'recover' } } });
  assert.ok([200, 201].includes(recovered.status), `recover answered ${recovered.status}`);
  assert.equal((await call('GET', `${deletedPath}?${api}`)).status, 404);
  await call('DELETE', `${groupPath}?api-version=2022-09-01`);
  assert.equal((await call('GET', `${deletedPath}?${api}`)).status, 200);
});

test('access policy operations merge into the vault and answer with the resulting policies', async t => {
  const { call } = await fixture(t);
  const put = (operation, permissions) => call('PUT', `${vaultPath}/accessPolicies/${operation}?${api}`,
    { body: { properties: { accessPolicies: [policy(permissions)] } } });
  const added = await put('add', { secrets: ['Get', 'List'] });
  assert.equal(added.status, 200);
  assert.deepEqual(added.body, { id: `${vaultPath}/accessPolicies/`, type: 'Microsoft.KeyVault/vaults/accessPolicies',
    properties: { accessPolicies: [policy({ secrets: ['Get', 'List'] })] } });
  const merged = await put('add', { secrets: ['Set'], keys: ['Get'] });
  assert.deepEqual(merged.body.properties.accessPolicies, [policy({ keys: ['Get'], secrets: ['Get', 'List', 'Set'] })]);
  assert.deepEqual((await call('GET', `${vaultPath}?${api}`)).body.properties.accessPolicies, merged.body.properties.accessPolicies);
  const replaced = await put('replace', { secrets: ['Delete'] });
  assert.deepEqual(replaced.body.properties.accessPolicies, [policy({ secrets: ['Delete'] })]);
  const removed = await put('remove', { secrets: ['Delete'] });
  assert.deepEqual(removed.body.properties.accessPolicies, []);
  assert.deepEqual((await call('GET', `${vaultPath}?${api}`)).body.properties.accessPolicies, []);

  const bogus = await put('bogus', { secrets: ['Get'] });
  assert.equal(bogus.status, 400);
  assert.deepEqual(bogus.body, { error: { code: 'BadRequest', message: 'Access policies operation not permitted. Allowed operations are "add", "replace", and "remove".' } });
  const read = await call('GET', `${vaultPath}/accessPolicies/add?${api}`);
  assert.equal(read.status, 404);
  assert.equal(read.body.error.code, 'ResourceNotFound');
  const noVault = await call('PUT', `${groupPath}/providers/Microsoft.KeyVault/vaults/kv-missing/accessPolicies/add?${api}`,
    { body: { properties: { accessPolicies: [policy({ secrets: ['Get'] })] } } });
  assert.equal(noVault.status, 404);
});

test('access policy updates keep other identities and drop only what remove lists', () => {
  const other = { tenantId, objectId: '33333333-3333-3333-3333-333333333333', permissions: { keys: ['Get'] } };
  const start = [policy({ secrets: ['Get', 'List', 'Set'], keys: ['Get'] }), other];
  assert.deepEqual(updatedAccessPolicies(start, 'remove', [policy({ secrets: ['set'] })]), [policy({ keys: ['Get'], secrets: ['Get', 'List'] }), other]);
  assert.deepEqual(updatedAccessPolicies(start, 'remove', [{ tenantId, objectId }]), [other]);
  assert.deepEqual(updatedAccessPolicies(start, 'Add', [policy({ secrets: ['get'] })]), start.map(item => (item === other ? other : policy({ keys: ['Get'], secrets: ['Get', 'List', 'Set'] }))));
  assert.deepEqual(updatedAccessPolicies([], 'remove', [policy({ secrets: ['Get'] })]), []);
  assert.equal(updatedAccessPolicies(start, 'merge', []), null);
});

test('built-in role definitions are listed by name at any scope and read by ID', async t => {
  const { call } = await fixture(t);
  const query = encodeURIComponent("roleName eq 'Key Vault Secrets Officer'");
  const byName = await call('GET', `${vaultPath}/providers/Microsoft.Authorization/roleDefinitions?$filter=${query}&api-version=2022-05-01-preview`);
  assert.equal(byName.status, 200);
  assert.deepEqual(Object.keys(byName.body), ['value']);
  assert.equal(byName.body.value.length, 1);
  const role = byName.body.value[0];
  assert.equal(role.name, 'b86a8fe4-44ce-4948-aee5-eccb2c155cd7');
  assert.equal(role.id, `/subscriptions/${subscriptionId}/providers/Microsoft.Authorization/roleDefinitions/${role.name}`);
  assert.equal(role.type, 'Microsoft.Authorization/roleDefinitions');
  assert.deepEqual(Object.keys(role.properties).sort(), ['assignableScopes', 'createdBy', 'createdOn', 'description', 'permissions', 'roleName', 'type', 'updatedBy', 'updatedOn']);
  assert.equal(role.properties.type, 'BuiltInRole');
  assert.deepEqual(role.properties.assignableScopes, ['/']);
  assert.deepEqual(role.properties.permissions[0].dataActions, ['Microsoft.KeyVault/vaults/secrets/*']);

  const byId = await call('GET', `/subscriptions/${subscriptionId}/providers/Microsoft.Authorization/roleDefinitions/${role.name}?api-version=2022-05-01-preview`);
  assert.deepEqual(byId.body, role);
  const all = await call('GET', `/subscriptions/${subscriptionId}/providers/Microsoft.Authorization/roleDefinitions?api-version=2022-05-01-preview`);
  assert.ok(all.body.value.length > 500);
  assert.ok(['Owner', 'Contributor', 'Reader'].every(name => all.body.value.some(item => item.properties.roleName === name)));
  const none = await call('GET', `${groupPath}/providers/Microsoft.Authorization/roleDefinitions?$filter=${encodeURIComponent("roleName eq 'No Such Role'")}&api-version=2022-05-01-preview`);
  assert.deepEqual(none.body, { value: [] });
  const unsupported = await call('GET', `/subscriptions/${subscriptionId}/providers/Microsoft.Authorization/roleDefinitions?$filter=${encodeURIComponent("assignableScopes eq '/'")}&api-version=2022-05-01-preview`);
  assert.equal(unsupported.status, 501);
});

test('a subscription lists its top-level resources without properties and filters them by type', async t => {
  const { call } = await fixture(t);
  const path = `/subscriptions/${subscriptionId}/resources`;
  const vaults = await call('GET', `${path}?$filter=${encodeURIComponent("resourceType eq 'Microsoft.KeyVault/vaults'")}&api-version=2015-11-01`);
  assert.equal(vaults.status, 200);
  assert.deepEqual(vaults.body, { value: [{ id: vaultPath, name: vaultName, type: 'Microsoft.KeyVault/vaults', location: 'eastus', tags: {} }] });
  const other = await call('GET', `${path}?$filter=${encodeURIComponent("resourceType eq 'Microsoft.Storage/storageAccounts'")}&api-version=2015-11-01`);
  assert.deepEqual(other.body, { value: [] });
  assert.equal((await call('GET', `${path}?api-version=2015-11-01`)).body.value.length, 1);
  assert.equal((await call('GET', `${path}?$filter=${encodeURIComponent("tagName eq 'a'")}&api-version=2015-11-01`)).status, 501);
  assert.equal((await call('GET', `${path}?$top=1&api-version=2015-11-01`)).status, 501);
  assert.equal((await call('GET', path)).status, 400);
});

test('Key Vault and Managed HSM check distinct namespaces and parameter rules', async t => {
  const { call } = await fixture(t);
  const base = `/subscriptions/${subscriptionId}/providers/Microsoft.KeyVault`;
  const check = (body, action = 'checkNameAvailability') => call('POST', `${base}/${action}?${api}`, { body });
  const type = 'Microsoft.KeyVault/vaults';
  for (const action of ['checkNameAvailability', 'checkMhsmNameAvailability']) {
    for (const name of ['x', 'xy', '1abc', '-abc', 'abc-', 'ab--c', 'ab_c', 'a'.repeat(25), '']) {
      const { status, body } = await check({ name, type }, action);
      assert.equal(status, 200);
      assert.equal(body.nameAvailable, false);
      assert.equal(body.reason, 'Invalid');
    }
    for (const name of ['abc', 'A-1', 'a'.repeat(24)]) {
      assert.equal((await check({ name, type: type.toLowerCase() }, action)).body.nameAvailable, true);
    }
    assert.equal((await check({ type }, action)).body.error.code, 'ParameterNotSpecified');
  }
  assert.equal((await check({ name: 'abc' })).body.error.code, 'ParameterNotSpecified');
  assert.equal((await check({ name: 'abc', type: 'Microsoft.Storage/storageAccounts' })).body.error.code, 'InvalidParameter');
  assert.equal((await check({ name: vaultName }, 'checkMhsmNameAvailability')).body.nameAvailable, true);
  const existing = { name: vaultName.toUpperCase(), type };
  assert.equal((await check(existing)).body.reason, 'AlreadyExists');
  assert.equal((await call('DELETE', `${vaultPath}?${api}`)).status, 200);
  assert.equal((await check(existing)).body.reason, 'AlreadyExists');
  assert.equal((await call('POST', `${deletedPath}/purge?${api}`)).status, 202);
  assert.equal((await check(existing)).body.nameAvailable, true);
});

test('subscription role lookups distinguish invalid IDs from missing definitions', async t => {
  const { call } = await fixture(t);
  const path = `/subscriptions/${subscriptionId}/providers/Microsoft.Authorization/roleDefinitions`;
  for (const [id, status, code] of [
    ['bad-id', 400, 'InvalidRoleDefinitionId'],
    ['aaaa1111-1111-4111-8111-111111111111', 404, 'RoleDefinitionDoesNotExist'],
  ]) {
    const result = await call('GET', `${path}/${id}?api-version=2022-04-01`);
    assert.equal(result.status, status);
    assert.equal(result.body.error.code, code);
  }
});

test('stable role reads omit preview conditions without mutating the catalog', async t => {
  const { call } = await fixture(t);
  const path = `/subscriptions/${subscriptionId}/providers/Microsoft.Authorization/roleDefinitions`;
  const id = '3b03c2da-16b3-4a49-8834-0f8130efdd3b';
  const filter = encodeURIComponent("roleName eq 'Log Analytics Data Reader'");
  const stable = await call('GET', `${path}/${id}?api-version=2022-04-01`);
  const list = await call('GET', `${path}?api-version=2022-04-01&$filter=${filter}`);
  assert.equal(stable.status, 200);
  assert.deepEqual(list.body.value, [stable.body]);
  for (const permission of stable.body.properties.permissions) {
    assert.ok(!('condition' in permission) && !('conditionVersion' in permission));
  }
  const preview = await call('GET', `${path}/${id}?api-version=2022-05-01-preview`);
  assert.ok(preview.body.properties.permissions.some(p => p.condition && p.conditionVersion));
});

test('a vault URL ending in a slash supports secret writes and latest reads', async t => {
  const { call, port } = await fixture(t);
  const host = `${vaultName}.vault.localhost:${port}`;
  const set = await call('PUT', '//secrets/name?api-version=7.4', { host, body: { value: 'first' } });
  assert.equal(set.status, 200);
  const read = await call('GET', '//secrets/name/?api-version=7.4', { host });
  assert.equal(read.status, 200);
  assert.equal(read.body.id, set.body.id);
  assert.equal(read.body.value, 'first');
});
