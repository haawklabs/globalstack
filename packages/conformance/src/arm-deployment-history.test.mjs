import { createReplayTransport, operationPath } from './arm-replay-transport.mjs';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { restoreState, serializeState } from '../../core/src/state-format.mjs';

const subscriptionId = '00000000-0000-0000-0000-000000000000';
const groupName = 'history-check';
const group = `/subscriptions/${subscriptionId}/resourceGroups/${groupName}`;
const account = `${group}/providers/Microsoft.Storage/storageAccounts/historystorage`;
const deployment = `${group}/providers/Microsoft.Resources/deployments/retained-failure`;

async function fixture(t, deploymentQueueMs = 0) {
  const store = new ResourceStore();
  store.putResourceGroup(subscriptionId, groupName, { location: 'westus2' });
  const server = createArmServer({ store, deploymentQueueMs });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  async function request(method, path, body) {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${path}?api-version=${path.includes('Microsoft.Network') ? '2023-09-01' : path.includes('Microsoft.Storage') ? '2025-06-01' : path.includes('Microsoft.EventGrid') ? '2025-02-15' : '2025-04-01'}`, {
      method, headers: { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  }
  return { request, store };
}

test('failure polls read deployment history at both scopes', async () => {
  const store = new ResourceStore();
  store.putResourceGroup(subscriptionId, groupName, { location: 'westus2' });
  store.putResourceGroup(subscriptionId, '東京café', { location: 'westus2' });
  const request = createReplayTransport({ store });
  const bad = { type: 'Microsoft.Resources/resourceGroups', apiVersion: '2022-09-01', name: groupName, location: 'eastus' };
  for (const [id, version, template] of [
    [deployment.replace(groupName, encodeURIComponent('東京café')), '2025-04-01', { resources: [], outputs: { broken: { type: 'bool', value: '[div(1,0)]' } } }],
    [deployment.replace('/resourceGroups/' + groupName, ''), '2022-09-01', { resources: [bad] }],
  ]) {
    const path = id + '?api-version=' + version;
    const put = await request('PUT', path, { location: 'eastus', properties: { template } });
    assert.equal(put.status, 201, JSON.stringify(put.body));
    const saved = (await request('GET', path)).body;
    const { error, ...properties } = saved.properties;
    assert.equal(properties.provisioningState, 'Failed');
    assert.ok(error);
    assert.deepEqual(put.body, { ...saved, properties: { ...properties, provisioningState: 'Accepted' } });
    assert.equal(put.headers['retry-after'], '0');
    const poll = operationPath(put.headers['azure-asyncoperation']);
    assert.match(poll, /\/operationStatuses\/[^/?]+\?/);
    assert.equal(poll.replace(/\/operationStatuses\/[^/?]+\?/, '?'), path);
    assert.equal(put.headers['azure-asyncoperation'], 'http://127.0.0.1:4566' + poll);
    const restarted = createReplayTransport({ store });
    const result = await restarted('GET', poll);
    assert.equal(result.status, 200);
    assert.deepEqual(result.body, { status: 'Failed', error });
    await restarted('PUT', path, { location: 'eastus', properties: { template: { resources: [] } } });
    assert.deepEqual((await restarted('GET', poll)).body, { status: 'Succeeded' });
    await restarted('DELETE', path);
    assert.equal((await restarted('GET', poll)).status, 404);
  }
});

test('an unsupported deployment mode cannot record a successful incremental deployment', async t => {
  const { request } = await fixture(t);
  const template = { resources: [] };
  for (const [mode, expected] of [['InvalidMode', 400], [null, 400], ['Complete', 501], ['complete', 501]]) {
    const result = await request('PUT', deployment, { properties: { mode, template } });
    assert.equal(result.status, expected, mode);
    assert.equal((await request('GET', deployment)).status, 404);
  }
  for (const mode of ['Incremental', 'incremental']) {
    const body = { properties: { mode, template } };
    assert.equal((await request('PUT', deployment, body)).body.properties.provisioningState, 'Succeeded');
  }
});

test('failed Event Grid deployments retain successful and failed operations and accept corrected retries', async t => {
  const { request } = await fixture(t);
  assert.equal((await request('PUT', account, { location: 'westus2', kind: 'StorageV2', sku: { name: 'Standard_LRS' }, properties: {} })).status, 202);
  for (let i = 0; i < 6; i++) await request('GET', account);
  const template = JSON.parse(await readFile(new URL('../../../fixtures/azure-scenario-captures/blob-events-account-scope.template.json', import.meta.url)));
  const parameters = Object.fromEntries(Object.entries({ accountName: 'historystorage', topicName: 'history-topic',
    roleName: '11111111-2222-4333-8444-555555555555', runId: 'history', location: 'westus2',
  }).map(([key, value]) => [key, { value }]));
  const missingRole = structuredClone(template);
  missingRole.resources = missingRole.resources.filter(resource => resource.type !== 'Microsoft.Authorization/roleAssignments');
  const child = missingRole.resources.find(resource => resource.type.endsWith('/eventSubscriptions'));
  child.dependsOn = child.dependsOn.filter(value => !value.includes('roleAssignments'));
  const accepted = await request('PUT', deployment, { properties: { template: missingRole, parameters } });
  assert.equal(accepted.status, 201, JSON.stringify(accepted.body));
  assert.equal(accepted.body.properties.provisioningState, 'Accepted');
  const history = await request('GET', deployment);
  assert.equal(history.body.properties.provisioningState, 'Failed');
  assert.equal(history.body.properties.error.code, 'DeploymentFailed');
  const failed = history.body.properties.error.details[0];
  assert.equal(failed.code, 'Managed Identity Authorization Error');
  const records = (await request('GET', `${deployment}/operations`)).body.value;
  assert.equal(records.length, 3);
  assert.deepEqual(records.map(record => record.properties.provisioningState), ['Succeeded', 'Succeeded', 'Failed']);
  const rejected = records.at(-1);
  assert.equal(rejected.properties.statusCode, 'Conflict');
  assert.equal(rejected.properties.targetResource.resourceType, 'Microsoft.EventGrid/systemTopics/eventSubscriptions');
  assert.equal(rejected.properties.targetResource.resourceName, 'history-topic/blob-arrivals');
  assert.deepEqual(rejected.properties.statusMessage.error, failed);
  assert.equal((await request('GET', rejected.properties.targetResource.id)).status, 404);
  for (const record of records) assert.deepEqual((await request('GET', record.id)).body, record);
  assert.equal((await request('GET', `${deployment}/operations/unknown`)).status, 404);
  assert.ok((await request('GET', `${deployment}/operations/unknown/extra`)).status >= 400);
  assert.equal((await request('GET', `${deployment}-missing/operations`)).status, 404);

  const retry = await request('PUT', deployment, { properties: { template, parameters } });
  assert.equal(retry.status, 200, JSON.stringify(retry.body));
  assert.equal(retry.body.properties.provisioningState, 'Succeeded');
  const retriedRecords = (await request('GET', `${deployment}/operations`)).body.value;
  assert.equal(retriedRecords.length, 5);
  assert.equal(retriedRecords.at(-1).properties.provisioningOperation, 'EvaluateDeploymentOutput');
  assert.ok(retriedRecords.every(record => record.properties.provisioningState === 'Succeeded'));
  const role = retriedRecords.find(record => record.properties.targetResource?.resourceType === 'Microsoft.Authorization/roleAssignments');
  assert.equal(role.properties.targetResource.resourceName, parameters.roleName.value);
  assert.equal((await request('GET', rejected.id)).status, 404);
  assert.equal((await request('DELETE', deployment)).status, 202);
  assert.equal((await request('GET', `${deployment}/operations`)).status, 404);
  assert.equal((await request('GET', account)).status, 200, 'history deletion must preserve deployed resources');
});

test('output evaluation failure retains created resources and subscription deployment history', async t => {
  const { request, store } = await fixture(t);
  const route = `/subscriptions/${subscriptionId}/providers/Microsoft.Resources/deployments/subscription-history`;
  const template = { resources: [{ type: 'Microsoft.Resources/resourceGroups', apiVersion: '2022-09-01', name: 'created-group', location: 'westus2' }],
    outputs: { broken: { type: 'string', value: "[reference('/missing', '2025-04-01', 'Full').id]" } } };
  assert.equal((await request('PUT', route, { location: 'westus2', properties: { template } })).status, 404);
  assert.equal((await request('GET', route)).body.properties.provisioningState, 'Failed');
  const records = (await request('GET', `${route}/operations`)).body.value;
  assert.equal(records.length, 1);
  assert.equal(records[0].properties.targetResource.resourceType, 'Microsoft.Resources/resourceGroups');
  assert.equal(records[0].properties.targetResource.resourceName, 'created-group');
  assert.ok(store.getResourceGroup(subscriptionId, 'created-group'));
  assert.equal((await request('DELETE', route)).status, 202);
  assert.equal((await request('GET', `${route}/operations`)).status, 404);
});

test('deferred provider failures cannot become successful deployment history', async t => {
  const { request } = await fixture(t);
  const resource = { type: 'Microsoft.ContainerService/managedClusters', apiVersion: '2024-10-01', name: 'bad-cluster',
    location: 'westus2', identity: { type: 'SystemAssigned' }, properties: { servicePrincipalProfile: { clientId: 'msi' }, dnsPrefix: 'history', agentPoolProfiles: [{ name: 'agentpool', count: 1, vmSize: 'Standard_DS2_v2', mode: 'System' }], networkProfile: { networkPlugin: 'invalid' } } };
  const result = await request('PUT', deployment, { properties: { template: { resources: [resource] } } });
  assert.equal(result.status, 201, JSON.stringify(result.body));
  const saved = (await request('GET', deployment)).body.properties;
  assert.equal(saved.provisioningState, 'Failed');
  assert.equal(saved.error.details[0].code, 'InvalidParameter');
  const records = (await request('GET', `${deployment}/operations`)).body.value;
  assert.equal(records.length, 1);
  assert.equal(records[0].properties.provisioningState, 'Failed');
  assert.equal((await request('GET', records[0].properties.targetResource.id)).body.properties.provisioningState, 'Failed');
});

test('nullable outputs retain null alongside other outputs', async () => {
  const store = new ResourceStore();
  store.putResourceGroup(subscriptionId, groupName, { location: 'westus2' });
  const request = createReplayTransport({ store });
  const path = deployment + '?api-version=2025-04-01';
  const template = { languageVersion: '2.0', resources: {}, outputs: {
    literal: { type: 'string', nullable: true, value: null },
    conditional: { type: 'string', nullable: true, value: "[if(false(), 'y', null())]" },
    other: { type: 'string', value: 'kept' },
  } };
  const deploy = mode => request('PUT', path, { properties: { mode, template } });
  const refused = await deploy('Complete');
  assert.equal(refused.status, 501);
  assert.equal(refused.headers['azure-asyncoperation'], undefined);
  assert.equal(refused.headers['retry-after'], undefined);
  assert.equal(store.deployments.size, 0);
  const success = await deploy('Incremental');
  assert.equal(success.body.properties.provisioningState, 'Succeeded');
  assert.equal(success.headers['azure-asyncoperation'], undefined);
  assert.equal(success.headers['retry-after'], undefined);
  const empty = { type: 'String', value: null };
  assert.deepEqual((await request('GET', path)).body.properties.outputs, {
    literal: empty, conditional: empty, other: { type: 'String', value: 'kept' },
  });
  delete template.outputs.literal.nullable;
  const update = await deploy('Incremental');
  assert.equal(update.status, 200);
  assert.equal(update.body.properties.provisioningState, 'Accepted');
  const failed = (await request('GET', path)).body.properties;
  assert.equal(failed.provisioningState, 'Failed');
  assert.equal(failed.error.code, 'DeploymentOutputEvaluationFailed');
});

test('output evaluation failures leave a failed record without leaking the expression or output value', async t => {
  const { request } = await fixture(t);
  const values = ["[variables('private-marker')]", '[div(1,0)]', '[createArray(1,2)[2]]', 'private-marker'];
  for (const [index, value] of values.entries()) {
    const path = deployment + index;
    const template = {
      $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#',
      contentVersion: '1.0.0.0', resources: [], outputs: { answer: { type: 'bool', value } },
    };
    const body = { properties: { mode: 'Incremental', template } };
    assert.equal((await request('POST', path + '/validate', body)).status, 200);
    assert.equal((await request('GET', path)).status, 404);
    const put = await request('PUT', path, body);
    assert.equal(put.status, 201);
    const read = await request('GET', path);
    assert.equal(read.body.properties.provisioningState, 'Failed');
    assert.equal(read.body.properties.error.code, 'DeploymentOutputEvaluationFailed');
    assert.equal(read.body.properties.outputs, undefined);
    const operations = (await request('GET', path + '/operations')).body.value;
    assert.equal(operations.length, 1);
    assert.equal(operations[0].properties.provisioningOperation, 'EvaluateDeploymentOutput');
    assert.equal(operations[0].properties.statusCode, 'BadRequest');
    assert.doesNotMatch(JSON.stringify([put, read, operations]), /private-marker/);
  }
});

test('resource group deletion clears deployment operations and store reads are isolated copies', async t => {
  const { request, store } = await fixture(t);
  const template = { resources: [{ type: 'Microsoft.EventGrid/systemTopics', apiVersion: '2025-02-15', name: 'retained-topic',
    location: 'westus2', properties: { topicType: 'Microsoft.Storage.StorageAccounts', source: account } }] };
  assert.equal((await request('PUT', deployment, { properties: { template } })).status, 201);
  const route = { subscriptionId, resourceGroupName: groupName, deploymentName: 'retained-failure' };
  const records = store.listDeploymentOperations(route);
  assert.equal(records.length, 1);
  records[0].properties.provisioningState = 'corrupted';
  assert.equal(store.listDeploymentOperations(route)[0].properties.provisioningState, 'Succeeded');
  store.deleteResourceGroup(subscriptionId, groupName);
  assert.deepEqual(store.listDeploymentOperations(route), []);
  assert.equal((await request('GET', `${deployment}/operations`)).status, 404);
});


test('unwrapped provider errors retain failed history instead of reporting success', async t => {
  const { request } = await fixture(t);
  const resource = { type: 'Microsoft.ContainerService/managedClusters', apiVersion: '2024-10-01', name: 'missing-identity',
    location: 'westus2', properties: {} };
  const result = await request('PUT', deployment, { properties: { template: { resources: [resource] } } });
  assert.equal(result.status, 201);
  const history = (await request('GET', deployment)).body;
  const inner = history.properties.error.details[0];
  assert.equal(inner.code, 'InvalidParameter', 'an unwrapped provider error becomes the inner detail');
  assert.equal(history.properties.provisioningState, 'Failed');
  const records = (await request('GET', `${deployment}/operations`)).body.value;
  assert.equal(records[0].properties.provisioningState, 'Failed');
  assert.deepEqual(records[0].properties.statusMessage.error, inner);
});

test('deployment output type casing matches retained Azure responses on create and read', async t => {
  const outputs = JSON.parse(await readFile(new URL('../../../fixtures/azure-scenario-captures/deployment-output-types.json', import.meta.url)));
  assert.ok(outputs);
  const { request } = await fixture(t);
  const result = await request('PUT', deployment, { properties: { template: { resources: [], outputs: {
    text: { type: 'string', value: 'independent-output' },
    items: { type: 'array', value: ['first', 'second'] },
  } } } });
  assert.equal(result.status, 201);
  for (const response of [result, await request('GET', deployment)]) {
    assert.equal(response.body.properties.outputs.text.type, outputs.networkId.type);
    assert.equal(response.body.properties.outputs.items.type, outputs.workloadIdentities.type);
    assert.equal(response.body.properties.outputs.text.value, 'independent-output');
    assert.deepEqual(response.body.properties.outputs.items.value, ['first', 'second']);
  }
});

test('checking a large public output definition leaves the write budget intact', async t => {
  const { request } = await fixture(t);
  const prefix = 'x'.repeat(2050);
  const fields = {}, properties = {};
  for (let i = 0; i < 1000; i++) {
    fields[i] = { type: 'string' };
    properties[i] = { $ref: `#/definitions/${prefix}/properties/${i}` };
  }
  const template = {
    languageVersion: '2.0',
    resources: { group: { type: 'Microsoft.Network/networkSecurityGroups', apiVersion: '2023-09-01', name: 'example', location: 'westus2', properties: {} } },
    definitions: { [prefix]: { type: 'object', properties: fields }, result: { type: 'object', properties } },
    outputs: { public: { $ref: '#/definitions/result', value: { 0: 'visible' } } },
  };
  const created = await request('PUT', deployment, { properties: { mode: 'Incremental', template } });
  assert.equal(created.status, 201);
  const saved = await request('GET', deployment);
  assert.equal(saved.body.properties.provisioningState, 'Succeeded');
  assert.deepEqual(saved.body.properties.outputs.public, { type: 'object', value: { 0: 'visible' } });
});

