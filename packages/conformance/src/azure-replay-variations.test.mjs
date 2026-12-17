import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createReplayTransport, operationPath } from './arm-replay-transport.mjs';
import { expandDeploymentTemplate } from '../../azure-control-plane/src/server-support.mjs';
import { replayRequest } from './azure-request-replay.mjs';

const subscriptionId = '00000000-0000-0000-0000-000000000000';
const base = `/subscriptions/${subscriptionId}/resourceGroups/variation/providers/`;
const request = (resourceType, path, body) => ({
  resourceType, request: { method: 'PUT', path: base + path, body },
});

test('type-qualified dependencies are resolved before a dependent declared first', () => {
  const apiVersion = '2023-09-01';
  const ip = { type: 'Microsoft.Network/publicIPAddresses', name: 'pip', location: 'eastus', apiVersion };
  const lb = { type: 'Microsoft.Network/loadBalancers', name: 'front', location: 'eastus', apiVersion,
    dependsOn: ['microsoft.network/publicIPAddresses/PIP'] };
  const expand = resources => expandDeploymentTemplate({ template: { resources }, subscriptionId,
    resourceGroupName: 'variation', resourceGroupLocation: 'eastus' }).operations;
  assert.deepEqual(expand([lb, ip]).map(r => r.providerRoute.typePath), ['publicIPAddresses/pip', 'loadBalancers/front']);
  assert.equal(expand([lb, { ...ip, dependsOn: ['Microsoft.Network/loadBalancers/front'] }])[0].code, 'InvalidTemplate');
});

test('subscription and parent state change the answer to an otherwise identical request', async () => {
  const item = request('Microsoft.Network/dnsZones/A',
    'Microsoft.Network/dnsZones/demo.example/A/edge?api-version=1999-04-30', { properties: {} });
  assert.equal((await replayRequest(item, 'unavailable-subscription')).errorCode, 'SubscriptionNotFound');
  const available = await replayRequest(item);
  assert.equal(available.errorCode, 'ParentResourceNotFound');
  assert.match(available.message, /Microsoft.Network\/dnszones\/demo\.example/);
});

test('an alternate version catalogue applies to unseen requests and is isolated per server', async () => {
  const item = request('Microsoft.Network/virtualNetworks',
    'Microsoft.Network/virtualNetworks/vnet-alternate?api-version=2011-03-01', { location: 'eastus', properties: {} });
  const catalog = { 'microsoft.network/virtualnetworks': { apiVersions: ['2008-09-02', '2012-10-28'], locations: ['eastus'] } };
  const custom = await replayRequest(item, 'default', catalog);
  assert.match(custom.message, /2011-03-01.*2008-09-02, 2012-10-28/);
  const standard = await replayRequest(item);
  assert.equal(standard.errorCode, 'NoRegisteredProviderFound');
  assert.doesNotMatch(standard.message, /2008-09-02/);
});

test('PostgreSQL region controls distinguish initial rejection from deferred failure', async () => {
  const item = request('Microsoft.DBforPostgreSQL/flexibleServers',
    'Microsoft.DBforPostgreSQL/flexibleServers/pg-alt?api-version=2023-06-01-preview', {
      location: 'eastus', sku: { name: 'Standard_B1ms', tier: 'Burstable' },
      properties: { version: '16', administratorLogin: 'testlogin', administratorLoginPassword: 'tiny' },
    });
  const call = region => replayRequest(item, 'default', null, { eastus: region });
  assert.equal((await call({ versions: [] })).errorCode, 'ParameterOutOfRange');
  const accepted = await call({ requiresStorageSize: true });
  assert.equal(accepted.status, 202);
  assert.equal(accepted.operation.status, 'Failed');
  assert.equal(accepted.operation.error.details[0].code, 'UpsertServerManagementOperationUnsupportedStorageSize');
  item.request.body.properties.storage = { storageSizeGB: 32 };
  assert.equal((await call({ requiresStorageSize: true })).errorCode, 'InvalidParameterValue');
});

test('replay only accepts request paths and same-origin operation links', async () => {
  const send = createReplayTransport();
  for (const target of ['https://example.invalid/resource', '//example.invalid/resource', '/bad\npath']) {
    await assert.rejects(send('GET', target), /Expected an ARM request path/);
  }
  assert.throws(() => operationPath('https://example.invalid/poll'), /Unexpected ARM operation origin/);
  assert.equal(operationPath('/poll?id=1'), '/poll?id=1');
});
