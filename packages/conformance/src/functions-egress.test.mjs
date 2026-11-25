import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { createFunctionsEgressResolver } from '../../azure-data-plane/src/functions-egress.mjs';
import { createPostgresArmConnectionResolver } from '../../azure-data-plane/src/postgres-arm-connection.mjs';

function fixture() {
  const subscriptionId = '00000000-0000-0000-0000-000000000000', resourceGroupName = 'functions-egress';
  const store = new ResourceStore({ subscriptionId }); store.putResourceGroup(subscriptionId, resourceGroupName);
  const put = (typePath, body, providerNamespace = 'Microsoft.Web') => store.putResource({ subscriptionId,
    resourceGroupName, providerNamespace, typePath, body, apiVersion: '2024-11-01', capability: { primaryModes: ['control-plane'] } }).resource;
  const plan = put('serverfarms/plan', { location: 'westus2', kind: 'elastic', sku: { name: 'EP1' }, properties: { reserved: true } });
  const body = { location: 'westus2', kind: 'functionapp,linux,container', properties: { serverFarmId: plan.id,
    siteConfig: { linuxFxVersion: 'DOCKER|owned/image@sha256:' + 'a'.repeat(64), appSettings: [{ name: 'DB_NAME', value: 'documents' }] } } };
  const site = put('sites/site', body);
  let source = '172.18.0.2';
  for (const resource of store.resources.values()) resource.properties.provisioningState = 'Succeeded';
  const resolver = () => createFunctionsEgressResolver({ store, resourceId: site.id, boundSource: () => source });
  return { store, put, body, site, plan, resolver, setSource: value => { source = value; }, subscriptionId, resourceGroupName };
}
test('replacement keeps declared egress but rejects old configuration and old socket bindings', () => {
  const f = fixture(), first = f.resolver(), originalIp = first('172.18.0.2');
  f.body.properties.siteConfig.appSettings[0].value = 'replacement';
  const next = f.put('sites/site', f.body);
  assert.equal(next.properties.outboundIpAddresses, originalIp);
  assert.throws(() => first('172.18.0.2'), /configuration changed/);
  f.setSource('172.25.0.2'); const replacement = f.resolver();
  assert.equal(replacement('::ffff:172.25.0.2'), originalIp);
  assert.throws(() => replacement('172.18.0.2'), /not bound/);
  f.setSource(undefined); assert.throws(() => replacement('172.25.0.2'), /not bound/);
});
test('deletion and recreation invalidate prior generation even with identical settings', () => {
  const f = fixture(), resolve = f.resolver(), generation = f.store.webResourceGeneration(f.site.id);
  f.store.deleteResource({ subscriptionId: f.subscriptionId, resourceGroupName: f.resourceGroupName,
    providerNamespace: 'Microsoft.Web', typePath: 'sites/site' });
  assert.throws(() => resolve('172.18.0.2'), /not deployed/);
  f.put('sites/site', f.body);
  assert.notEqual(f.store.webResourceGeneration(f.site.id), generation);
  assert.throws(() => resolve('172.18.0.2'), /generation changed/);
});
test('SQL admission survives replacement without changing firewall and still denies removal', async () => {
  const f = fixture(), ip = f.site.properties.outboundIpAddresses;
  const server = f.put('flexibleServers/pilotdb', { properties: { fullyQualifiedDomainName: 'pilotdb.postgres.database.azure.com',
    authConfig: { activeDirectoryAuth: 'Enabled', passwordAuth: 'Disabled' }, network: { publicNetworkAccess: 'Enabled' } } }, 'Microsoft.DBforPostgreSQL');
  const firewallId = `${server.id}/firewallRules/functions`.toLowerCase();
  f.store.resources.set(firewallId, { id: firewallId, type: 'Microsoft.DBforPostgreSQL/flexibleServers/firewallRules',
    properties: { startIpAddress: ip, endIpAddress: ip } });
  f.store.resources.set(`${server.id}/administrators/principal`.toLowerCase(), {
    properties: { principalName: 'admin', tenantId: 'tenant', principalType: 'ServicePrincipal' } });
  const connect = resolveSource => createPostgresArmConnectionResolver({ store: f.store,
    backend: { host: '127.0.0.1', port: 5432, user: 'backend', password: 'synthetic-unit-fixture' },
    serverHost: 'pilotdb.postgres.database.azure.com', resolveSource });
  const request = { user: 'admin', database: 'postgres', serverName: 'pilotdb.postgres.database.azure.com',
    sourceIp: '172.18.0.2', principalId: 'principal', tenantId: 'tenant' };
  assert.equal((await connect(f.resolver())(request)).user, 'backend');
  f.body.properties.siteConfig.linuxFxVersion = 'DOCKER|owned/replacement'; f.put('sites/site', f.body);
  f.setSource('172.25.0.2'); const after = connect(f.resolver());
  assert.equal((await after({ ...request, sourceIp: '172.25.0.2' })).user, 'backend');
  f.store.resources.delete(firewallId);
  await assert.rejects(after({ ...request, sourceIp: '172.25.0.2' }), /firewall denies/);
});
for (const mutation of ['vnet', 'plan', 'unbound']) {
  test(`unsupported ${mutation} configuration fails closed`, () => {
    const f = fixture();
    if (mutation === 'vnet') { f.body.properties.virtualNetworkSubnetId = '/unsupported'; f.put('sites/site', f.body); }
    if (mutation === 'plan') f.store.resources.get(f.plan.id.toLowerCase()).sku.name = 'Y1';
    if (mutation === 'unbound') f.setSource(undefined);
    const resolve = f.resolver(); assert.throws(() => resolve('172.18.0.2'));
  });
}