test('deployment history keeps secure output types and omits their values', async t => {
  const { request, store } = await fixture(t);
  const marker = 'synthetic-output-secret';
  const template = {
    languageVersion: '2.0', resources: {},
    definitions: { box: { type: 'object', properties: { token: { type: 'secureString' } } } },
    outputs: {
      text: { type: 'SECUREstring', value: marker },
      data: { type: 'secureObject', value: { token: marker } },
      "[concat('na', 'med')]": { $ref: '#/definitions/box', value: { token: marker } },
      visible: { type: 'object', value: { type: 'secureString' } },
    },
  };
  const created = await request('PUT', deployment, { properties: { mode: 'Incremental', template } });
  assert.equal(created.status, 201);
  const list = await request('GET', deployment.slice(0, deployment.lastIndexOf('/')));
  for (const record of [created.body, (await request('GET', deployment)).body, list.body.value[0], store.getDeployment({ subscriptionId, resourceGroupName: groupName, deploymentName: 'retained-failure' })]) {
    assert.deepEqual(record.properties.outputs, {
      text: { type: 'SECUREstring' }, data: { type: 'secureObject' }, named: { type: 'object' },
      visible: { type: 'object', value: { type: 'secureString' } },
    });
    assert.ok(!JSON.stringify(record).includes(marker));
  }
  const operations = await request('GET', deployment + '/operations');
  assert.equal(operations.status, 200);
  assert.ok(!JSON.stringify(operations.body).includes(marker));
});

