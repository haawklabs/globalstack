import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ResourceStore } from '../../core/src/resource-store.mjs';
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

test('polling a completed PostgreSQL create leaves a replacement server alone', async () => {
  const send = createReplayTransport({ postgresRegions: { eastus: { requiresStorageSize: true } } });
  const servers = base + 'Microsoft.DBforPostgreSQL/flexibleServers';
  const path = servers + '/pg-alt?api-version=2024-08-01';
  const properties = { version: '16', authConfig: { activeDirectoryAuth: 'Enabled', passwordAuth: 'Disabled' } };
  const create = async storage => {
    const put = await send('PUT', path, { location, sku: { name: 'Standard_B1ms', tier: 'Burstable' }, properties: { ...properties, storage } });
    assert.equal(put.status, 202);
    return operationPath(put.headers['azure-asyncoperation']);
  };
  await send('PUT', `/subscriptions/${subscriptionId}/resourceGroups/variation?api-version=2022-09-01`, { location });
  const first = await create({ storageSizeGB: 32 });
  assert.equal((await send('GET', first)).body.status, 'Succeeded');
  await send('DELETE', path);
  const second = await create();
  assert.equal((await send('GET', first)).body.status, 'Succeeded');
  assert.equal((await send('GET', second)).body.status, 'Failed');
  assert.equal((await send('GET', servers + '?api-version=2024-08-01')).body.value[0].properties.provisioningState, 'Failed');
});

test('replay only accepts request paths and same-origin operation links', async () => {
  const send = createReplayTransport();
  for (const target of ['https://example.invalid/resource', '//example.invalid/resource', '/bad\npath']) {
    await assert.rejects(send('GET', target), /Expected an ARM request path/);
  }
  assert.throws(() => operationPath('https://example.invalid/poll'), /Unexpected ARM operation origin/);
  assert.equal(operationPath('/poll?id=1'), '/poll?id=1');
});

const lb = base + 'Microsoft.Network/loadBalancers/front';
const pools = lb + '/backendAddressPools';
const pool = pools + '/web';
const apiVersion = '2023-09-01';
const version = '?api-version=' + apiVersion;
const location = 'eastus';

async function poolFixture(store, onResourceDelete) {
  const send = createReplayTransport({ store, onResourceDelete });
  await send('PUT', '/subscriptions/' + subscriptionId + '/resourceGroups/variation?api-version=2022-09-01', { location });
  return send;
}

