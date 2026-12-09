import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';

const subscriptionId = '00000000-0000-0000-0000-000000000000';
const tenantId = '00000000-0000-0000-0000-000000000000';
const groupName = 'bootstrap-check';
const group = `/subscriptions/${subscriptionId}/resourceGroups/${groupName}`;

async function fixture(t) {
  const store = new ResourceStore();
  store.putResourceGroup(subscriptionId, groupName, { location: 'eastus' });
  const server = createArmServer({ store });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const origin = `http://127.0.0.1:${server.address().port}`;
  async function request(method, pathOrUrl, { body, token = 'globalstack-local-token', headers = {} } = {}) {
    const response = await fetch(pathOrUrl.startsWith('http') ? pathOrUrl : `${origin}${pathOrUrl}`, {
      method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
      ...(body === undefined ? {} : { body }),
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  }
  return { request, origin };
}

test('the cloud metadata document carries every field of the 2022-09-01 shape', async t => {
  const { request, origin } = await fixture(t);
  const response = await request('GET', '/metadata/endpoints?api-version=2022-09-01', { token: null });
  assert.equal(response.status, 200);
  const document = response.body;
  for (const key of ['portal', 'media', 'graphAudience', 'graph', 'name', 'batch', 'resourceManager', 'vmImageAliasDoc',
    'activeDirectoryDataLake', 'sqlManagement', 'microsoftGraphResourceId', 'appInsightsResourceId', 'appServiceResourceId',
    'appInsightsTelemetryChannelResourceId', 'attestationResourceId', 'synapseAnalyticsResourceId', 'logAnalyticsResourceId',
    'ossrDbmsResourceId']) {
    assert.equal(typeof document[key], 'string', key);
  }
  assert.equal(document.resourceManager, `${origin}/`);
  assert.equal(document.microsoftGraphResourceId, `${origin}/`);
  assert.equal(document.authentication.loginEndpoint, `${origin}/`);
  assert.equal(document.authentication.tenant, 'common');
  assert.equal(document.authentication.identityProvider, 'AAD');
  assert.ok(document.authentication.audiences.length > 0);
  for (const key of ['azureDataLakeStoreFileSystem', 'acrLoginServer', 'sqlServerHostname', 'azureDataLakeAnalyticsCatalogAndJob',
    'keyVaultDns', 'storage', 'azureFrontDoorEndpointSuffix', 'storageSyncEndpointSuffix', 'mhsmDns', 'mysqlServerEndpoint',
    'postgresqlServerEndpoint', 'mariadbServerEndpoint', 'synapseAnalytics', 'attestationEndpoint']) {
    assert.equal(typeof document.suffixes[key], 'string', key);
  }
});

test('the metadata document uses the forwarded HTTPS origin behind a TLS proxy', async t => {
  const { request, origin } = await fixture(t);
  const response = await request('GET', '/metadata/endpoints?api-version=2022-09-01', {
    token: null, headers: { 'x-forwarded-proto': 'https' },
  });
  const forwarded = origin.replace('http://', 'https://');
  assert.equal(response.body.resourceManager, `${forwarded}/`);
  assert.equal(response.body.authentication.loginEndpoint, `${forwarded}/`);
});

test('a client-credentials request returns a token for the management audience that the management API accepts', async t => {
  const { request } = await fixture(t);
  const form = scopeOrSecret => new URLSearchParams({
    grant_type: 'client_credentials',
    client_id: '11111111-1111-1111-1111-111111111111',
    client_secret: 'globalstack',
    scope: 'https://management.azure.com/.default',
    ...scopeOrSecret,
  }).toString();
  const headers = { 'content-type': 'application/x-www-form-urlencoded' };
  // azurerm joins the login endpoint and the tenant with a second slash.
  const issued = await request('POST', `//${tenantId}/oauth2/v2.0/token`, { token: null, headers, body: form({}) });
  assert.equal(issued.status, 200, JSON.stringify(issued.body));
  assert.equal(issued.body.token_type, 'Bearer');
  assert.equal(issued.body.expires_in, 3600);
  const claims = JSON.parse(Buffer.from(issued.body.access_token.split('.')[1], 'base64url').toString());
  assert.equal(claims.aud, 'https://management.azure.com/');
  assert.equal(claims.tid, tenantId);
  assert.equal(claims.appid, '11111111-1111-1111-1111-111111111111');

  const read = await request('GET', `${group}?api-version=2023-07-01`, { token: issued.body.access_token });
  assert.equal(read.status, 200);
  assert.equal(read.body.name, groupName);

  const rejected = await request('POST', `/${tenantId}/oauth2/v2.0/token`, { token: null, headers, body: form({ client_secret: 'wrong' }) });
  assert.equal(rejected.status, 401);
  assert.equal(rejected.body.error, 'invalid_client');
});

test('provider list, get and register return the provider with its subscription-scoped id', async t => {
  const { request } = await fixture(t);
  const list = await request('GET', `/subscriptions/${subscriptionId}/providers?api-version=2022-09-01`);
  assert.equal(list.status, 200);
  assert.ok(list.body.value.length > 1);
  for (const provider of list.body.value) {
    assert.equal(provider.id, `/subscriptions/${subscriptionId}/providers/${provider.namespace}`);
    assert.equal(provider.registrationState, 'Registered');
    assert.ok(Array.isArray(provider.resourceTypes));
  }
  const resources = list.body.value.find(provider => provider.namespace === 'Microsoft.Resources');
  assert.ok(resources.resourceTypes.some(type => type.resourceType === 'resourceGroups'));

  const read = await request('GET', `/subscriptions/${subscriptionId}/providers/Microsoft.Storage?api-version=2022-09-01`);
  assert.equal(read.status, 200);
  assert.equal(read.body.id, `/subscriptions/${subscriptionId}/providers/Microsoft.Storage`);
  assert.equal(read.body.namespace, 'Microsoft.Storage');

  const unknown = await request('GET', `/subscriptions/${subscriptionId}/providers/Microsoft.DoesNotExist?api-version=2022-09-01`);
  assert.equal(unknown.status, 404);
  assert.deepEqual(unknown.body, { error: { code: 'InvalidResourceNamespace', message: "The resource namespace 'Microsoft.DoesNotExist' is invalid." } });
  const registered = await request('POST', `/subscriptions/${subscriptionId}/providers/Microsoft.Storage/register?api-version=2022-09-01`);
  assert.equal(registered.status, 200);
  assert.deepEqual(registered.body, read.body);
});

test('the resource group inventory supports the provisioningState expansion and paging by $top', async t => {
  const { request } = await fixture(t);
  const inventory = `${group}/resources?api-version=2023-07-01`;
  const empty = await request('GET', `${inventory}&$expand=provisioningState&$top=10`);
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.body, { value: [] });

  for (const name of ['bootstrapone', 'bootstraptwo', 'bootstrapthree']) {
    const created = await request('PUT', `${group}/providers/Microsoft.Storage/storageAccounts/${name}?api-version=2023-01-01`, {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ location: 'eastus', kind: 'StorageV2', sku: { name: 'Standard_LRS' }, properties: {} }),
    });
    assert.ok(created.status < 300, JSON.stringify(created.body));
  }
  const first = await request('GET', `${inventory}&$expand=provisioningState&$top=2`);
  assert.equal(first.status, 200);
  assert.equal(first.body.value.length, 2);
  assert.ok(first.body.value.every(resource => typeof resource.provisioningState === 'string'));
  assert.ok(first.body.nextLink);
  const second = await request('GET', first.body.nextLink);
  assert.equal(second.status, 200);
  assert.equal(second.body.value.length, 1);
  assert.equal(second.body.nextLink, undefined);
  const names = [...first.body.value, ...second.body.value].map(resource => resource.name).sort();
  assert.deepEqual(names, ['bootstrapone', 'bootstrapthree', 'bootstraptwo']);

  const plain = await request('GET', inventory);
  assert.equal(plain.body.value.length, 3);
  assert.equal(plain.body.value[0].provisioningState, undefined);

  const storageOnly = await request('GET', `${inventory}&$filter=${encodeURIComponent("resourceType eq 'Microsoft.Storage%2FstorageAccounts'")}`);
  assert.equal(storageOnly.status, 200);
  assert.equal(storageOnly.body.value.length, 3);
  assert.deepEqual((await request('GET', `${inventory}&$filter=${encodeURIComponent("resourceType eq 'Microsoft.KeyVault/vaults'")}`)).body, { value: [] });
  assert.equal((await request('GET', `${inventory}&$filter=${encodeURIComponent("name eq 'BootstrapTwo' and resourceType eq 'Microsoft.Storage/storageAccounts'")}`)).body.value.length, 1);
  assert.equal((await request('GET', `${inventory}&$filter=${encodeURIComponent("tagName eq 'env'")}`)).status, 501);
  assert.equal((await request('GET', `${inventory}&$expand=createdTime`)).status, 501);
  const zero = await request('GET', `${inventory}&$top=0`);
  assert.equal(zero.status, 400);
  assert.deepEqual(zero.body.error, { code: 'InvalidTopInQueryString', message: "The value '0' was provided for top; a value greater than zero must be provided." });
});