test('deployment history retains nonsecret parameters but omits secure values', async t => {
  const { request } = await fixture(t);
  const marker = 'synthetic-secret-that-must-not-appear';
  const body = { properties: { mode: 'Incremental', template: {
    parameters: { runId: { type: 'string' }, secret: { type: 'secureString' } }, resources: [],
  }, parameters: { runId: { value: 'aabbccddeeff' }, secret: { value: marker } } } };
  const created = await request('PUT', deployment, body);
  assert.equal(created.status, 201);
  for (const result of [created, await request('GET', deployment)]) {
    assert.equal(result.body.properties.parameters.runId.value, 'aabbccddeeff');
    assert.equal(result.body.properties.parameters.secret.type, 'SecureString');
    assert.ok(!('value' in result.body.properties.parameters.secret));
    assert.ok(!JSON.stringify(result.body).includes(marker));
  }
});

test('unsupported rollback and cancellation never masquerade as successful operations', async t => {
  const { request, store } = await fixture(t);
  const template = { contentVersion: '1.0.0.0', resources: [] };
  for (const path of [deployment, `/subscriptions/${subscriptionId}/providers/Microsoft.Resources/deployments/sub-test`]) {
    const body = { location: 'westus2', properties: { mode: 'Incremental', template, onErrorDeployment: { type: 'LastSuccessful' } } };
    for (const [method, target] of [['PUT', path], ['POST', path + '/validate'], ['POST', path + '/cancel']]) {
      const result = await request(method, target, body);
      if (target === deployment + '/cancel') {
        assert.equal(result.status, 404);
        assert.equal(result.body.error.code, 'DeploymentNotFound');
        continue;
      }
      assert.equal(result.status, 501, `${method} ${target} returned ${result.status}`);
      assert.match(result.body.error.code, /NotImplemented/);
    }
    assert.equal((await request('GET', path)).status, 404);
  }
  assert.equal(store.resources.size, 0);
});

