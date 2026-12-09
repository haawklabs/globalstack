import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';

const base = '/subscriptions/00000000-0000-0000-0000-000000000000';

async function arm(t) {
  const server = createArmServer({ store: new ResourceStore() });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  return async (method, path, body, headers = {}) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { method, body: body ? JSON.stringify(body) : undefined,
      headers: { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json', ...headers } });
    const text = await response.text();
    return { status: response.status, headers: response.headers, text, body: text.startsWith('{') ? JSON.parse(text) : null };
  };
}

test('resource bodies carry only what Azure sends unless a caller asks for emulator diagnostics', async t => {
  const call = await arm(t);
  await call('PUT', `${base}/resourcegroups/clean-rg?api-version=2022-09-01`, { location: 'eastus' });
  const account = `${base}/resourceGroups/clean-rg/providers/Microsoft.Storage/storageAccounts/cleanacct01?api-version=2023-05-01`;
  const created = await call('PUT', account, { location: 'eastus', kind: 'StorageV2', sku: { name: 'Standard_LRS' } });
  const read = await call('GET', account);
  const listed = await call('GET', `${base}/resourceGroups/clean-rg/providers/Microsoft.Storage/storageAccounts?api-version=2023-05-01`);
  assert.ok(created.status < 300, created.text);
  for (const resource of [read.body, listed.body.value[0], ...(created.body ? [created.body] : [])]) {
    assert.deepEqual(Object.keys(resource).sort(), ['id', 'kind', 'location', 'name', 'properties', 'sku', 'tags', 'type']);
  }
  assert.equal(read.text.includes('globalstack'), false);

  const template = { $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#', contentVersion: '1.0.0.0', resources: [] };
  const deployment = `${base}/resourcegroups/clean-rg/providers/Microsoft.Resources/deployments/empty?api-version=2021-04-01`;
  await call('PUT', deployment, { properties: { mode: 'Incremental', template } });
  assert.equal('globalstackDeploymentSteps' in (await call('GET', deployment)).body.properties, false);

  const diagnosed = await call('GET', account, undefined, { 'x-globalstack-diagnostics': 'include' });
  assert.equal(diagnosed.body.globalstack.capabilityId, 'blob-storage');
  assert.deepEqual((await call('GET', deployment, undefined, { 'x-globalstack-diagnostics': 'include' })).body.properties.globalstackDeploymentSteps, []);
});

test('every Resource Manager answer has request, correlation and routing IDs', async t => {
  const call = await arm(t);
  const guid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  const ok = await call('PUT', `${base}/resourcegroups/id-rg?api-version=2022-09-01`, { location: 'eastus' });
  const missing = await call('GET', `${base}/resourcegroups/absent?api-version=2022-09-01`);
  for (const response of [ok, missing]) {
    const id = response.headers.get('x-ms-request-id');
    assert.match(id, guid);
    assert.equal(response.headers.get('x-ms-correlation-request-id'), id);
    assert.match(response.headers.get('x-ms-routing-request-id'), new RegExp(`^EASTUS:\\d{8}T\\d{6}Z:${id}$`));
  }
  assert.notEqual(ok.headers.get('x-ms-request-id'), missing.headers.get('x-ms-request-id'));
  const correlation = '5f0c1d3a-9d0b-4c53-9f0e-2c1b7a6d4e11';
  const echoed = await call('GET', `${base}/resourcegroups/id-rg?api-version=2022-09-01`, undefined, { 'x-ms-correlation-request-id': correlation });
  assert.equal(echoed.headers.get('x-ms-correlation-request-id'), correlation);
  assert.notEqual(echoed.headers.get('x-ms-request-id'), correlation);
  assert.equal((await call('GET', '/_globalstack/health')).headers.get('x-ms-request-id'), null);
});

test('only operation IDs that were handed out can be polled, and a missing route is a 501 gap', async t => {
  const call = await arm(t);
  await call('PUT', `${base}/resourcegroups/op-rg?api-version=2022-09-01`, { location: 'eastus' });
  const unknownPath = `${base}/providers/Microsoft.Resources/operationStatuses/never-issued?api-version=2022-09-01`;
  const unknown = await call('GET', unknownPath);
  assert.equal(unknown.status, 404);
  assert.deepEqual(unknown.body, { message: `No HTTP resource was found that matches the request URI 'https://management.azure.com${unknownPath}'.` });

  const namespace = await call('PUT', `${base}/resourceGroups/op-rg/providers/Microsoft.ServiceBus/namespaces/op-poll-ns01?api-version=2022-10-01-preview`, { location: 'eastus', sku: { name: 'Standard', tier: 'Standard' } });
  const polling = namespace.headers.get('azure-asyncoperation');
  assert.match(polling, /\/operationStatuses\//);
  const polled = await call('GET', new URL(polling).pathname + new URL(polling).search);
  assert.equal(polled.status, 200);
  assert.ok(['InProgress', 'Succeeded'].includes(polled.body.status));

  const gap = await call('GET', `${base}/notARealCollection?api-version=2022-09-01`);
  assert.deepEqual([gap.status, gap.body.error.code], [501, 'GlobalStackRouteNotImplemented']);
});

test('a child type that is not registered is an explicit gap, even under an emulated parent', async t => {
  const call = await arm(t);
  await call('PUT', `${base}/resourcegroups/child-rg?api-version=2022-09-01`, { location: 'eastus' });
  const account = `${base}/resourceGroups/child-rg/providers/Microsoft.Storage/storageAccounts/childacct01`;
  assert.ok((await call('PUT', `${account}?api-version=2023-05-01`, { location: 'eastus', kind: 'StorageV2', sku: { name: 'Standard_LRS' } })).status < 300);
  const invented = await call('PUT', `${account}/madeUpChildren/x?api-version=2023-05-01`, { properties: {} });
  assert.deepEqual([invented.status, invented.body.error.code], [501, 'GlobalStackResourceTypeNotEmulated']);
  assert.equal((await call('GET', `${account}/madeUpChildren/x?api-version=2023-05-01`)).status >= 400, true);
  const sibling = await call('PUT', `${base}/resourceGroups/child-rg/providers/Microsoft.Storage/storageAccountsExtra/x?api-version=2023-05-01`, { location: 'eastus' });
  assert.equal(sibling.status, 501);
});
