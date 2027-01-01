import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { azureResourceType } from '../../azure-control-plane/src/provider-metadata.mjs';
import { supportedCapabilities } from '../../core/src/azure-tier1-capabilities.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { createReplayTransport, operationPath } from './arm-replay-transport.mjs';

const base = '/subscriptions/00000000-0000-0000-0000-000000000000';

async function arm(t, store = new ResourceStore()) {
  const server = createArmServer({ store });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  return async (method, path, body, headers = {}) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { method, body: body === undefined ? undefined : JSON.stringify(body),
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

test('a PUT whose JSON body is not an object is a 400 for every top-level type and stores nothing', async t => {
  const store = new ResourceStore(), call = await arm(t, store);
  const group = `${base}/resourceGroups/body-rg`;
  await call('PUT', `${group}?api-version=2022-09-01`, { location: 'eastus' });
  const types = new Set(supportedCapabilities.flatMap(({ resourceTypes }) => resourceTypes).filter(type => type.split('/').length === 2));
  assert.ok(types.size > 50);
  for (const type of types) {
    const [namespace, name] = type.split('/');
    const version = azureResourceType(namespace, name)?.apiVersions.find(item => !item.endsWith('-preview')) ?? '2024-05-01';
    for (const body of [null, [], 'text', 5]) {
      const answer = await call('PUT', `${group}/providers/${type}/sample1?api-version=${version}`, body);
      // Virtual machine sizes and the like cannot be written at all.
      assert.ok([400, 404, 405].includes(answer.status) || answer.status === 501 && answer.body.error.code.startsWith('GlobalStack'), `${type} ${JSON.stringify(body)}: ${answer.status} ${answer.text}`);
    }
  }
  assert.equal(store.resources.size, 0);
  const search = `${group}/providers/Microsoft.Search/searchServices/sample1?api-version=2023-11-01`;
  for (const body of [null, [], 'text', 5]) assert.equal((await call('PUT', search, body)).body.error.code, 'InvalidRequestContent');
  // These routes read the body before the shared check.
  const scope = `${group}/providers/Microsoft.Network/publicIPAddresses/ip`;
  assert.equal((await call('PUT', `${scope}?api-version=2024-05-01`, { location: 'eastus', properties: { publicIPAllocationMethod: 'Static' } })).status, 201);
  for (const path of [`${scope}/providers/Microsoft.Insights/diagnosticSettings/logs?api-version=2021-05-01-preview`,
    `${scope}/providers/Microsoft.Authorization/roleAssignments/5f0c1d3a-9d0b-4c53-9f0e-2c1b7a6d4e11?api-version=2022-04-01`,
    `${group}/providers/Microsoft.Insights/diagnosticSettings/logs?api-version=2021-05-01-preview`]) {
    assert.equal((await call('PUT', path, null)).status, 400, path);
  }
  assert.equal(store.resources.size, 1);
  const vault = `${group}/providers/Microsoft.KeyVault/vaults/body-vault`, tenantId = '00000000-0000-0000-0000-000000000000';
  const accessPolicies = [{ tenantId, objectId: '5f0c1d3a-9d0b-4c53-9f0e-2c1b7a6d4e11', permissions: { secrets: ['get'] } }];
  assert.equal((await call('PUT', `${vault}?api-version=2023-07-01`, { location: 'eastus', properties: { tenantId, sku: { family: 'A', name: 'standard' }, accessPolicies } })).status, 200);
  for (const body of [null, [], 'text', 5]) {
    const answer = await call('PUT', `${vault}/accessPolicies/replace?api-version=2023-07-01`, body);
    assert.deepEqual([answer.status, answer.body.error.code], [400, 'InvalidRequestContent']);
  }
  assert.equal((await call('GET', `${vault}?api-version=2023-07-01`)).body.properties.accessPolicies.length, 1);
  assert.equal((await call('PUT', `${vault}/providers/Microsoft.EventGrid/eventSubscriptions/events?api-version=2022-06-15`, null)).status, 400);
  // A policy that adds a tag must not turn such a body into a resource.
  const definition = `${base}/providers/Microsoft.Authorization/policyDefinitions/add-tag`, stored = store.resources.size;
  assert.equal((await call('PUT', `${definition}?api-version=2021-06-01`, { properties: { policyType: 'Custom', mode: 'All',
    policyRule: { if: { field: 'type', like: '*' }, then: { effect: 'append', details: [{ field: "tags['extra']", value: 'x' }] } } } })).status, 201);
  assert.equal((await call('PUT', `${group}/providers/Microsoft.Authorization/policyAssignments/add-tag?api-version=2022-06-01`, { properties: { policyDefinitionId: definition } })).status, 201);
  for (const type of ['publicIPAddresses', 'natGateways', 'applicationGateways', 'networkSecurityGroups']) for (const body of [null, []]) {
    const answer = await call('PUT', `${group}/providers/Microsoft.Network/${type}/sample2?api-version=2024-05-01`, body);
    assert.deepEqual([answer.status, answer.body.error.code], [400, 'InvalidRequestFormat'], type);
  }
  assert.equal(store.resources.size, stored);
});

test('an unknown namespace is a 404 under a resource group, and a known one with an unknown type stays a gap', async t => {
  const call = await arm(t);
  await call('PUT', `${base}/resourcegroups/ns-rg?api-version=2022-09-01`, { location: 'eastus' });
  const providers = `${base}/resourceGroups/ns-rg/providers`;
  for (const [method, path] of [['GET', 'Example.Unknown/widgets/test'], ['PUT', 'Example.Unknown/widgets/test'], ['DELETE', 'Example.Unknown/widgets/test'], ['GET', 'Example.Unknown/widgets']]) {
    const answer = await call(method, `${providers}/${path}?api-version=2022-04-01`, method === 'PUT' ? {} : undefined);
    assert.deepEqual([answer.status, answer.body.error.code, answer.body.error.message], [404, 'InvalidResourceNamespace', "The resource namespace 'Example.Unknown' is invalid."]);
  }
  for (const type of ['Microsoft.Network/networkWatchers', 'microsoft.network/networkWatchers', 'Microsoft.Batch/batchAccounts']) {
    const answer = await call('GET', `${providers}/${type}/test?api-version=2024-05-01`);
    assert.deepEqual([answer.status, answer.body.error.code], [501, 'GlobalStackResourceTypeNotEmulated']);
  }
});

test('a template with an unknown namespace gets the answer of a direct request before anything is written', async () => {
  const store = new ResourceStore(), call = createReplayTransport({ store }), group = `${base}/resourceGroups/ns-rg`;
  await call('PUT', `${group}?api-version=2022-09-01`, { location: 'eastus' });
  const deployment = `${group}/providers/Microsoft.Resources/deployments/unknown`, query = '?api-version=2022-09-01';
  const template = type => ({ properties: { mode: 'Incremental', template: { $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#', contentVersion: '1.0.0.0', resources: [
    { type: 'Microsoft.ManagedIdentity/userAssignedIdentities', apiVersion: '2023-01-31', name: 'first', location: 'eastus' },
    { type, apiVersion: '2022-04-01', name: 'test', location: 'eastus' }] } } });
  const direct = await call('PUT', `${group}/providers/Example.Unknown/widgets/test?api-version=2022-04-01`, {});
  assert.equal(direct.status, 404);
  for (const [method, action] of [['POST', '/validate'], ['PUT', '']]) {
    const answer = await call(method, deployment + action + query, template('Example.Unknown/widgets'));
    assert.deepEqual([answer.status, answer.body], [404, direct.body]);
  }
  const mixed = template('Example.Unknown/widgets');
  mixed.properties.template.resources.unshift({ type: 'Microsoft.Storage/storageAccounts', apiVersion: '2023-05-01', name: 'mixedacct01', location: 'eastus', kind: 'StorageV2', sku: { name: 'Standard_LRS' } });
  for (const body of [template('Example.Unknown/widgets'), mixed]) {
    const accepted = await call('POST', `${deployment}/whatIf${query}`, body);
    assert.equal(accepted.status, 202, JSON.stringify(accepted.body));
    const preview = (await call('GET', operationPath(accepted.headers.location))).body;
    assert.deepEqual([preview.status, preview.error.code], ['Failed', 'InvalidResourceNamespace']);
  }
  assert.equal(store.resources.size, 0);

  const unsupported = await call('POST', deployment + '/whatIf' + query, template('Microsoft.Unknown/widgets'));
  assert.equal(unsupported.status, 202);
  const failed = (await call('GET', operationPath(unsupported.headers.location))).body;
  assert.deepEqual([failed.status, failed.error.code], ['Failed', 'GlobalStackResourceTypeNotEmulated']);

  for (const [method, action, code] of [['POST', '/validate', 'GlobalStackValidationNotImplemented'], ['PUT', '', 'GlobalStackResourceTypeNotEmulated']]) {
    const answer = await call(method, deployment + action + query, template('Microsoft.Unknown/widgets'));
    assert.deepEqual([answer.status, answer.body.error.code], [501, code]);
  }
});

test('polling addresses and inventory pages work behind a chain of proxies', async t => {
  const call = await arm(t);
  const group = `${base}/resourceGroups/proxy-rg`;
  await call('PUT', `${group}?api-version=2022-09-01`, { location: 'eastus' });
  const put = (name, proto) => call('PUT', `${group}/providers/Microsoft.ServiceBus/namespaces/${name}?api-version=2022-10-01-preview`,
    { location: 'eastus', sku: { name: 'Standard', tier: 'Standard' } }, { 'x-forwarded-proto': proto });
  for (const [name, proto, protocol] of [['proxy-ns-01', 'https, http', 'https:'], ['proxy-ns-02', 'HTTP,https', 'http:'], ['proxy-ns-03', 'ftp', 'http:']]) {
    const polling = new URL((await put(name, proto)).headers.get('azure-asyncoperation'));
    assert.equal(polling.protocol, protocol);
    assert.equal((await call('GET', polling.pathname + polling.search)).status, 200);
  }
  const page = await call('GET', `${group}/resources?api-version=2021-04-01&$top=1`, undefined, { 'x-forwarded-proto': 'https, http' });
  assert.equal(page.status, 200, page.text);
  const next = new URL(page.body.nextLink);
  assert.equal(next.protocol, 'https:');
  assert.equal((await call('GET', next.pathname + next.search)).body.value.length, 1);
});

test('any signed-in caller reads the provider operations at the tenant path', async t => {
  const call = await arm(t), path = '/providers/Microsoft.Resources/operations?api-version=2021-04-01';
  const { status, body, text } = await call('GET', path);
  assert.equal(status, 200, text);
  assert.ok(body.value.length > 0);
  for (const { name, display } of body.value) assert.ok(name && display.provider && display.resource && display.operation && display.description, name);
  assert.equal((await call('GET', path, undefined, { authorization: 'Bearer wrong' })).status, 401);
});