test('nested deployment options cannot silently fall back to incremental writes', async t => {
  const { request, store } = await fixture(t);
  const sibling = { type: 'Microsoft.Storage/storageAccounts', name: 'historystorage', apiVersion: '2023-05-01',
    location: 'westus2', kind: 'StorageV2', sku: { name: 'Standard_LRS' }, properties: {} };
  for (const [options, expected] of [[{ onErrorDeployment: { type: 'LastSuccessful' } }, 501],
    [{ mode: 'Complete' }, 501], [{ mode: 'invalid' }, 400]]) {
    const nested = { type: 'Microsoft.Resources/deployments', name: 'inner', apiVersion: '2022-09-01',
      properties: { mode: 'Incremental', template: { resources: [] }, ...options } };
    const body = { properties: { mode: 'Incremental', template: {
      $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#',
      contentVersion: '1.0.0.0', resources: [sibling, nested],
    } } };
    for (const [method, path] of [['POST', deployment + '/validate'], ['PUT', deployment]]) {
      const response = await request(method, path, body);
      assert.equal(response.status, expected, JSON.stringify(response.body.error));
      assert.equal(store.resources.size, 0);
      assert.equal(store.deployments.size, 0);
    }
  }
});

function network(name, version, apiVersion = '2023-09-01') {
  return { name, type: 'Microsoft.Network/networkSecurityGroups', apiVersion, location: 'eastus',
    tags: { version }, properties: { securityRules: [] } };
}

