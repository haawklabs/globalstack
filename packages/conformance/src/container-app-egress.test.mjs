import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createContainerAppEgressResolver } from '../../azure-data-plane/src/container-app-egress.mjs';
import { createPostgresArmConnectionResolver } from '../../azure-data-plane/src/postgres-arm-connection.mjs';

function fixture() {
  const group = '/subscriptions/test/resourceGroups/test';
  const resources = new Map();
  const put = (type, name, properties, extra = {}) => {
    const id = `${group}/providers/${type}/${name}`;
    const resource = { id, type, name, location: 'westus2',
      properties: { provisioningState: 'Succeeded', ...properties }, ...extra };
    resources.set(id.toLowerCase(), resource);
    return resource;
  };
  const ip = put('Microsoft.Network/publicIPAddresses', 'egress', {
    publicIPAllocationMethod: 'Static', ipAddress: '203.0.113.10',
  }, { sku: { name: 'Standard' } });
  const nat = put('Microsoft.Network/natGateways', 'egress', {
    publicIpAddresses: [{ id: ip.id }],
  }, { sku: { name: 'Standard' } });
  const network = put('Microsoft.Network/virtualNetworks', 'apps', {});
  const subnet = { id: `${network.id}/subnets/apps`, type: `${network.type}/subnets`, properties: { provisioningState: 'Succeeded', natGateway: { id: nat.id } } };
  resources.set(subnet.id.toLowerCase(), subnet);
  const environment = put('Microsoft.App/managedEnvironments', 'apps', {
    workloadProfiles: [{ name: 'Consumption', workloadProfileType: 'Consumption' }],
    vnetConfiguration: { infrastructureSubnetId: `${network.id}/subnets/apps` },
  });
  const app = put('Microsoft.App/containerApps', 'ingress', { environmentId: environment.id });
  let source = '172.20.0.2';
  const store = { resources };
  const resolve = createContainerAppEgressResolver({ store, resourceId: app.id, boundSource: () => source });
  return { store, put, ip, nat, subnet, environment, app, resolve, unbind: () => { source = undefined; } };
}

test('egress follows current ARM wiring and requires the provisioner socket binding', () => {
  const f = fixture();
  assert.equal(f.resolve('::ffff:172.20.0.2'), '203.0.113.10');
  assert.throws(() => f.resolve('172.20.0.3'), /not bound/);
  f.ip.properties.ipAddress = '203.0.113.11';
  assert.equal(f.resolve('172.20.0.2'), '203.0.113.11');
  delete f.subnet.properties.natGateway;
  assert.equal(f.resolve('172.20.0.2'), '172.20.0.2');
  f.subnet.properties.natGateway = { id: f.nat.id };
  f.store.resources.delete(f.ip.id.toLowerCase());
  assert.throws(() => f.resolve('172.20.0.2'), /not deployed/);
  f.unbind();
  assert.throws(() => f.resolve('172.20.0.2'), /not bound/);
});

test('SQL admission uses NAT address and denies broken wiring on fresh connections', async () => {
  const f = fixture();
  const server = f.put('Microsoft.DBforPostgreSQL/flexibleServers', 'pilotdb', {
    fullyQualifiedDomainName: 'pilotdb.postgres.database.azure.com',
    authConfig: { activeDirectoryAuth: 'Enabled', passwordAuth: 'Disabled' },
    network: { publicNetworkAccess: 'Enabled' },
  });
  f.store.resources.set(`${server.id}/firewallrules/nat`.toLowerCase(), {
    id: `${server.id}/firewallRules/nat`, type: 'Microsoft.DBforPostgreSQL/flexibleServers/firewallRules',
    properties: { startIpAddress: '203.0.113.10', endIpAddress: '203.0.113.10' },
  });
  f.store.resources.set(`${server.id}/administrators/principal`.toLowerCase(), {
    properties: { principalName: 'admin', tenantId: 'tenant', principalType: 'ServicePrincipal' },
  });
  const connect = createPostgresArmConnectionResolver({ store: f.store,
    backend: { host: '127.0.0.1', port: 5432, user: 'backend', password: 'synthetic-test-only' },
    serverHost: server.properties.fullyQualifiedDomainName, resolveSource: f.resolve });
  const request = { user: 'admin', database: 'postgres', serverName: server.properties.fullyQualifiedDomainName,
    sourceIp: '172.20.0.2', principalId: 'principal', tenantId: 'tenant' };
  assert.equal((await connect(request)).user, 'backend');
  delete f.subnet.properties.natGateway;
  await assert.rejects(connect(request), /firewall denies/);
  f.subnet.properties.natGateway = { id: f.nat.id };
  f.ip.properties.ipAddress = '203.0.113.11';
  await assert.rejects(connect(request), /firewall denies/);
  f.ip.properties.ipAddress = '203.0.113.10';
  await assert.rejects(connect({ ...request, sourceIp: '172.20.0.3' }), /not bound/);
  assert.equal((await connect(request)).user, 'backend');
  f.app.properties.environmentId = 'missing';
  await assert.rejects(connect(request), /not deployed/);
});

test('unsupported NAT configurations fail closed', () => {
  const f = fixture();
  f.nat.properties.publicIpAddresses.push({ id: f.ip.id + '2' });
  assert.throws(() => f.resolve('172.20.0.2'), /Exactly one/);
  f.nat.properties.publicIpAddresses.pop();
  f.nat.properties.publicIpPrefixes = [{ id: 'unsupported' }];
  assert.throws(() => f.resolve('172.20.0.2'), /prefixes/);
});

test('nonready resources, incompatible locations and routing are rejected', () => {
  const f = fixture();
  f.subnet.properties.provisioningState = 'Deleting';
  assert.throws(() => f.resolve('172.20.0.2'), /not ready/);
  f.subnet.properties.provisioningState = 'Succeeded';
  f.ip.properties.provisioningState = 'Updating';
  assert.throws(() => f.resolve('172.20.0.2'), /not ready/);
  f.ip.properties.provisioningState = 'Succeeded';
  f.ip.location = 'eastus';
  assert.throws(() => f.resolve('172.20.0.2'), /location/);
  f.ip.location = 'westus2';
  f.subnet.properties.routeTable = { id: 'route' };
  assert.throws(() => f.resolve('172.20.0.2'), /route tables/);
  delete f.subnet.properties.routeTable;
  f.environment.properties.workloadProfiles = [];
  assert.throws(() => f.resolve('172.20.0.2'), /workload-profile/);
});
