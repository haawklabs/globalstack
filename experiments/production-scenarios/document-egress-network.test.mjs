import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { createArmServer } from '../../packages/azure-control-plane/src/server.mjs';
import { ResourceStore } from '../../packages/core/src/resource-store.mjs';
import { httpExchange } from './http-exchange.mjs';

// ARM acceptance is separate from native SQL egress and live Azure parity.
test('controlled-egress template deploys the supported NAT resource graph', async t => {
  const bytes = await readFile(new URL('./document-infra/compiled/document-egress-network.json', import.meta.url));
  const template = JSON.parse(bytes);
  assert.deepEqual(template.resources.map(item => item.type), [
    'Microsoft.Network/publicIPAddresses', 'Microsoft.Network/natGateways', 'Microsoft.Network/virtualNetworks']);
  const nat = template.resources[1], networkTemplate = template.resources[2];
  assert.equal(nat.properties.publicIpAddresses.length, 1);
  assert.ok(networkTemplate.properties.subnets[0].properties.natGateway.id.includes('Microsoft.Network/natGateways'));
  assert.equal(networkTemplate.properties.subnets[0].properties.delegations[0].properties.serviceName, 'Microsoft.App/environments');
  const server = createArmServer({ store: new ResourceStore() });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  t.after(() => new Promise(done => { server.closeAllConnections(); server.close(done); }));
  const group = '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/gs-egress-local';
  const request = (method, path, body) => httpExchange(`http://127.0.0.1:${server.address().port}${path}`, {
    method, body, headers: { authorization: 'Bearer globalstack-local-token' } });
  assert.equal((await request('PUT', `${group}?api-version=2022-09-01`, { location: 'westus2' })).status, 201);
  const result = await request('PUT', `${group}/providers/Microsoft.Resources/deployments/egress?api-version=2025-04-01`, {
    properties: { mode: 'Incremental', template, parameters: { serviceName: { value: 'gs012345abcdef' },
      location: { value: 'westus2' }, runId: { value: '012345abcdef' } } } });
  assert.ok([200, 201].includes(result.status), JSON.stringify(result.body));
  assert.equal(result.body.properties.provisioningState, 'Succeeded');
  const unsupported = await request('PUT', `${group}/providers/Microsoft.Network/natGateways/unsupported?api-version=2023-09-01`, { location: 'westus2', sku: { name: 'StandardV2' }, properties: {} });
  assert.equal(unsupported.status, 501);
  assert.equal(unsupported.body.error.code, 'GlobalStackNatConfigurationNotSupported');
  const suffix = '?api-version=2023-09-01';
  const natPath = `${group}/providers/Microsoft.Network/natGateways/gs012345abcdef-egress`;
  const ipPath = `${group}/providers/Microsoft.Network/publicIPAddresses/gs012345abcdef-egress`;
  const netPath = `${group}/providers/Microsoft.Network/virtualNetworks/gs012345abcdef-apps`;
  const deployedNat = await request('GET', natPath + suffix);
  assert.equal(deployedNat.status, 200);
  assert.equal((await request('GET', `${group}/providers/Microsoft.Network/natGateways${suffix}`)).body.value.length, 1);
  assert.equal((await request('DELETE', ipPath + suffix)).status, 501);
  const natInUse = await request('DELETE', natPath + suffix);
  assert.equal(natInUse.status, 400);
  assert.equal(natInUse.body.error.code, 'CannotDeleteNatGatewayAssociatedToSubnet');
  const natBody = { location: 'westus2', sku: { name: 'Standard' }, properties: {
    idleTimeoutInMinutes: 4, publicIpAddresses: [{ id: ipPath }],
  } };
  assert.ok([200, 201].includes((await request('PUT', natPath + suffix, natBody)).status));
  const badNat = structuredClone(natBody);
  badNat.properties.publicIpAddresses[0].id += '-missing';
  const missingIp = await request('PUT', natPath + suffix, badNat);
  assert.equal(missingIp.status, 404);
  assert.equal(missingIp.body.error.code, 'NotFound');
  assert.match(missingIp.body.error.message, /-missing not found/i);
  assert.equal((await request('GET', natPath + suffix)).body.properties.publicIpAddresses[0].id, ipPath);
  assert.equal((await request('PUT', `${natPath}-other${suffix}`, natBody)).status, 501);
  assert.equal((await request('PUT', ipPath + suffix, { location: 'westus2', sku: { name: 'Basic' },
    properties: { publicIPAllocationMethod: 'Dynamic' } })).status, 501);
  const relocated = structuredClone(natBody);
  relocated.location = 'eastus';
  assert.equal((await request('PUT', natPath + suffix, relocated)).status, 501);
  assert.equal((await request('GET', natPath + suffix)).body.location, 'westus2');
  const otherGroup = group.replace('gs-egress-local', 'gs-egress-dependent');
  assert.equal((await request('PUT', `${otherGroup}?api-version=2022-09-01`, { location: 'westus2' })).status, 201);
  const otherNetwork = { location: 'westus2', properties: { addressSpace: { addressPrefixes: ['10.49.0.0/16'] },
    subnets: [{ name: 'apps', properties: { addressPrefix: '10.49.0.0/24', natGateway: { id: natPath } } }],
  } };
  assert.equal((await request('PUT', `${otherGroup}/providers/Microsoft.Network/virtualNetworks/other${suffix}`, otherNetwork)).status, 201);
  assert.equal((await request('DELETE', `${group}?api-version=2022-09-01`)).status, 501);
  assert.equal((await request('GET', natPath + suffix)).status, 200);
  assert.equal((await request('DELETE', `${otherGroup}?api-version=2022-09-01`)).status, 200);
  const network = (await request('GET', netPath + suffix)).body;
  const invalidNetwork = structuredClone(network);
  invalidNetwork.properties.subnets[0].properties.natGateway.id += '-missing';
  assert.equal((await request('PUT', netPath + suffix, invalidNetwork)).status, 501);
  assert.equal((await request('GET', netPath + suffix)).body.properties.subnets[0].properties.natGateway.id, natPath);
  const envPath = `${group}/providers/Microsoft.App/managedEnvironments/egress-apps?api-version=2025-01-01`;
  const envBody = { location: 'westus2', properties: {
    workloadProfiles: [{ name: 'Consumption', workloadProfileType: 'Consumption' }],
    vnetConfiguration: { infrastructureSubnetId: `${netPath}/subnets/container-apps` },
  } };
  const invalidEnv = structuredClone(envBody);
  invalidEnv.properties.vnetConfiguration.infrastructureSubnetId += '-missing';
  assert.equal((await request('PUT', envPath, invalidEnv)).status, 501);
  assert.equal((await request('PUT', envPath, envBody)).status, 201);
  for (const vnetConfiguration of [null, {}]) {
    const removal = structuredClone(envBody);
    removal.properties.vnetConfiguration = vnetConfiguration;
    assert.equal((await request('PUT', envPath, removal)).status, 501);
    assert.equal((await request('GET', envPath)).body.properties.vnetConfiguration.infrastructureSubnetId,
      envBody.properties.vnetConfiguration.infrastructureSubnetId);
  }
  assert.equal((await request('DELETE', netPath + suffix)).status, 501);
  const removingSubnet = structuredClone(network);
  removingSubnet.properties.subnets = [];
  assert.equal((await request('PUT', netPath + suffix, removingSubnet)).status, 501);
  assert.ok([200, 202, 204].includes((await request('DELETE', envPath)).status));
  delete network.properties.subnets[0].properties.natGateway;
  assert.ok([200, 201].includes((await request('PUT', netPath + suffix, network)).status));
  for (const path of [natPath, ipPath, netPath]) {
    const deletion = await request('DELETE', path + suffix);
    assert.ok([200, 202, 204].includes(deletion.status), JSON.stringify({ path, ...deletion }));
    assert.equal((await request('GET', path + suffix)).status, 404);
  }
  t.diagnostic(`Candidate template SHA-256: ${createHash('sha256').update(bytes).digest('hex')}`);
});