function release(resources, recovery) {
  return { properties: { mode: 'Incremental', template: { resources },
    ...(recovery ? { onErrorDeployment: recovery } : {}) } };
}

for (const type of ['SpecificDeployment', 'LastSuccessful']) {
  test(`network failure redeploys ${type} and retains omitted resources`, async t => {
    const { request, store } = await fixture(t);
    const target = deployment.replace('retained-failure', 'stable');
    const option = type === 'LastSuccessful' ? { type } : { type, deploymentName: 'stable' };
    const rule = group + '/providers/Microsoft.Network/networkSecurityGroups/web';
    const version = async () => (await request('GET', rule)).body.tags.version;
    for (const name of ['stable', 'latest']) {
      const result = await request('PUT', target.replace('stable', name), release([network('web', name)]));
      assert.equal(result.body.properties.provisioningState, 'Succeeded');
    }
    assert.equal(await version(), 'latest');
    const bad = release([network('web', 'broken'), network('extra', 'retained'), network('bad', 'error', '1900-01-01')], option);
    const result = await request('PUT', deployment, bad);
    assert.equal(result.body.properties?.provisioningState, 'Accepted', JSON.stringify(result.body));
    const wanted = type === 'LastSuccessful' ? 'latest' : 'stable';
    const saved = (await request('GET', deployment)).body.properties;
    assert.equal(saved.provisioningState, 'Failed');
    assert.equal(saved.onErrorDeployment.type, type);
    assert.equal(saved.onErrorDeployment.provisioningState, 'Succeeded');
    assert.ok(saved.onErrorDeployment.deploymentName.startsWith(wanted));
    assert.equal(await version(), wanted);
    assert.equal((await request('GET', rule.replace('/web', '/extra'))).status, 200);
    assert.equal(store.resources.size, 2);
  });
}

