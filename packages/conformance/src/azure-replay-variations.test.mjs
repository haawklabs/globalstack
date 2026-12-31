import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { createReplayTransport, operationPath } from './arm-replay-transport.mjs';
import { expandDeploymentTemplate } from '../../azure-control-plane/src/server-support.mjs';
import { replayRequest } from './azure-request-replay.mjs';

const subscriptionId = '00000000-0000-0000-0000-000000000000';
const base = `/subscriptions/${subscriptionId}/resourceGroups/variation/providers/`;
const patchedFlags = ['allowSharedKeyAccess', 'allowBlobPublicAccess', 'supportsHttpsTrafficOnly', 'defaultToOAuthAuthentication', 'allowCrossTenantReplication'];
const storageFlags = [...patchedFlags, 'isHnsEnabled', 'isNfsV3Enabled', 'isSftpEnabled', 'isLocalUserEnabled', 'enableExtendedGroups', 'allowCrossTenantDelegationSas'];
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
  const deploy = (resources, outputs) => send('PUT', deployment, { properties: {
    mode: 'Incremental', template: { $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#',
      contentVersion: '1.0.0.0', resources, outputs } } });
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
  const table = { type: 'Microsoft.Network/routeTables', name: 'rt', apiVersion, location,
    tags: { pool: "[reference(resourceId('Microsoft.Network/loadBalancers/backendAddressPools', 'front', 'WEB'), '2023-09-01', 'Full').name]" },
    properties: { routes: [{ name: 'default', properties: { addressPrefix: '0.0.0.0/0', nextHopType: 'Internet' } }] } };
  const read = await deploy([table], {
    frontend: { type: 'string', value: `[reference('${id}', '${apiVersion}', 'Full').id]` },
    port: { type: 'int', value: `[reference('${lb}/probes/tcp', '${apiVersion}').port]` },
    rule: { type: 'int', value: `[reference('${lb}/loadBalancingRules/http', '${apiVersion}').backendPort]` },
    route: { type: 'string', value: "[reference(resourceId('Microsoft.Network/routeTables/routes', 'rt', 'default'), '2023-09-01').nextHopType]" },
  });
  assert.equal(read.body.properties.provisioningState, 'Succeeded', JSON.stringify(read.body));
  assert.equal((await send('GET', base + table.type + '/rt' + version)).body.tags.pool, 'web');
  const { frontend, port, rule, route } = read.body.properties.outputs;
  assert.deepEqual([frontend.value, port.value, rule.value, route.value], [id, 80, 80, 'Internet']);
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

