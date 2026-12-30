import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { acceptsApiVersion, azureResourceType } from '../../azure-control-plane/src/provider-metadata.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';

const group = '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/meta-rg';
const accounts = `${group}/providers/Microsoft.Storage/storageAccounts`;
const body = { location: 'westus2', kind: 'StorageV2', sku: { name: 'Standard_LRS' } };

async function arm(t) {
  const store = new ResourceStore();
  store.putResourceGroup('00000000-0000-0000-0000-000000000000', 'meta-rg', { location: 'westus2' });
  const server = createArmServer({ store });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const call = async (method, path, payload) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { method, body: payload ? JSON.stringify(payload) : undefined,
      headers: { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' } });
    const text = await response.text();
    return { status: response.status, error: text.startsWith('{') ? JSON.parse(text).error : null };
  };
  call.origin = `http://127.0.0.1:${server.address().port}`;
  return call;
}

// The expected texts below were captured from Azure on 2026-12-10.
test('an API version Azure does not have for the type is rejected the way Azure rejects it', async t => {
  const call = await arm(t);
  const put = await call('PUT', `${accounts}/metaacct0001?api-version=2001-01-01`, body);
  assert.deepEqual([put.status, put.error.code], [400, 'NoRegisteredProviderFound']);
  assert.ok(put.error.message.startsWith("No registered resource provider found for location 'westus2' and API version '2001-01-01' for type 'storageAccounts'. "
    + "The supported api-versions are '2026-12-01, 2026-09-01, 2026-06-01, 2026-04-01, 2025-08-01, 2025-06-01, 2025-01-01, 2024-01-01, 2023-05-01, 2023-04-01, "));
  assert.match(put.error.message, /'\. The supported locations are 'eastus, eastus2, westus, westeurope, eastasia, /);
  assert.equal((await call('PUT', `${accounts}/metaacct0001?api-version=banana`, body)).error.code, 'NoRegisteredProviderFound');

  const future = await call('PUT', `${accounts}/metaacct0001?api-version=2099-01-01`, body);
  assert.deepEqual([future.status, future.error.code], [400, 'NoRegisteredProviderFound']);
  const list = await call('GET', `${accounts}?api-version=2001-01-01`);
  assert.deepEqual([list.status, list.error.code], [404, 'InvalidResourceType']);
  assert.ok(list.error.message.startsWith("The resource type 'storageAccounts' could not be found in the namespace 'Microsoft.Storage' for api version '2001-01-01'. "
    + "The supported api-versions are '2026-12-01,2026-09-01,2026-06-01,"));

  assert.deepEqual([(await call('GET', `${accounts}/metaacct0001?api-version=2001-01-01`)).error.code], ['ResourceNotFound']);
  assert.ok((await call('PUT', `${accounts}/metaacct0001?api-version=2023-05-01`, body)).status < 300);
  assert.equal((await call('GET', `${accounts}/metaacct0001?api-version=2001-01-01`)).error.code, 'NoRegisteredProviderFound');
  const child = await call('GET', `${accounts}/metaacct0001/blobServices/default/containers?api-version=2001-01-01`);
  assert.equal(child.status, 400, JSON.stringify(child));
  assert.match(child.error.message, /^No registered resource provider found for location 'westus2' and API version '2001-01-01' for type 'storageAccounts\/blobServices'\. /);
  assert.equal((await call('GET', `${accounts}/metaacct0001?api-version=2023-05-01`)).status, 200);
});

test('a region Azure does not offer for the type is rejected before the API version is checked', async t => {
  const call = await arm(t);
  const put = await call('PUT', `${accounts}/metaacct0002?api-version=2001-01-01`, { ...body, location: 'atlantis' });
  assert.deepEqual([put.status, put.error.code], [400, 'LocationNotAvailableForResourceType']);
  assert.ok(put.error.message.startsWith("The provided location 'atlantis' is not available for resource type 'Microsoft.Storage/storageAccounts'. "
    + "List of available regions for the resource type is 'eastus,eastus2,westus,westeurope,eastasia,southeastasia,japaneast,japanwest,"));
  assert.ok((await call('PUT', `${accounts}/metaacct0002?api-version=2023-05-01`, { ...body, location: 'West US 2' })).status < 300);
  // A body Azure cannot read is reported as such, whatever the version.
  const tags = await call('PUT', `${accounts}/metaacct0003?api-version=2001-01-01`, { ...body, tags: 'not-an-object' });
  assert.notEqual(tags.error?.code, 'NoRegisteredProviderFound');
});

test('unlisted dates and previews are rejected even beyond the latest version', () => {
  const type = azureResourceType('microsoft.storage', 'STORAGEACCOUNTS');
  assert.equal(type.resourceType, 'storageAccounts');
  assert.equal(acceptsApiVersion(type, '2023-05-01'), true);
  assert.equal(acceptsApiVersion(type, '2099-01-01'), false);
  assert.equal(acceptsApiVersion(type, '2099-01-01-preview'), false);
  assert.equal(acceptsApiVersion(type, '2023-05-02'), false);
  assert.equal(acceptsApiVersion(type, '2099-1-1'), false);
  assert.equal(azureResourceType('Microsoft.Storage', 'madeUpType'), null);
});

test('a template resource is held to the same versions and regions as a direct request', async t => {
  const call = await arm(t);
  const deploy = async (name, resource) => {
    const template = { $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#', contentVersion: '1.0.0.0', resources: [resource] };
    const path = `${group}/providers/Microsoft.Resources/deployments/${name}?api-version=2021-04-01`;
    const response = await fetch(`${call.origin}${path}`, { method: 'PUT', body: JSON.stringify({ properties: { mode: 'Incremental', template } }),
      headers: { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' } });
    const poll = response.headers.get('azure-asyncoperation');
    const result = poll ? await fetch(poll, { headers: { authorization: 'Bearer globalstack-local-token' } }) : response;
    return { status: result.status, text: await result.text() };
  };
  const account = { type: 'Microsoft.Storage/storageAccounts', name: 'metatemplate01', location: 'westus2', kind: 'StorageV2', sku: { name: 'Standard_LRS' } };
  const badVersion = await deploy('bad-version', { ...account, apiVersion: '2001-01-01' });
  assert.match(badVersion.text, /NoRegisteredProviderFound/);
  const badRegion = await deploy('bad-region', { ...account, apiVersion: '2023-05-01', location: 'atlantis' });
  assert.match(badRegion.text, /LocationNotAvailableForResourceType/);
  assert.equal((await call('GET', `${accounts}/metatemplate01?api-version=2023-05-01`)).status, 404);
  const good = await deploy('good', { ...account, apiVersion: '2023-05-01' });
  assert.ok(good.status < 300, good.text);
  assert.equal(JSON.parse(good.text).properties.provisioningState, 'Succeeded');
});