test('recovery never selects another group, a deleted target or an older fallback', async t => {
  const { request, store } = await fixture(t);
  const stable = deployment.replace('retained-failure', 'stable');
  const baseline = release([network('web', 'stable')]);
  const candidate = release([network('extra', 'candidate')], { type: 'SpecificDeployment', deploymentName: 'stable' });
  store.putResourceGroup(subscriptionId, 'other', { location: 'westus2' });
  assert.equal((await request('PUT', stable.replace(groupName, 'other'), baseline)).status, 201);
  assert.equal((await request('PUT', deployment, candidate)).status, 501);
  assert.equal((await request('PUT', stable, baseline)).status, 201);
  const newer = deployment.replace('retained-failure', 'newer');
  assert.equal((await request('PUT', newer, release([]))).status, 201);
  const automatic = release([network('extra', 'candidate')], { type: 'LastSuccessful' });
  assert.equal((await request('PUT', deployment, automatic)).status, 501);
  assert.equal((await request('PUT', stable, candidate)).status, 501);
  store.deleteDeployment({ subscriptionId, resourceGroupName: groupName, deploymentName: 'stable' });
  assert.equal((await request('PUT', deployment, candidate)).status, 501);
  assert.equal(store.listResources(subscriptionId, groupName).length, 1);
  assert.equal(store.listResources(subscriptionId, 'other')[0].tags.version, 'stable');
});

test('invalid rule priority rejects the whole template before recovery or any sibling write', async t => {
  const { request, store } = await fixture(t);
  const rule = priority => ({ name: 'one', properties: { access: 'Allow', priority, direction: 'Inbound',
    protocol: 'Tcp', sourceAddressPrefix: '10.81.0.0/16', destinationAddressPrefix: '*',
    sourcePortRange: '*', destinationPortRange: '8443' } });
  const web = version => ({ ...network('web', version), properties: { securityRules: [rule(201)] } });
  for (const name of ['stable', 'latest']) {
    assert.equal((await request('PUT', deployment.replace('retained-failure', name), release([web(name)]))).status, 201);
  }
  const bad = { ...network('bad', 'error'), properties: { securityRules: [rule(99)] } };
  const response = await request('PUT', deployment, release([web('broken'), network('extra', 'retained'), bad],
    { type: 'SpecificDeployment', deploymentName: 'stable' }));
  assert.equal(response.status, 400);
  assert.equal(response.body.error.code, 'InvalidTemplateDeployment');
  assert.equal(response.body.error.details[0].code, 'SecurityRuleInvalidPriority');
  assert.equal(store.deployments.size, 2);
  assert.equal(store.resources.size, 1);
  assert.equal(store.listResources(subscriptionId, groupName)[0].tags.version, 'latest');
});