test('a template reads the updated child of a resource it writes', async () => {
  const send = await poolFixture(new ResourceStore());
  const path = `/subscriptions/${lb.split('/')[2]}/resourceGroups/${lb.split('/')[4]}/providers/Microsoft.Resources/deployments/routes?api-version=2022-09-01`;
  const table = (name, nextHopType, extra = {}, more = {}) => ({ type: 'Microsoft.Network/routeTables', name, apiVersion: '2023-09-01', location, ...more,
    properties: { routes: [{ name: 'default', properties: { addressPrefix: '0.0.0.0/0', nextHopType, ...extra } }] } });
  const deploy = async resources => (await send('PUT', path, { properties: { mode: 'Incremental', template: {
    $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#', contentVersion: '1.0.0.0', resources } } })).body;
  assert.equal((await deploy([table('first', 'VirtualAppliance', { nextHopIpAddress: '10.0.0.4' })])).properties.provisioningState, 'Succeeded');
  const result = await deploy([table('first', 'Internet'),
    table('second', "[reference(resourceId('Microsoft.Network/routeTables/routes', 'first', 'default'), '2023-09-01').nextHopType]", {},
      { dependsOn: ["[resourceId('Microsoft.Network/routeTables', 'first')]"] })]);
  assert.equal(result.properties?.provisioningState, 'Succeeded', JSON.stringify(result));
  assert.equal((await send('GET', base + 'Microsoft.Network/routeTables/second' + version)).body.properties.routes[0].properties.nextHopType, 'Internet');
  assert.equal((await deploy([table('first', 'VirtualAppliance', { nextHopIpAddress: '10.0.0.4' })])).properties.provisioningState, 'Succeeded');
  const own = await deploy([{ type: 'Microsoft.Network/routeTables/routes', name: 'first/default', apiVersion: '2023-09-01', properties: { addressPrefix: '0.0.0.0/0', nextHopType: 'Internet' } },
    table('fourth', "[reference(resourceId('Microsoft.Network/routeTables/routes', 'first', 'default'), '2023-09-01').nextHopType]", {},
      { dependsOn: ["[resourceId('Microsoft.Network/routeTables/routes', 'first', 'default')]"] })]);
  assert.equal(own.properties?.provisioningState, 'Succeeded', JSON.stringify(own));
  // A nested deployment that waits for a value can still change the child.
  assert.equal((await deploy([table('first', 'VirtualAppliance', { nextHopIpAddress: '10.0.0.4' })])).properties.provisioningState, 'Succeeded');
  const nested = await deploy([table('seed', 'Internet'),
    { type: 'Microsoft.Resources/deployments', name: 'inner', apiVersion: '2022-09-01', dependsOn: ["[resourceId('Microsoft.Network/routeTables', 'seed')]"],
      properties: { mode: 'Incremental', expressionEvaluationOptions: { scope: 'inner' },
        parameters: { place: { value: "[reference(resourceId('Microsoft.Network/routeTables', 'seed'), '2023-09-01', 'Full').location]" } },
        template: { $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#', contentVersion: '1.0.0.0',
          parameters: { place: { type: 'string' } }, resources: [{ ...table('first', 'Internet'), location: "[parameters('place')]" }] } } },
    table('fifth', "[reference(resourceId('Microsoft.Network/routeTables/routes', 'first', 'default'), '2023-09-01').nextHopType]", {},
      { dependsOn: ["[resourceId('Microsoft.Resources/deployments', 'inner')]"] })]);
  assert.equal(nested.properties?.provisioningState, 'Succeeded', JSON.stringify(nested));
  const scope = lb.split('/resourceGroups/')[0] + '/providers/Microsoft.Authorization/';
  assert.equal((await deploy([table('first', 'None')])).properties.provisioningState, 'Succeeded');
  await send('PUT', scope + 'policyDefinitions/hops?api-version=2023-04-01', { properties: { mode: 'All',
    policyRule: { if: { field: 'tags[hop]', equals: 'None' }, then: { effect: 'deny' } } } });
  assert.equal((await send('PUT', scope + 'policyAssignments/hops?api-version=2023-04-01', { properties: { policyDefinitionId: scope + 'policyDefinitions/hops' } })).status, 201);
  const tagged = await deploy([table('first', 'Internet'), table('third', 'Internet', {}, { dependsOn: ["[resourceId('Microsoft.Network/routeTables', 'first')]"],
    tags: { hop: "[reference(resourceId('Microsoft.Network/routeTables/routes', 'first', 'default'), '2023-09-01').nextHopType]" } })]);
  assert.equal(tagged.properties?.provisioningState, 'Succeeded', JSON.stringify(tagged));
});

test('network tag updates preserve children and reject mixed or malformed patches', async () => {
  const store = new ResourceStore();
  const send = await poolFixture(store);
  const net = base + 'Microsoft.Network/virtualNetworks/net';
  const addressSpace = { addressPrefixes: ['10.0.0.0/16'] };
  const subnets = [{ name: 'app', properties: { addressPrefix: '10.0.0.0/24' } }];
  for (const [id, properties, sku] of [
    [net, { addressSpace, subnets }],
    [lb, { backendAddressPools: [{ name: 'web' }] }],
    [base + 'Microsoft.Network/natGateways/out', { idleTimeoutInMinutes: 8 }, { name: 'Standard' }],
    [base + 'Microsoft.Network/publicIPAddresses/out', { publicIPAllocationMethod: 'Static' }, { name: 'Standard' }],
    [base + 'Microsoft.Network/networkInterfaces/nic', { ipConfigurations: [{ name: 'ip', properties: { subnet: { id: net + '/subnets/app' } } }] }],
  ]) {
    const path = id + version;
    const created = await send('PUT', path, { location, properties, sku, tags: { old: 'yes' } });
    assert.ok(created.status < 300, JSON.stringify(created.body));
    await send('GET', path);
    const original = (await send('GET', path)).body;
    const before = structuredClone(store.resources.get(id.toLowerCase()));
    for (const body of [{}, { tags: [] }, { tags: { bad: 1 } }, { tags: {}, properties: {} }]) {
      assert.equal((await send('PATCH', path, body)).status, 400);
    }
    assert.deepEqual(store.resources.get(id.toLowerCase()), before);
    const tags = { team: 'ops' };
    const result = await send('PATCH', path, { tags });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.deepEqual(result.body.tags, tags);
    const after = (await send('GET', path)).body;
    assert.deepEqual(after.properties, original.properties);
    assert.deepEqual(after.tags, tags);
    const cleared = await send('PATCH', path, { tags: null });
    assert.deepEqual([cleared.status, cleared.body.tags ?? {}], [200, {}]);
  }
});

test('a policy that counts subnets also judges a tag update', async () => {
  const store = new ResourceStore();
  const send = await poolFixture(store);
  const net = base + 'Microsoft.Network/virtualNetworks/net', scope = net.split('/resourceGroups/')[0] + '/providers/Microsoft.Authorization/';
  assert.ok((await send('PUT', net + version, { location, tags: { team: 'core' }, properties: { addressSpace: { addressPrefixes: ['10.0.0.0/16'] },
    subnets: [{ name: 'app', properties: { addressPrefix: '10.0.0.0/24' } }] } })).status < 300);
  await send('GET', net + version);
  await send('PUT', scope + 'policyDefinitions/subnets?api-version=2023-04-01', { properties: { mode: 'All', policyRule: {
    if: { count: { field: 'Microsoft.Network/virtualNetworks/subnets[*]' }, greater: 0 }, then: { effect: 'deny' } } } });
  assert.equal((await send('PUT', scope + 'policyAssignments/subnets?api-version=2023-04-01', { properties: { policyDefinitionId: scope + 'policyDefinitions/subnets' } })).status, 201);
  assert.equal((await send('PATCH', net + version, { tags: { team: 'ops' } })).status, 403);
  assert.deepEqual(store.resources.get(net.toLowerCase()).tags, { team: 'core' });
});

test('a tag update of a security group refuses a policy that adds a rule', async () => {
  const store = new ResourceStore(), send = await poolFixture(store);
  const nsg = base + 'Microsoft.Network/networkSecurityGroups/web', scope = nsg.split('/resourceGroups/')[0] + '/providers/Microsoft.Authorization/';
  assert.ok((await send('PUT', nsg + version, { location, tags: { team: 'core' }, properties: { securityRules: [] } })).status < 300);
  await send('GET', nsg + version);
  const value = { name: 'added', properties: { priority: 100, direction: 'Inbound', access: 'Deny', protocol: 'Tcp', sourceAddressPrefix: '*', sourcePortRange: '*', destinationAddressPrefix: '*', destinationPortRange: '22' } };
  const definition = await send('PUT', scope + 'policyDefinitions/rules?api-version=2023-04-01', { properties: { mode: 'All', policyRule: {
    if: { field: 'type', equals: 'Microsoft.Network/networkSecurityGroups' }, then: { effect: 'append', details: [{ field: 'Microsoft.Network/networkSecurityGroups/securityRules[*]', value }] } } } });
  assert.equal(definition.status, 201, JSON.stringify(definition.body));
  assert.equal((await send('PUT', scope + 'policyAssignments/rules?api-version=2023-04-01', { properties: { policyDefinitionId: scope + 'policyDefinitions/rules' } })).status, 201);
  assert.equal((await send('PATCH', nsg + version, { tags: { team: 'ops' } })).body.error?.code, 'GlobalStackPolicyEffectNotSupported');
  const stored = store.resources.get(nsg.toLowerCase());
  assert.deepEqual([stored.tags, stored.properties.securityRules], [{ team: 'core' }, []]);
});

test('subnet replacement clears omitted service endpoints and preserves private endpoints', async () => {
  const store = new ResourceStore();
  const send = await poolFixture(store);
  const net = base + 'Microsoft.Network/virtualNetworks/net';
  const child = net + '/subnets/app';
  const addressSpace = { addressPrefixes: ['10.0.0.0/16'] };
  // From this version on, a network written without a subnet list keeps its subnets.
  const put = subnets => send('PUT', net + (subnets ? version : '?api-version=2023-11-01'), { location, properties: { addressSpace, subnets } });
  const addressPrefix = '10.0.0.0/24';
  const properties = { addressPrefix, serviceEndpoints: [{ service: 'Microsoft.Sql' }] };
  const read = async () => (await send('GET', child + version)).body.properties;
  await put([{ name: 'app', properties }]);
  await put();
  assert.deepEqual((await read()).serviceEndpoints, properties.serviceEndpoints);
  // A flat entry keeps the settings it sends.
  const flat = { ...properties, defaultOutboundAccess: false, privateEndpointNetworkPolicies: 'Disabled' };
  for (let i = 0; i < 2; i++) {
    const written = await send('PUT', net + version, { location, properties: { addressSpace }, subnets: [{ name: 'app', tags: { team: 'a' }, ...flat }] });
    assert.ok(written.status < 300, JSON.stringify(written.body));
    const { provisioningState, ...kept } = await read();
    assert.deepEqual(kept, { ...flat, serviceEndpoints: kept.serviceEndpoints });
    assert.deepEqual(kept.serviceEndpoints.map(item => item.service), ['Microsoft.Sql']);
  }
  for (const prefix of [null, 'x', { toString: null }]) {
    const refused = await send('PUT', net + version, { location, properties: { addressSpace }, subnets: [{ name: 'app', properties: { addressPrefix: prefix } }] });
    assert.equal(refused.status, 400, JSON.stringify(refused.body));
    assert.deepEqual((await read()).serviceEndpoints, properties.serviceEndpoints);
  }
  const stored = store.resources.get(child.toLowerCase());
  store.change(stored, { properties: { ...stored.properties, privateEndpoints: [{ id: 'existing' }] } });
  await send('PUT', child + version, { properties: { addressPrefix, privateEndpoints: [], provisioningState: 'Failed' } });
  assert.equal((await read()).serviceEndpoints, undefined);
  assert.deepEqual((await read()).privateEndpoints, [{ id: 'existing' }]);
  assert.equal((await read()).provisioningState, 'Succeeded');
  await send('PUT', child + version, { properties });
  assert.equal((await put([{ name: 'app', properties: { addressPrefix, serviceEndpoints: null, natGateway: null } }])).status, 200);
  assert.equal(Object.hasOwn(await read(), 'serviceEndpoints'), false);
  await send('PUT', child + version, { properties: { ...properties, natGateway: null, serviceEndpoints: null } });
  assert.equal(Object.hasOwn(await read(), 'natGateway'), false);
  assert.equal(Object.hasOwn(await read(), 'serviceEndpoints'), false);
  await put([{ name: 'app', properties: { addressPrefix } }]);
  assert.equal((await read()).serviceEndpoints, undefined);
  assert.deepEqual((await read()).privateEndpoints, [{ id: 'existing' }]);
});

test('gateway certificates stay out of answers and survive a tag update and a write back', async () => {
  const store = new ResourceStore(), send = createReplayTransport({ store });
  const group = '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/edge';
  await send('PUT', group + '?api-version=2021-04-01', { location: 'eastus' });
  const id = group + '/providers/Microsoft.Network/applicationGateways/front', path = id + '?api-version=2023-09-01';
  const secret = () => ({ data: btoa(crypto.randomUUID()), password: crypto.randomUUID() });
  const site = secret(), next = secret();
  const network = group + '/providers/Microsoft.Network/virtualNetworks/net';
  await send('PUT', network + '?api-version=2023-09-01', { location: 'eastus', properties: { addressSpace: { addressPrefixes: ['10.9.0.0/16'] },
    subnets: [{ name: 'gateway', properties: { addressPrefix: '10.9.1.0/24' } }] } });
  const subnet = { id: network + '/subnets/gateway' };
  const properties = { sku: { name: 'Standard_v2', tier: 'Standard_v2', capacity: 1 }, gatewayIPConfigurations: [{ name: 'ip', properties: { subnet } }],
    frontendIPConfigurations: [{ name: 'inner', properties: { subnet, privateIPAddress: '10.9.1.10', privateIPAllocationMethod: 'Static' } }],
    frontendPorts: [{ name: 'http', properties: { port: 80 } }], backendAddressPools: [{ name: 'backend' }],
    backendHttpSettingsCollection: [{ name: 'http', properties: { port: 80, protocol: 'Http' } }],
    httpListeners: [{ name: 'http', properties: { frontendIPConfiguration: { id: id + '/frontendIPConfigurations/inner' }, frontendPort: { id: id + '/frontendPorts/http' }, protocol: 'Http' } }],
    requestRoutingRules: [{ name: 'all', properties: { ruleType: 'Basic', priority: 10, httpListener: { id: id + '/httpListeners/http' },
      backendAddressPool: { id: id + '/backendAddressPools/backend' }, backendHttpSettings: { id: id + '/backendHttpSettingsCollection/http' } } }],
    sslCertificates: [{ name: 'site', properties: site }] };
  const stored = () => store.resources.get(id.toLowerCase()).properties.sslCertificates[0].properties;
  const answers = [await send('PUT', path, { location: 'eastus', properties })];
  assert.ok(answers[0].status < 300, JSON.stringify(answers[0].body));
  answers.push(await send('PATCH', path, { tags: { team: 'edge' } }), await send('GET', path), await send('GET', path.replace('/front?', '?')));
  assert.equal(answers[1].status, 200);
  answers.push(await send('PUT', path, answers[2].body));
  assert.equal(stored().password, site.password);
  assert.equal(stored().data, site.data);
  properties.sslCertificates[0].properties = next;
  answers.push(await send('PUT', path, { location: 'eastus', properties }));
  assert.equal(stored().password, next.password);
  for (const sslCertificates of [{}, 'x', [null], [{ name: 'site' }, { name: 'Site' }], [{ name: 'site', properties: 'x' }], [{ name: 'site', properties: null }], [{ name: 'site', ...next }],
    [{ name: 'site', properties: { password: 42 } }], [{ name: 'site', properties: { keyVaultSecretId: 42 } }]]) {
    assert.equal((await send('PUT', path, { location: 'eastus', properties: { ...properties, sslCertificates } })).status, 400);
  }
  assert.deepEqual([stored().data, stored().password], [next.data, next.password]);
  answers.push(await send('PUT', path, { location: 'eastus', properties: { ...properties, sslCertificates: [{ name: 'site', properties: { password: next.password } }] } }));
  assert.deepEqual([stored().data, stored().password], [next.data, next.password]);
  const open = { data: next.data, password: '' };
  answers.push(await send('PUT', path, { location: 'eastus', properties: { ...properties, sslCertificates: [{ name: 'site', properties: open }] } }));
  answers.push(await send('PUT', path, (await send('GET', path)).body));
  assert.deepEqual([stored().data, stored().password], [open.data, '']);
  const keyVaultSecretId = 'https://edge.vault.azure.net/secrets/site';
  answers.push(await send('PUT', path, { location: 'eastus', properties: { ...properties, sslCertificates: [{ name: 'site', properties: { keyVaultSecretId } }] } }));
  assert.deepEqual([stored().data, stored().password], [undefined, undefined]);
  const record = store.resources.get(id.toLowerCase());
  store.change(record, { properties: { ...record.properties, sslCertificates: [{ name: 'site', ...next }] } });
  answers.push(await send('PATCH', path, { tags: { team: 'edge' } }), await send('GET', path));
  const renamed = answers.at(-1).body;
  renamed.properties.sslCertificates[0].name = 'SITE';
  answers.push(await send('PUT', path, renamed));
  assert.deepEqual([stored().data, stored().password], [next.data, next.password]);
  const change = sslCertificates => {
    const current = store.resources.get(id.toLowerCase());
    store.change(current, { properties: { ...current.properties, sslCertificates } });
  };
  for (const list of [{ site }, [{ name: 'site', properties: site }, null], [{ name: 'site', properties: site }, { name: 'SITE', properties: next }], [{ name: 'site', properties: { keyVaultSecretId: 42 } }], [{ name: 'site', properties: site }, { name: 'other', data: 42 }], false, null]) {
    change(list);
    const malformed = await send('GET', path);
    answers.push(malformed, await send('PUT', path, malformed.body));
    assert.equal(answers.at(-1).status, 200);
    assert.deepEqual(store.resources.get(id.toLowerCase()).properties.sslCertificates, list);
  }
  change([{ name: 'site', properties: site }, { name: 'SITE', properties: next }]);
  answers.push(await send('PUT', path, { location: 'eastus', properties: { ...properties, sslCertificates: [{ name: 'site', properties: {} }] } }));
  assert.deepEqual([stored().data, stored().password], [undefined, undefined]);
  change([{ name: { toString: null } }]);
  answers.push(await send('PUT', path, { location: 'eastus', properties: { ...properties, sslCertificates: [{ name: 'site', properties: { ...next, keyVaultSecretId } }] } }));
  assert.ok(answers.at(-1).status < 300);
  answers.push(await send('PUT', path, (await send('GET', path)).body));
  assert.deepEqual([stored().data, stored().password], [next.data, next.password]);
  for (const { body } of answers) for (const value of [...Object.values(site), ...Object.values(next)]) assert.ok(!JSON.stringify(body).includes(value));
});

test('ARM rejects malformed identity and tags before provider writes', async () => {
  const store = new ResourceStore();
  const send = await poolFixture(store);
  const malformed = [{ identity: 'x' }, { identity: [] }, { identity: 5 }, { identity: { type: {} } },
    { identity: { type: 'x' } }, { tags: 'x' }];
  for (const path of [`${base}Microsoft.Storage/storageAccounts/badidentity?api-version=2023-05-01`,
    `${base}Microsoft.KeyVault/vaults/badidentity?api-version=2023-07-01`,
    ...['site', 'site/slots/stage'].map(name => `${base}Microsoft.Web/sites/${name}?api-version=2023-12-01`)]) {
    // PATCH of sites and slots is not implemented.
    for (const method of path.includes('Microsoft.Web') ? ['PUT'] : ['PUT', 'PATCH']) for (const fields of malformed) {
      const result = await send(method, path, { location: 'westus2', ...fields });
      assert.deepEqual([result.status, result.body.error.code], [400, 'InvalidRequestContent']);
      assert.match(result.body.error.message, /^The request content was invalid and could not be deserialized/);
    }
  }
  assert.equal(store.resources.size, 0);
});

test('policy denies a malformed write before its values are checked', async () => {
  const send = await poolFixture();
  const scope = `/subscriptions/${subscriptionId}/providers/Microsoft.Authorization/`, version = '?api-version=2023-04-01';
  await send('PUT', scope + 'policyDefinitions/accounts' + version, { properties: { mode: 'All', policyRule: {
    if: { field: 'type', equals: 'Microsoft.Storage/storageAccounts' }, then: { effect: 'deny' } } } });
  await send('PUT', scope + 'policyAssignments/accounts' + version, { properties: { policyDefinitionId: scope + 'policyDefinitions/accounts' } });
  for (const fields of [{ identity: 'x' }, { tags: 'x' }, { properties: { networkAcls: 'x' } }]) {
    const result = await send('PUT', `${base}Microsoft.Storage/storageAccounts/denied?api-version=2023-05-01`, { location, kind: 'StorageV2', sku: { name: 'Standard_LRS' }, ...fields });
    assert.deepEqual([result.status, result.body.error.code], [403, 'RequestDisallowedByPolicy']);
  }
  // The stored resource is the one that policy saw.
  await send('DELETE', scope + 'policyAssignments/accounts' + version);
  const networkAcls = { defaultAction: 'Deny', ipRules: null };
  const path = `${base}Microsoft.Storage/storageAccounts/allowed?api-version=2023-05-01`;
  assert.ok((await send('PUT', path, { location, kind: 'StorageV2', sku: { name: 'Standard_LRS' }, properties: { networkAcls } })).status < 300);
  assert.deepEqual((await send('GET', path)).body.properties.networkAcls, networkAcls);
});

test('invalid storage rules and vault properties cannot create or overwrite resources', async () => {
  const store = new ResourceStore();
  const send = await poolFixture(store);
  const storage = { location: 'westus2', sku: { name: 'Standard_LRS' }, kind: 'StorageV2' };
  const vault = { location: 'westus2', properties: { tenantId: subscriptionId, sku: { family: 'A', name: 'standard' }, accessPolicies: [] } };
  const rules = ['ipRules', 'ipv6Rules', 'resourceAccessRules'].flatMap(field => [
    [{ networkAcls: { defaultAction: 'Allow', [field]: 'x' } }, 'RequestIsNotValidJson'],
    [{ networkAcls: { defaultAction: 'Allow', [field]: [null] } }, field === 'ipRules' ? undefined : 'InvalidValuesForRequestParameters'],
    [{ networkAcls: { [field]: ['x'] } }],
  ]);
  rules.push([{ networkAcls: { defaultAction: 'Deny', virtualNetworkRules: 'x' } }, 'RequestIsNotValidJson'],
    ...[null, 'x', 5].map(rule => [{ networkAcls: { defaultAction: 'Deny', virtualNetworkRules: [rule] } }, 'BadRequest']),
    ...storageFlags.flatMap(field => ['false', 0, {}].map(value => [{ [field]: value }, 'InvalidRequestBody'])));
  const invalid = [{ tenantId: {} }, { tenantId: 'x' }, { tenantId: ` ${subscriptionId} ` },
    { accessPolicies: [{ tenantId: `${subscriptionId}\n` }] }, { accessPolicies: [null] }, { accessPolicies: 'x' },
    { accessPolicies: [{ tenantId: {} }] }, { enablePurgeProtection: {} }, { enablePurgeProtection: 'x' }, { enableSoftDelete: {} }];
  for (const [path, valid, cases] of [
    [`${base}Microsoft.Storage/storageAccounts/invalidrules?api-version=2023-05-01`, storage, rules],
    [`${base}Microsoft.KeyVault/vaults/input-vault?api-version=2023-07-01`, vault, invalid.map(value => [value, 'BadRequest'])],
  ]) {
    for (const method of ['PUT', 'PATCH']) {
      if (method === 'PATCH') {
        assert.ok((await send('PUT', path, valid)).status < 300);
        await send('GET', path);
      }
      const before = structuredClone([...store.resources]);
      for (const body of [{ toJSON: () => null }, [], { properties: 'x' }]) {
        assert.equal((await send(method, path, body)).status, 400);
      }
      for (const [properties, code] of cases) {
        const payload = method === 'PUT' ? { ...valid, properties: { ...valid.properties, ...properties } } : { properties };
        const result = await send(method, path, payload);
        assert.equal(result.status, 400, JSON.stringify(result.body));
        if (code) assert.equal(result.body.error.code, code);
        else assert.notEqual(result.body.error.code, 'InvalidValuesForRequestParameters');
        if (properties.accessPolicies?.[0] === null) assert.equal(result.body.error.message, 'accessPolicies[0] is null or absent, but must be specified');
      }
      assert.deepEqual([...store.resources], before);
    }
    await send('GET', path);
    const properties = valid === storage ? { networkAcls: { ipv6Rules: null, resourceAccessRules: null, ipRules: null } }
      : { enablePurgeProtection: null, enableSoftDelete: null, accessPolicies: null };
    const before = (await send('GET', path)).body;
    const patched = await send('PATCH', path, { identity: null, tags: null, properties });
    assert.equal(patched.status, 200);
    assert.deepEqual(patched.body.tags, before.tags);
    for (const field of Object.keys(properties)) assert.deepEqual(patched.body.properties[field], before.properties[field]);
  }
});

test('vaults and access policies accept compact and brace-enclosed tenant GUIDs', async () => {
  const send = await poolFixture();
  const path = base + 'Microsoft.KeyVault/vaults/tenant-formats?api-version=2023-07-01';
  const id = crypto.randomUUID();
  for (const tenantId of [id.replaceAll('-', ''), `{${id}}`]) {
    const properties = { tenantId, sku: { family: 'A', name: 'standard' },
      accessPolicies: [{ tenantId, objectId: crypto.randomUUID(), permissions: {} }] };
    assert.equal((await send('PUT', path, { location, properties })).status, 200);
    await send('GET', path);
    assert.equal((await send('PATCH', path, { properties })).status, 200);
  }
});

test('a refused recovery leaves the deleted vault intact', async () => {
  const store = new ResourceStore();
  const send = await poolFixture(store);
  const path = base + 'Microsoft.KeyVault/vaults/recover-input?api-version=2023-07-01';
  const properties = { tenantId: subscriptionId, sku: { family: 'A', name: 'standard' }, accessPolicies: [] };
  assert.equal((await send('PUT', path, { location, properties })).status, 200);
  await send('DELETE', path);
  const before = structuredClone(store.deletedVaults.get('recover-input'));
  assert.ok(before);
  const recover = fields => send('PUT', path, { location, properties: { ...properties, createMode: 'recover', ...fields } });
  assert.equal((await recover({ enableSoftDelete: {} })).status, 400);
  assert.deepEqual(store.deletedVaults.get('recover-input'), before);
  const scope = `/subscriptions/${subscriptionId}/providers/Microsoft.Authorization/`, version = '?api-version=2023-04-01';
  const append = (field, value) => send('PUT', scope + 'policyDefinitions/vaults' + version, { properties: { mode: 'All', policyRule: {
    if: { field: 'type', equals: 'Microsoft.KeyVault/vaults' }, then: { effect: 'append', details: [{ field: 'Microsoft.KeyVault/vaults/' + field, value }] } } } });
  await append('enableSoftDelete', 'x');
  await send('PUT', scope + 'policyAssignments/vaults' + version, { properties: { policyDefinitionId: scope + 'policyDefinitions/vaults' } });
  const refused = await recover();
  assert.equal(refused.body.error.message, 'Bad JSON content found in the request.');
  assert.deepEqual(store.deletedVaults.get('recover-input'), before);
  await append('createMode', 'recover');
  assert.equal((await send('PUT', path, { location, properties })).status, 409);
  assert.deepEqual(store.deletedVaults.get('recover-input'), before);
  await send('DELETE', scope + 'policyAssignments/vaults' + version);
  assert.equal((await recover()).status, 200);
  assert.equal(store.deletedVaults.size, 0);
});

test('parent absence takes precedence over child API version and secret name errors', async () => {
  const send = await poolFixture();
  const accountId = `${base}Microsoft.Storage/storageAccounts/parentcheck`;
  const vault = `${base}Microsoft.KeyVault/vaults/parent-check`;
  const secret = name => send('PUT', `${vault}/secrets/${name}?api-version=2023-07-01`, { properties: { value: crypto.randomUUID() } });
  for (const exists of [false, true]) {
    if (exists) {
      assert.ok((await send('PUT', `${accountId}?api-version=2023-05-01`, {
        location: 'westus2', kind: 'StorageV2', sku: { name: 'Standard_LRS' }, identity: null, tags: null,
      })).status < 300);
      assert.equal((await send('PUT', `${vault}?api-version=2023-07-01`, { location: 'westus2',
        properties: { tenantId: subscriptionId, sku: { family: 'A', name: 'standard' }, accessPolicies: [], enableSoftDelete: null },
      })).status, 200);
    }
    for (const child of ['blobServices/default/containers', 'queueServices/default/queues']) {
      const result = await send('PUT', `${accountId}/${child}/box?api-version=1999-01-01`, { properties: {} });
      assert.deepEqual([result.status, result.body.error.code], exists ? [400, 'NoRegisteredProviderFound'] : [404, 'ParentResourceNotFound']);
    }
    for (const name of ['bad_name', 'bad%20name', 'a'.repeat(128)]) {
      const result = await secret(name);
      assert.equal(result.status, 404);
      if (exists) assert.equal(result.headers['content-length'], '0');
      else assert.equal(result.body.error.code, 'ParentResourceNotFound');
    }
  }
  assert.equal((await secret('-allowed')).status, 200);
  const resources = [{ type: 'Microsoft.KeyVault/vaults/secrets', apiVersion: '2023-07-01', name: 'parent-check/bad_name', properties: { value: crypto.randomUUID() } }];
  const validation = await send('POST', `${base}Microsoft.Resources/deployments/names/validate?api-version=2025-04-01`, { properties: { mode: 'Incremental', template: {
    $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#', contentVersion: '1.0.0.0', resources } } });
  assert.match(JSON.stringify(validation.body), /Secret names must be 1 through 127 characters/);
});

test('null and boolean values of the storage account flags are stored as before', async () => {
  const send = await poolFixture();
  const path = `${base}Microsoft.Storage/storageAccounts/flags?api-version=2023-05-01`;
  const put = value => send('PUT', path, { location, kind: 'StorageV2', sku: { name: 'Standard_LRS' },
    properties: Object.fromEntries(storageFlags.map(field => [field, value])) });
  assert.ok((await put(null)).status < 300);
  const { properties } = (await send('GET', path)).body;
  assert.deepEqual([properties.allowBlobPublicAccess, properties.supportsHttpsTrafficOnly], [false, true]);
  for (const value of [false, true]) {
    assert.ok((await put(value)).status < 300);
    const stored = (await send('GET', path)).body.properties;
    for (const field of storageFlags) assert.equal(stored[field], value, field);
  }
  for (const field of storageFlags) {
    const patched = await send('PATCH', path, { properties: { [field]: false } });
    assert.equal(patched.status, patchedFlags.includes(field) ? 200 : 501, field);
  }
});

test('storage account flags outside properties are checked where the store reads them', async () => {
  const store = new ResourceStore(), send = await poolFixture(store);
  const path = `${base}Microsoft.Storage/storageAccounts/outside?api-version=2023-05-01`;
  const valid = { location, kind: 'StorageV2', sku: { name: 'Standard_LRS' } };
  for (const field of ['allowBlobPublicAccess', 'enableHttpsTrafficOnly', 'supportsHttpsTrafficOnly']) {
    for (const extra of [{}, { properties: null }, { properties: {} }]) for (const value of ['false', 7, {}]) {
      const result = await send('PUT', path, { ...valid, ...extra, [field]: value });
      assert.deepEqual([result.status, result.body.error.code], [400, 'InvalidRequestBody'], field);
    }
  }
  assert.equal(store.resources.size, 0);
  assert.ok((await send('PUT', path, { ...valid, allowBlobPublicAccess: true, enableHttpsTrafficOnly: false })).status < 300);
  const { properties } = (await send('GET', path)).body;
  assert.deepEqual([properties.allowBlobPublicAccess, properties.supportsHttpsTrafficOnly], [true, false]);
});

const account = { type: 'Microsoft.Storage/storageAccounts', apiVersion: '2023-05-01', name: 'firstaccount',
  location, kind: 'StorageV2', sku: { name: 'Standard_LRS' } };
const deploymentPath = base + 'Microsoft.Resources/deployments/inputs?api-version=2025-04-01';
const site = { type: 'Microsoft.Web/sites', apiVersion: '2023-12-01', name: 'orders', location, kind: 'app', properties: {} };
for (const [resource, code] of [
  [{ ...account, name: 'secondaccount', properties: { networkAcls: { ipv6Rules: [null] } } }, 'InvalidValuesForRequestParameters'],
  [{ ...account, name: 'secondaccount', properties: { allowSharedKeyAccess: "[string('false')]" } }, 'InvalidRequestBody'],
  [{ type: 'Microsoft.KeyVault/vaults', apiVersion: '2024-11-01', name: 'orders-vault', location, identity: 'x',
    properties: { tenantId: subscriptionId, sku: { family: 'A', name: 'standard' }, accessPolicies: [] } }, 'InvalidRequestContent'],
  [{ ...site, identity: { type: {} } }, 'InvalidRequestContent'],
  [{ ...site, type: 'Microsoft.Web/sites/slots', name: 'orders/stage', tags: 'x' }, 'InvalidRequestContent'],
]) {
  test(`${resource.type} rejects malformed input at its deployment step`, async () => {
    const store = new ResourceStore();
    const send = await poolFixture(store);
    const resources = [account, resource];
    const body = { properties: { mode: 'Incremental', template: {
      $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#', contentVersion: '1.0.0.0', resources,
    } } };
    if (resource.type === 'Microsoft.KeyVault/vaults') {
      const validation = await send('POST', deploymentPath.replace('?', '/validate?'), body);
      assert.equal(validation.body.error.code, 'InvalidTemplate');
    }
    await send('PUT', deploymentPath, body);
    const result = (await send('GET', deploymentPath)).body.properties;
    assert.equal(result.provisioningState, 'Failed');
    assert.equal(result.error.details[0].code, code);
    if (code === 'InvalidRequestContent') assert.match(result.error.details[0].message, /^The request content was invalid and could not be deserialized/);
    assert.deepEqual([...store.resources.keys()], [`${base}${account.type}/${account.name}`.toLowerCase()]);
  });
}

test('storage deployment reads updated kind and location tags after dependencies are written', async () => {
  const send = await poolFixture();
  const first = base + account.type + '/' + account.name;
  const third = base + account.type + '/thirdaccount';
  const deploy = resources => send('PUT', deploymentPath, { properties: { mode: 'Incremental', template: { resources } } });
  assert.equal((await deploy([{ ...account, tags: { kind: 'invalid', location: 'invalid' } }])).status, 201);
  const result = await deploy([{ ...account, tags: { kind: account.kind, location } },
    { ...account, name: 'thirdaccount', properties: { largeFileSharesState: 'Enabled' } },
    { ...account, name: 'secondaccount', dependsOn: [first, third],
      kind: `[reference('${first}', '2023-05-01', 'Full').tags.kind]`,
      location: `[reference('${first}', '2023-05-01', 'Full').tags.location]`,
      properties: { largeFileSharesState: `[reference('${third}', '2023-05-01').largeFileSharesState]` } }]);
  assert.equal(result.body.properties?.provisioningState, 'Succeeded', JSON.stringify(result.body));
});
