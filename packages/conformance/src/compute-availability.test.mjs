import assert from 'node:assert/strict';
import test from 'node:test';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';

function profile() {
  return { eastus: { remainingVcpus: 8, families: { general: 4 }, sizes: {
    Standard_Test: { family: 'general', vcpus: 2 },
    Standard_Large: { family: 'large', vcpus: 16 },
    Standard_Restricted: { family: 'general', vcpus: 2, unavailable: true },
  } } };
}

async function client(t, computeAvailability) {
  const store = new ResourceStore();
  store.putResourceGroup(store.subscriptionId, 'apps', { location: 'eastus' });
  const server = createArmServer({ store, computeAvailability });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = 'http://127.0.0.1:' + server.address().port + '/subscriptions/' + store.subscriptionId
    + '/resourceGroups/apps/providers/Microsoft.Resources/deployments/check/validate?api-version=2025-04-01';
  return async (resources, validationLevel = 'Provider') => {
    const template = { $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#',
      contentVersion: '1.0.0.0', resources };
    const response = await fetch(url, { method: 'POST', headers: { authorization: 'Bearer globalstack-local-token',
      'content-type': 'application/json' }, body: JSON.stringify({ properties: { template, validationLevel, mode: 'Incremental' } }) });
    const body = await response.json();
    assert.equal(store.resources.size, 0);
    if (response.status === 200) return 'Succeeded';
    assert.equal(response.status, 400);
    assert.equal(body.error.code, 'InvalidTemplateDeployment');
    return body.error.details[0].code;
  };
}

const vm = (name, vmSize = 'Standard_Test') => ({ type: 'Microsoft.Compute/virtualMachines', apiVersion: '2024-03-01',
  name, location: 'East US', properties: { hardwareProfile: { vmSize } } });

test('compute capacity is local to one handler and each validation starts with the original quota', async t => {
  const snapshot = profile();
  const limited = await client(t, snapshot);
  const normal = await client(t);
  snapshot.eastus.families.general = 100;
  const three = [vm('one'), vm('two'), vm('three')];
  assert.deepEqual(await Promise.all([limited(three), normal(three), limited(three.slice(0, 2))]),
    ['QuotaExceeded', 'Succeeded', 'Succeeded']);
  assert.equal(await limited(three.slice(0, 2)), 'Succeeded');
  assert.equal(await limited([vm('large', 'Standard_Large')]), 'QuotaExceeded');
  assert.equal(await limited([vm('test', 'standard_restricted')]), 'SkuNotAvailable');
  assert.equal(await limited([vm('test', 'Standard_Restricted')], 'Template'), 'Succeeded');
  assert.equal(await limited([{ ...vm('test', 'Standard_Restricted'), location: 'westus' }]), 'Succeeded');
});

test('AKS quota sums all known pools and reports the cluster-specific error', async t => {
  const check = await client(t, profile());
  const pool = { name: 'system', mode: 'System', count: 1, vmSize: 'Standard_Test' };
  const cluster = { type: 'Microsoft.ContainerService/managedClusters', apiVersion: '2024-10-01',
    name: 'orders', location: 'eastus', identity: { type: 'SystemAssigned' },
    properties: { dnsPrefix: 'orders', agentPoolProfiles: [pool, { ...pool, name: 'user', mode: 'User', count: 2 }] } };
  assert.equal(await check([cluster], 'ProviderNoRbac'), 'ErrCode_InsufficientVCPUQuota');
  cluster.properties.agentPoolProfiles[1].count = 1;
  assert.equal(await check([cluster]), 'Succeeded');
  assert.equal(await check([vm('one'), cluster]), 'ErrCode_InsufficientVCPUQuota');
});

test('invalid or ambiguous compute settings fail at server creation', () => {
  const { eastus } = profile();
  const invalid = [
    { eastus, 'East US': eastus },
    { eastus: { ...eastus, families: { general: 0, GENERAL: 1 } } },
    { eastus: { ...eastus, remainingVcpus: -1 } },
    { eastus: { ...eastus, sizes: { bad: { family: 'general', vcpus: 0 } } } },
    { eastus: { ...eastus, sizes: { bad: { family: ' ', vcpus: 1 } } } },
  ];
  for (const computeAvailability of invalid) {
    assert.throws(() => createArmServer({ store: new ResourceStore(), computeAvailability }), TypeError);
  }
});

test('unknown disk and security settings do not imply an Azure size rejection', async t => {
  const check = await client(t, profile());
  const resource = vm('demo', 'Standard_Restricted');
  resource.properties.storageProfile = { osDisk: { createOption: 'Other' } };
  assert.equal(await check([resource]), 'Succeeded');
  resource.properties.storageProfile.osDisk.createOption = 'FromImage';
  assert.equal(await check([resource]), 'SkuNotAvailable');
  resource.properties.securityProfile = { securityType: 'Unknown' };
  assert.equal(await check([resource]), 'Succeeded');
});

test('unlisted families share only the regional budget and VM size restrictions do not block AKS', async t => {
  const snapshot = profile();
  snapshot.eastus.sizes.Standard_Unlisted = { family: 'other', vcpus: 4 };
  const check = await client(t, snapshot);
  assert.equal(await check([vm('a', 'Standard_Unlisted'), vm('b', 'Standard_Unlisted')]), 'Succeeded');
  assert.equal(await check([vm('a', 'Standard_Unlisted'), vm('b', 'Standard_Unlisted'), vm('c', 'Standard_Unlisted')]), 'QuotaExceeded');
  const pool = { name: 'system', mode: 'System', count: 1, vmSize: 'Standard_Restricted' };
  const cluster = { type: 'Microsoft.ContainerService/managedClusters', apiVersion: '2024-10-01',
    name: 'orders', location: 'eastus', identity: { type: 'SystemAssigned' },
    properties: { dnsPrefix: 'orders', agentPoolProfiles: [pool] } };
  assert.equal(await check([cluster]), 'Succeeded');
});