for (const type of ['SpecificDeployment', 'LastSuccessful']) {
  test('failed output lookup after two writes recovers via ' + type, async t => {
    const { request } = await fixture(t);
    function observed(name, version) {
      const resource = network(name, version);
      resource.properties.securityRules.push({ name: 'one', properties: {
        access: 'Allow', destinationAddressPrefix: '*', destinationPortRange: '8443', direction: 'Inbound',
        priority: 201, protocol: 'Tcp', sourceAddressPrefix: '10.81.0.0/16', sourcePortRange: '*',
      } });
      return resource;
    }
    const history = name => deployment.replace('retained-failure', name);
    const resource = name => group + '/providers/Microsoft.Network/networkSecurityGroups/' + name;
    for (const name of ['stable', 'latest']) {
      const result = await request('PUT', history(name), release([observed('web', name)]));
      assert.equal(result.body.properties.provisioningState, 'Succeeded');
    }
    const option = type === 'LastSuccessful' ? { type } : { type, deploymentName: 'stable' };
    const body = release([observed('web', 'broken'), observed('extra', 'retained')], option);
    const output = { type: 'string', value: "[reference(resourceId('Microsoft.Network/networkSecurityGroups', 'bad'), '2023-09-01').provisioningState]" };
    body.properties.template.outputs = { missing: { ...output, value: "[listKeys('x','y')]" } };
    assert.equal((await request('PUT', deployment, body)).status, 501);
    assert.equal((await request('GET', resource('extra'))).status, 404);
    body.properties.template.outputs.missing = output;
    const result = await request('PUT', deployment, body);
    assert.equal(result.status, 201, JSON.stringify(result.body));
    const saved = (await request('GET', deployment)).body.properties;
    assert.equal(saved.provisioningState, 'Failed');
    assert.equal(saved.error.code, 'DeploymentFailed');
    const receipt = saved.onErrorDeployment;
    const wanted = type === 'LastSuccessful' ? 'latest' : 'stable';
    assert.equal(receipt.type, type);
    assert.equal(receipt.provisioningState, 'Succeeded');
    assert.ok(receipt.deploymentName.startsWith(wanted));
    assert.match(receipt.deploymentName, /[0-9]{8}T[0-9]{6}Z$/);
    assert.equal((await request('GET', history(receipt.deploymentName))).body.properties.provisioningState, 'Succeeded');
    assert.equal((await request('GET', resource('web'))).body.tags.version, wanted);
    assert.equal((await request('GET', resource('extra'))).body.tags.version, 'retained');
    assert.equal((await request('GET', resource('bad'))).status, 404);
    const operations = (await request('GET', deployment + '/operations')).body.value;
    assert.deepEqual(Object.fromEntries(operations.map(({ properties: p }) =>
      [p.targetResource.resourceName, p.provisioningState])), { bad: 'Failed', web: 'Succeeded', extra: 'Succeeded' });
  });
}