test('backend pools share the balancer collection and respect rule references', async () => {
  const send = await poolFixture();
  const read = () => send('GET', pool + version);
  assert.equal((await read()).body.error.code, 'ResourceNotFound');
  await send('PUT', lb + version, { location, properties: { backendAddressPools: [{ name: 'other', etag: 'abc' }] } });
  assert.equal((await read()).status, 404);
  const other = pools + '/other' + version;
  const unchanged = await send('PUT', other, (await send('GET', other)).body);
  assert.equal(unchanged.body.properties.provisioningState, 'Succeeded');
  assert.equal(unchanged.headers['retry-after'], undefined);
  assert.equal((await send('GET', other)).body.etag, 'abc');
  const invalid = { toString: 1 };
  assert.equal((await send('PUT', pool + version, { name: invalid })).status, 400);
  const outboundRules = [{ properties: { backendAddressPool: { id: invalid } } }];
  assert.equal((await send('PUT', lb + version, { location, properties: { outboundRules } })).status, 400);
  const put = await send('PUT', pool + version, { properties: {} });
  assert.equal(put.status, 201);
  assert.equal((await send('GET', operationPath(put.headers['azure-asyncoperation']))).body.status, 'Succeeded');
  assert.equal((await send('PUT', pools + '/WEB' + version, { properties: { drainPeriodInSeconds: 30 } })).status, 200);
  const web = (await read()).body;
  assert.equal(web.id, pool);
  assert.equal(web.properties.drainPeriodInSeconds, 30);
  const list = (await send('GET', pools + version)).body.value;
  assert.deepEqual(list.map(item => item.name), ['other', 'web']);
  assert.deepEqual((await send('GET', lb + version)).body.properties.backendAddressPools, list);
  const properties = {
    frontendIPConfigurations: [{ name: 'front', properties: { subnet: { id: base + 'Microsoft.Network/virtualNetworks/net/subnets/app' } } }],
    backendAddressPools: [web],
    inboundNatRules: [{ name: 'ssh' }, { name: invalid }],
    inboundNatPools: [{ name: 'ports' }],
    probes: [{ name: 'tcp', properties: { protocol: 'Tcp', port: 80 } }],
  };
  const write = properties => send('PUT', lb + version, { location, properties });
  const saved = (await write(properties)).body.properties;
  const frontendIPConfiguration = { id: saved.frontendIPConfigurations[0].id };
  assert.equal(frontendIPConfiguration.id, lb + '/frontendIPConfigurations/front');
  assert.equal(saved.probes[0].id, lb + '/probes/tcp');
  assert.equal(saved.inboundNatRules[0].id, lb + '/inboundNatRules/ssh');
  assert.equal(saved.inboundNatRules[1].id, undefined);
  assert.equal(saved.inboundNatPools[0].id, lb + '/inboundNatPools/ports');
  const backendAddressPool = { id: pool.toUpperCase() };
  const loadBalancingRules = [{ name: 'http', properties: { backendAddressPool, protocol: 'Tcp', frontendPort: 80,
    backendPort: 80, frontendIPConfiguration, probe: { id: saved.probes[0].id } } }];
  for (const rules of [{ loadBalancingRules }, { outboundRules: [{ name: 'out', properties: { backendAddressPool } }] }]) {
    const updated = await write({ ...properties, ...rules });
    assert.equal(updated.status, 200);
    for (const [key, [rule]] of Object.entries(rules)) {
      assert.equal(updated.body.properties[key][0].id, lb + '/' + key + '/' + rule.name);
    }
    assert.equal((await send('DELETE', pool + version)).body.error.code, 'BackendAddressPoolInUse');
    assert.equal((await write({ ...properties, ...rules, backendAddressPools: [] })).body.error.code, 'BackendAddressPoolInUse');
    assert.deepEqual((await read()).body, web);
  }
  await write({ backendAddressPools: [web] });
  const removed = await send('DELETE', pool + version);
  assert.equal(removed.status, 202);
  assert.ok(removed.headers.location);
  assert.deepEqual((await send('GET', pools + version)).body.value, []);
  assert.equal((await send('DELETE', pool + version)).status, 204);
  assert.equal((await send('GET', lb + '/probes/tcp' + version)).status, 501);
});

test('load balancer collections must be arrays', async () => {
  const send = await poolFixture();
  const empty = await send('PUT', lb + version, { location, properties: { frontendIPConfigurations: null } });
  assert.equal(empty.status, 201);
  assert.deepEqual(empty.body.properties.frontendIPConfigurations, []);
  for (const key of ['frontendIPConfigurations', 'backendAddressPools', 'probes', 'loadBalancingRules',
    'outboundRules', 'inboundNatRules', 'inboundNatPools']) {
    for (const value of key === 'frontendIPConfigurations' ? [{}, false] : [{}, null]) {
      assert.equal((await send('PUT', lb + version, { location, properties: { [key]: value } })).status, 400, key);
    }
  }
});

test('a pool saved with only a name retains rule protection and accepts an unchanged PUT', async () => {
  const store = new ResourceStore();
  const send = await poolFixture(store);
  await send('PUT', lb + version, { location, properties: {
    backendAddressPools: [{ name: 'web' }],
    outboundRules: [{ name: 'out', properties: { backendAddressPool: { id: pool } } }],
  } });
  store.resources.get(lb.toLowerCase()).properties.backendAddressPools[0] = { name: 'web' };
  assert.equal((await send('DELETE', pool + version)).body.error.code, 'BackendAddressPoolInUse');
  const unchanged = await send('PUT', pool + version, (await send('GET', pool + version)).body);
  assert.equal(unchanged.body.properties.provisioningState, 'Succeeded');
  assert.equal(unchanged.headers['retry-after'], undefined);
  assert.equal((await send('GET', pool + version)).body.id, pool);
});

