import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createReplayTransport } from './arm-replay-transport.mjs';
import { stateDifference } from './support/state-difference.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';

const tenant = '00000000-0000-0000-0000-000000000000', group = `/subscriptions/${tenant}/resourceGroups/g`;
const of = provider => path => `${group}/providers/Microsoft.${provider}/${path}`;
const network = of('Network'), compute = of('Compute'), storage = of('Storage'), web = of('Web'), dns = of('Network'), kubernetes = of('ContainerService');
const subnet = name => network(`virtualNetworks/net/subnets/${name}`);
const east = (properties, extra = {}) => ({ location: 'eastus', properties, ...extra });
const password = () => ['Aa1', 'x'.repeat(12), '!'].join('');

test('every record a request changes is one it names, whatever route changes it', { timeout: 240000 }, async () => {
  const store = new ResourceStore(), send = createReplayTransport({ store });
  // The transport fails a request that changes a record it does not name. A new route with side effects belongs in this list.
  const steps = async (version, list) => {
    for (const [method, path, body] of list) {
      const { status, body: answer } = await send(method, `${path}?api-version=${version}`, body);
      assert.ok(status < 300, `${method} ${path}: ${status} ${JSON.stringify(answer)}`);
    }
  };
  await steps('2022-09-01', [['PUT', group, { location: 'eastus' }], ['PATCH', group, { tags: { a: '1' } }]]);
  const nic = (config, extra = {}) => east({ ipConfigurations: [{ name: 'c', properties: { subnet: { id: subnet(config) }, ...extra } }] });
  const nicId = network('networkInterfaces/nic'), vault = of('KeyVault')('vaults/kvdifference');
  await steps('2023-09-01', [
    ['PUT', network('virtualNetworks/net'), east({ addressSpace: { addressPrefixes: ['10.0.0.0/16'] }, subnets: ['a', 'b'].map((name, index) => ({ name, properties: { addressPrefix: `10.0.${index + 1}.0/24` } })) })],
    ['PUT', network('networkSecurityGroups/nsg'), east({})],
    ['PUT', network('networkSecurityGroups/nsg/securityRules/r'), { properties: { priority: 100, direction: 'Inbound', access: 'Allow', protocol: 'Tcp', sourcePortRange: '*', destinationPortRange: '22', sourceAddressPrefix: '*', destinationAddressPrefix: '*' } }],
    ['PUT', subnet('a'), { properties: { addressPrefix: '10.0.1.0/24', networkSecurityGroup: { id: network('networkSecurityGroups/nsg') } } }],
    ['PUT', network('publicIPAddresses/ip'), east({ publicIPAllocationMethod: 'Static' }, { sku: { name: 'Standard' } })],
    ['PUT', nicId, nic('a', { publicIPAddress: { id: network('publicIPAddresses/ip') } })],
    ['PUT', nicId, nic('b')],
    ['PUT', network('networkInterfaces/spare'), nic('a')],
  ]);
  const machine = interfaces => east({ hardwareProfile: { vmSize: 'Standard_B1s' }, storageProfile: { imageReference: { publisher: 'Canonical', offer: '0001-com-ubuntu-server-jammy', sku: '22_04-lts-gen2', version: 'latest' },
    osDisk: { createOption: 'FromImage', name: 'os' } }, osProfile: { computerName: 'vm', adminUsername: 'azureuser', adminPassword: password() },
  networkProfile: { networkInterfaces: interfaces.map((name, index) => ({ id: network(`networkInterfaces/${name}`), properties: { primary: index === 0 } })) } });
  const vm = compute('virtualMachines/vm');
  await steps('2023-09-01', [['PUT', vm, machine(['nic'])], ['POST', `${vm}/deallocate`], ['POST', `${vm}/start`], ['PATCH', vm, { tags: { a: 'b' } }], ['DELETE', vm],
    ['DELETE', nicId], ['DELETE', network('networkInterfaces/spare')]]);
  const cluster = kubernetes('managedClusters/k');
  await steps('2024-02-01', [
    ['PUT', cluster, east({ dnsPrefix: 'k', servicePrincipalProfile: { clientId: 'x', secret: password() }, agentPoolProfiles: [{ name: 'p1', count: 1, vmSize: 'Standard_B2s', mode: 'System' }] })],
    ['PUT', `${cluster}/agentPools/p2`, { properties: { count: 1, vmSize: 'Standard_B2s', mode: 'User' } }],
    ['POST', `${cluster}/agentPools/p2/upgradeNodeImageVersion`], ['POST', `${cluster}/rotateClusterCertificates`],
    ['POST', `${cluster}/resetServicePrincipalProfile`, { clientId: 'y', secret: password() }], ['DELETE', `${cluster}/agentPools/p2`],
  ]);
  const policies = objectId => ({ properties: { accessPolicies: [{ tenantId: tenant, objectId, permissions: { secrets: ['get'] } }] } });
  const reader = '22222222-2222-2222-2222-222222222222', sku = { family: 'A', name: 'standard' };
  await steps('2023-07-01', [['PUT', vault, east({ tenantId: tenant, sku, accessPolicies: [] })], ['PUT', `${vault}/accessPolicies/add`, policies(reader)], ['PUT', `${vault}/accessPolicies/replace`, policies(tenant)],
    ['PUT', `${vault}/accessPolicies/remove`, policies(tenant)], ['DELETE', vault], ['PUT', vault, east({ tenantId: tenant, sku, createMode: 'recover', accessPolicies: [] })]]);
  const account = storage('storageAccounts/stdifference'), container = `${account}/blobServices/default/containers/box`;
  await steps('2023-05-01', [['PUT', account, { location: 'eastus', kind: 'StorageV2', sku: { name: 'Standard_LRS' } }], ['GET', account], ['GET', account], ['GET', account], ['PATCH', account, { tags: { q: '1' } }],
    ['PUT', container, { properties: {} }], ['PUT', `${account}/blobServices/default`, { properties: { isVersioningEnabled: true } }]]);
  const lock = `${account}/providers/Microsoft.Authorization/locks/l`;
  await steps('2020-05-01', [['PUT', lock, { properties: { level: 'CanNotDelete' } }], ['DELETE', lock]]);
  const endpoint = network('privateEndpoints/pe'), zone = network('privateDnsZones/privatelink.blob.core.windows.net');
  await steps('2023-09-01', [['PUT', endpoint, east({ subnet: { id: subnet('b') }, privateLinkServiceConnections: [{ name: 'c', properties: { privateLinkServiceId: account, groupIds: ['blob'] } }] })]]);
  await steps('2020-06-01', [['PUT', zone, { location: 'global' }], ['PUT', `${zone}/virtualNetworkLinks/l`, { location: 'global', properties: { virtualNetwork: { id: network('virtualNetworks/net') }, registrationEnabled: false } }]]);
  await steps('2023-09-01', [['PUT', `${endpoint}/privateDnsZoneGroups/default`, { properties: { privateDnsZoneConfigs: [{ name: 'z', properties: { privateDnsZoneId: zone } }] } }],
    ['DELETE', `${endpoint}/privateDnsZoneGroups/default`], ['DELETE', endpoint]]);
  await steps('2020-06-01', [['PUT', `${zone}/A/x`, { properties: { ttl: 10, aRecords: [{ ipv4Address: '192.0.2.4' }] } }]]);
  await steps('2018-05-01', [['PUT', dns('dnsZones/example.com'), { location: 'global' }], ['PUT', dns('dnsZones/example.com/A/www'), { properties: { TTL: 10, ARecords: [{ ipv4Address: '192.0.2.4' }] } }],
    ['GET', dns('dnsZones/example.com')]]);
  await steps('2023-09-01', [
    ['PUT', network('natGateways/nat'), east({ publicIpAddresses: [{ id: network('publicIPAddresses/ip') }] }, { sku: { name: 'Standard' } })], ['GET', network('natGateways/nat')], ['GET', network('natGateways/nat')],
    ['PUT', subnet('b'), { properties: { addressPrefix: '10.0.2.0/24', natGateway: { id: network('natGateways/nat') } } }],
    ['PUT', network('virtualNetworks/far'), east({ addressSpace: { addressPrefixes: ['10.9.0.0/16'] } })],
    ['PUT', network('virtualNetworks/net/virtualNetworkPeerings/p'), { properties: { remoteVirtualNetwork: { id: network('virtualNetworks/far') } } }],
    ['PUT', network('virtualNetworks/far/virtualNetworkPeerings/p'), { properties: { remoteVirtualNetwork: { id: network('virtualNetworks/net') } } }],
    ['DELETE', network('virtualNetworks/far/virtualNetworkPeerings/p')],
  ]);
  const server = of('Sql')('servers/sqldifference'), cosmos = of('DocumentDB')('databaseAccounts/cosmosdifference');
  await steps('2023-05-01-preview', [['PUT', server, east({ administratorLogin: 'adm', administratorLoginPassword: password() })], ['PUT', `${server}/databases/d`, { location: 'eastus', sku: { name: 'S0' } }]]);
  await steps('2023-11-15', [['PUT', cosmos, east({ databaseAccountOfferType: 'Standard', locations: [{ locationName: 'eastus', failoverPriority: 0 }] })], ['PUT', `${cosmos}/sqlDatabases/d`, { properties: { resource: { id: 'd' } } }]]);
  const plan = { serverFarmId: web('serverfarms/p') }, site = web('sites/w'), app = web('staticSites/s');
  await steps('2023-12-01', [['PUT', web('serverfarms/p'), { location: 'eastus', kind: 'linux', sku: { name: 'P0v3' }, properties: { reserved: true } }], ['PUT', site, east(plan)], ['PUT', `${site}/config/appsettings`, { properties: { A: '1' } }],
    ['PUT', `${site}/config/web`, { properties: { alwaysOn: true } }], ['PUT', `${site}/slots/s`, east(plan)], ['POST', `${site}/slots/s/slotsswap`, { targetSlot: 'production' }],
    ['POST', `${site}/stop`], ['POST', `${site}/start`], ['PUT', app, { location: 'eastus2', sku: { name: 'Standard' }, properties: {} }], ['PUT', `${app}/config/appsettings`, { properties: { A: '1' } }], ['DELETE', site]]);
  await steps('2021-04-01', [['PUT', `${group}/providers/Microsoft.Resources/tags/default`, { properties: { tags: { z: '2' } } }]]);
  await steps('2022-09-01', [['DELETE', group]]);
  assert.equal(store.resources.size, 0);
});

test('a pool the cluster runtime reports is named once it changed, and an unnamed change is found', async () => {
  const store = new ResourceStore(), send = createReplayTransport({ store }), difference = stateDifference(store), cluster = kubernetes('managedClusters/k');
  await send('PUT', `${group}?api-version=2022-09-01`, { location: 'eastus' });
  await send('PUT', `${cluster}?api-version=2024-02-01`, east({ dnsPrefix: 'k', agentPoolProfiles: [{ name: 'p1', count: 1, vmSize: 'Standard_B2s', mode: 'System' }] }, { identity: { type: 'SystemAssigned' } }));
  const report = count => difference(() => store.updateAksRuntimePoolState(cluster, 'p1', { count }));
  const scaled = await report(3);
  assert.deepEqual([scaled.missing, [...scaled.named].sort()], [[], [`written ${cluster}`, `written ${cluster}/agentPools/p1`].map(item => item.toLowerCase()).sort()]);
  assert.equal((await report(3)).named.size, 0);
  const forgotten = await difference(() => { store.resources.get(cluster.toLowerCase()).tags = { a: '1' }; });
  assert.deepEqual(forgotten.missing, [`written ${cluster}`.toLowerCase()]);
});