test('cancellation before the first write leaves recovery and subsequent deployments independent', async t => {
  const { request, store } = await fixture(t, 400);
  const resource = { type: 'Microsoft.Network/networkSecurityGroups', name: 'demo', location: 'westus2',
    apiVersion: '2023-09-01', properties: {} };
  const properties = { template: { resources: [resource] }, mode: 'Incremental' };
  const running = request('PUT', deployment, { properties: { ...properties, onErrorDeployment: { type: 'LastSuccessful' } } });
  for (let i = 0; i < 20 && (await request('GET', deployment)).status === 404; i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal((await request('GET', deployment)).body.properties.provisioningState, 'Running');
  assert.equal((await request('PUT', deployment, { properties })).status, 409);
  assert.equal((await request('DELETE', deployment)).status, 409);
  assert.equal((await request('POST', deployment + '/cancel')).status, 204);
  assert.equal((await running).body.error.code, 'DeploymentCanceled');
  assert.equal((await request('GET', deployment)).body.properties.provisioningState, 'Canceled');
  assert.deepEqual((await request('GET', deployment + '/operations')).body.value, []);
  assert.equal(store.resources.size, 0);
  assert.equal((await request('POST', deployment + '/cancel')).status, 409);
  assert.equal((await request('PUT', deployment, { properties })).body.properties.provisioningState, 'Succeeded');
  assert.equal(store.resources.size, 1);
});

test('queued writes do not cross a resource group lifetime', async t => {
  const { request, store } = await fixture(t, 300);
  const pending = request('PUT', deployment, { properties: { mode: 'Incremental', template: { resources: [] } } });
  for (let i = 0; i < 20 && (await request('GET', deployment)).status === 404; i++) await new Promise(resolve => setTimeout(resolve, 5));
  const collection = deployment.slice(0, deployment.lastIndexOf('/'));
  assert.equal((await request('GET', collection)).body.value[0].properties.provisioningState, 'Running');
  store.deleteResourceGroup(subscriptionId, groupName);
  store.putResourceGroup(subscriptionId, groupName, { location: 'westus2' });
  assert.equal((await pending).body.error.code, 'DeploymentCanceled');
  assert.equal((await request('GET', deployment)).status, 404);
});

test('cancel distinguishes completed and absent group deployments without changing history', async t => {
  const { request } = await fixture(t);
  const cancel = () => request('POST', deployment + '/cancel');
  const body = { properties: { mode: 'Incremental', template: { resources: [] } } };
  assert.equal((await request('PUT', deployment, body)).status, 201);
  const before = await request('GET', deployment);
  assert.equal(before.body.properties.provisioningState, 'Succeeded');
  const rejected = await cancel();
  assert.equal(rejected.status, 409);
  assert.equal(rejected.body.error.code, 'DeploymentCannotBeCancelled');
  assert.deepEqual(await request('GET', deployment), before);
  assert.equal((await request('DELETE', deployment)).status, 202);
  const missing = await cancel();
  assert.equal(missing.status, 404);
  assert.equal(missing.body.error.code, 'DeploymentNotFound');
});

test('replacing group deployment history returns 200 until the record is deleted', async t => {
  const { request } = await fixture(t);
  const put = (path, value) => request('PUT', path, { properties: { mode: 'Incremental',
    template: { resources: [], outputs: { answer: { type: 'string', value } } } } });
  assert.equal((await put(deployment, 'before')).status, 201);
  const replacement = await put(deployment.replace('retained-failure', 'Retained-Failure'), 'after');
  assert.equal(replacement.status, 200);
  assert.equal(replacement.body.properties.outputs.answer.value, 'after');
  assert.equal((await request('GET', deployment)).body.properties.outputs.answer.value, 'after');
  assert.equal((await request('DELETE', deployment)).status, 202);
  assert.equal((await put(deployment, 'new')).status, 201);
});

test('deployment export returns only the original template at both scopes after restore', async () => {
  const store = new ResourceStore();
  store.putResourceGroup(subscriptionId, groupName, { location: 'westus2' });
  const send = createReplayTransport({ store });
  const request = (method, path, body) => send(method, path + '?api-version=2025-04-01', body);
  const template = { metadata: { globalstack: 'literal' }, parameters: { key: { type: 'secureString' } }, resources: [],
    outputs: { answer: { type: 'string', value: "[concat('raw','expression')]" } } };
  for (const scope of [group, `/subscriptions/${subscriptionId}`]) {
    const list = scope + '/providers/Microsoft.Resources/deployments', id = list + '/example';
    const put = await request('PUT', id, { location: 'westus2', properties: { template, parameters: { key: { value: 'private' } } } });
    assert.equal(put.status, 201);
    restoreState(store, JSON.stringify(serializeState(store)));
    const result = await request('POST', id + '/exportTemplate');
    assert.equal(result.status, 200);
    assert.deepEqual(result.body, { template });
    assert.equal((await send('POST', id + '/exportTemplate')).status, (await send('GET', id)).status);
    for (const response of [put, await request('GET', id), await request('GET', list), await request('GET', id + '/operations')]) {
      assert.doesNotMatch(JSON.stringify(response.body), /"template"|"templateJson"|concat|private/);
    }
    const raw = '{"resources":[]}';
    assert.equal((await request('PUT', list + '/string', { location: 'westus2', properties: { template: raw } })).status, 201);
    assert.deepEqual((await request('POST', list + '/string/exportTemplate')).body, { template: raw });
    assert.equal((await request('POST', list + '/missing/exportTemplate')).status, 404);
  }
  store.putDeployment({ subscriptionId, resourceGroupName: groupName, deploymentName: 'retained-failure', body: { properties: {} } });
  assert.equal((await request('POST', deployment + '/exportTemplate')).status, 404);
  assert.equal((await request('POST', deployment.replace(groupName, 'missing') + '/exportTemplate')).status, 404);
});