test('templates update a pool and protect it while a rule references it', async () => {
  const send = await poolFixture();
  const type = 'Microsoft.Network/loadBalancers';
  const deployment = base + 'Microsoft.Resources/deployments/net?api-version=2022-09-01';
  const deploy = resources => send('PUT', deployment, { properties: {
    mode: 'Incremental', template: { $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#',
      contentVersion: '1.0.0.0', resources } } });
  const frontendIPConfigurations = [{ name: 'front', properties: { subnet: { id: base + 'Microsoft.Network/virtualNetworks/net/subnets/app' } } }];
  const parent = { type, name: 'front', apiVersion, location, properties: { frontendIPConfigurations } };
  const child = { type: type + '/backendAddressPools', name: 'front/web', apiVersion };
  const created = await deploy([parent, { ...child, dependsOn: [lb], properties: {} }]);
  assert.equal(created.body.properties.provisioningState, 'Succeeded');
  const id = (await send('GET', lb + version)).body.properties.frontendIPConfigurations[0].id;
  assert.equal(id, lb + '/frontendIPConfigurations/front');
  await deploy([{ ...child, properties: { drainPeriodInSeconds: 30 } }]);
  const web = (await send('GET', pool + version)).body;
  assert.equal(web.id, pool);
  assert.equal(web.properties.drainPeriodInSeconds, 30);
  const loadBalancingRules = [{ name: 'http', properties: { protocol: 'Tcp', frontendPort: 80, backendPort: 80,
    frontendIPConfiguration: { id }, backendAddressPool: { id: web.id }, probe: { id: lb + '/probes/tcp' } } }];
  const probes = [{ name: 'tcp', properties: { protocol: 'Tcp', port: 80 } }];
  const properties = { frontendIPConfigurations, probes, loadBalancingRules };
  const updated = await deploy([{ ...parent, properties: { ...properties, backendAddressPools: [web] } }]);
  assert.equal(updated.body.properties.provisioningState, 'Succeeded');
  await deploy([{ ...parent, properties }]);
  const rejected = await send('GET', deployment);
  assert.equal(rejected.body.properties.error.details[0].code, 'BackendAddressPoolInUse');
  assert.deepEqual((await send('GET', pool + version)).body, web);
  await deploy([parent]);
  assert.equal((await send('GET', pool + version)).status, 404);
});

test('UDP rules accept an omitted probe and reject a missing reference', async () => {
  let deleted;
  const send = await poolFixture(undefined, event => { deleted = event.resourceType; });
  const path = lb + '/loadBalancingRules/syslog' + version;
  const properties = { protocol: 'Udp', frontendPort: 514, backendPort: 514,
    frontendIPConfiguration: { id: lb + '/frontendIPConfigurations/f' }, backendAddressPool: { id: pools + '/b' } };
  const put = (loadBalancingRules, probes = []) => send('PUT', lb + version, { location, properties: { loadBalancingRules, probes,
    frontendIPConfigurations: [{ name: 'f', properties: { subnet: { id: base + 'Microsoft.Network/virtualNetworks/net/subnets/app' } } }],
    backendAddressPools: [{ name: 'b' }] } });
  const probe = name => ({ name, properties: { protocol: 'Tcp', port: 514 } });
  const probed = { name: 'syslog', properties: { ...properties, probe: { id: lb + '/probes/health' } } };
  assert.equal((await put([probed], [probe('health')])).status, 201);
  assert.equal((await put([], [probe('health')])).status, 200);
  const created = await send('PUT', path, { properties });
  assert.equal(created.status, 201);
  assert.equal(created.body.properties.provisioningState, 'Updating');
  const saved = (await send('GET', lb + version)).body.properties.loadBalancingRules;
  assert.equal(saved[0].properties.frontendPort, 514);
  assert.equal(saved[0].properties.provisioningState, 'Succeeded');
  const malformed = { properties: { ...properties, backendAddressPools: {} } };
  assert.equal((await send('PUT', path, malformed)).body.error.code, 'InvalidRequestFormat');
  const bad = { name: 'syslog', properties: { ...properties, probe: { id: lb + '/probes/missing' } } };
  assert.equal((await send('PUT', path, bad)).status, 400);
  assert.equal((await put([bad])).status, 400);
  assert.deepEqual((await send('GET', path)).body, saved[0]);
  assert.equal((await put([{ name: 'syslog', properties }])).status, 200);
  assert.equal((await send('DELETE', path)).status, 202);
  assert.equal(deleted, 'Microsoft.Network/loadBalancers/loadBalancingRules');
  assert.deepEqual((await send('GET', lb + version)).body.properties.loadBalancingRules, []);
  for (const names of [['syslog', 'Syslog'], [' ', ' ']]) {
    assert.equal((await put(names.map(name => ({ name, properties })))).body.error.code, 'InvalidRequestFormat');
  }
  const { backendAddressPool, ...listed } = { ...properties, backendAddressPools: [{ id: pools + '/b' }] };
  assert.equal((await send('PUT', path, { properties: { ...listed, backendAddressPools: [] } })).status, 400);
  assert.equal((await send('PUT', path, { properties: listed })).status, 201);
  assert.equal((await put([{ name: 'syslog', properties: listed }])).status, 200);
});