test('same-ID plan recreation invalidates an earlier worker binding', () => {
  const f = fixture(), resolve = f.resolver();
  f.store.deleteResource({ subscriptionId: f.subscriptionId, resourceGroupName: f.resourceGroupName,
    providerNamespace: 'Microsoft.Web', typePath: 'serverfarms/plan' });
  f.put('serverfarms/plan', { location: 'westus2', kind: 'elastic', sku: { name: 'EP1' }, properties: { reserved: true } });
  assert.throws(() => resolve('172.18.0.2'), /plan generation changed/);
});
for (const target of ['site', 'plan']) {
  for (const state of ['Creating', 'Updating', 'failed', undefined]) {
    test(`${target} with ${state} state cannot authorize SQL egress`, () => {
      const f = fixture(); f.store.resources.get(f[target].id.toLowerCase()).properties.provisioningState = state;
      assert.throws(() => f.resolver()('172.18.0.2'), /not ready/);
    });
  }
}

test('the 0.0.0.0 Azure-services rule admits only platform-hosted workloads', async () => {
  const f = fixture();
  const server = f.put('flexibleServers/pilotdb', { properties: { fullyQualifiedDomainName: 'pilotdb.postgres.database.azure.com',
    authConfig: { activeDirectoryAuth: 'Enabled', passwordAuth: 'Disabled' }, network: { publicNetworkAccess: 'Enabled' } } }, 'Microsoft.DBforPostgreSQL');
  const firewallId = `${server.id}/firewallRules/AllowAllAzureServicesAndResourcesWithinAzureIps`.toLowerCase();
  f.store.resources.set(firewallId, { id: firewallId, type: 'Microsoft.DBforPostgreSQL/flexibleServers/firewallRules',
    properties: { startIpAddress: '0.0.0.0', endIpAddress: '0.0.0.0' } });
  f.store.resources.set(`${server.id}/administrators/principal`.toLowerCase(), {
    properties: { principalName: 'admin', tenantId: 'tenant', principalType: 'ServicePrincipal' } });
  const connect = (resolveSource, platformWorkload) => createPostgresArmConnectionResolver({ store: f.store,
    backend: { host: '127.0.0.1', port: 5432, user: 'backend', password: 'synthetic-unit-fixture' },
    serverHost: 'pilotdb.postgres.database.azure.com', resolveSource, ...(platformWorkload === undefined ? {} : { platformWorkload }) });
  const request = { user: 'admin', database: 'postgres', serverName: 'pilotdb.postgres.database.azure.com',
    sourceIp: '172.18.0.2', principalId: 'principal', tenantId: 'tenant' };
  assert.equal((await connect(f.resolver(), true)(request)).user, 'backend');
  // Host and external clients are not Azure services.
  await assert.rejects(connect(source => source)({ ...request, sourceIp: '127.0.0.1' }), /firewall denies/);
  await assert.rejects(connect(f.resolver(), false)(request), /firewall denies/);
  await assert.rejects(connect(source => source, 'yes')({ ...request, sourceIp: '0.0.0.0' }), /firewall denies/);
  // The workload binding is still enforced before the rule applies.
  await assert.rejects(connect(f.resolver(), true)({ ...request, sourceIp: '172.30.0.9' }), /not bound/);
});
