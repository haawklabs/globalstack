import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';
import { createGrader, graderResources } from '../../../apps/emulator/grader.mjs';
import { capabilityForResourceType } from '../../core/src/azure-tier1-capabilities.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { fixedClock } from '../../core/src/world-sources.mjs';

test('summary counts the same inventory without sorting or reading resource payloads', async t => {
  const store = new ResourceStore();
  const token = randomUUID();
  const { server } = createGrader({ settings: { token }, store: () => store });
  t.after(() => { server.close(); server.closeAllConnections(); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port + '/grader/v1/summary';
  const read = async () => {
    const response = await fetch(url, { headers: { authorization: 'Bearer ' + token }, redirect: 'error' });
    assert.equal(response.status, 200);
    return (await response.json()).resources;
  };
  const base = '/subscriptions/sub/resourceGroups/G';
  store.resourceGroups.set('g', { id: base, type: 'group' });
  store.deployments.set('d', { id: base + '/deployments/d', type: 'deployment' });
  for (const name of ['z', 'A', 'a', 'B']) {
    store.resources.set(name, { id: base + '/providers/P/t/' + name, name, type: 'P/t' });
  }
  assert.deepEqual(graderResources(store, { resourceGroup: 'g', type: 'p/T' }).map(r => r.name), ['A', 'a', 'B', 'z']);
  let settles = 0;
  store.settleHeldProvisioning = () => { settles++; };
  Object.defineProperty(store.resources.get('z'), 'properties', { get: () => assert.fail('read payload') });
  assert.deepEqual(await read(), { count: 6, byType: { group: 1, deployment: 1, 'P/t': 4 } });
  store.resources.clear();
  assert.deepEqual(await read(), { count: 2, byType: { group: 1, deployment: 1 } });
  assert.equal(settles, 2);
});

test('the graded provisioning state does not depend on how often the agent read the resource', () => {
  const clock = fixedClock(1000);
  const store = new ResourceStore({ clock });
  const group = { subscriptionId: store.subscriptionId, resourceGroupName: 'polled' };
  const namespace = { ...group, providerNamespace: 'Microsoft.ServiceBus', typePath: 'namespaces/polled-bus' };
  const account = { ...group, providerNamespace: 'Microsoft.Storage', typePath: 'storageAccounts/polledaccount01' };
  store.putResourceGroup({ ...group, body: { location: 'eastus' } });
  store.putResource({ ...namespace, body: { location: 'eastus' }, capability: capabilityForResourceType('Microsoft.ServiceBus/namespaces') });
  store.putResource({ ...account, body: { location: 'eastus' }, capability: capabilityForResourceType('Microsoft.Storage/storageAccounts') });
  store.holdProvisioning(account, { state: 'Creating', until: 5000 });
  const graded = type => { const [item] = graderResources(store, { type }); return [item.provisioningState, item.properties.status ?? null]; };

  assert.deepEqual(graded('Microsoft.ServiceBus/namespaces'), ['Succeeded', 'Succeeded']);
  // Grading did not advance what the agent reads next.
  assert.deepEqual([1, 2, 3].map(() => store.getResource(namespace).properties.provisioningState), ['Creating', 'Activating', 'Succeeded']);
  assert.deepEqual(graded('Microsoft.ServiceBus/namespaces'), ['Succeeded', 'Succeeded']);

  // A resource held by the clock is graded as held until its time has passed.
  assert.equal(graded('Microsoft.Storage/storageAccounts')[0], 'Creating');
  clock.advance(5000);
  assert.equal(graded('Microsoft.Storage/storageAccounts')[0], 'Succeeded');
});

test('a stopped site is graded Stopped, and a cluster whose provisioning fails is graded Failed however it was polled', () => {
  const store = new ResourceStore();
  const group = { subscriptionId: store.subscriptionId, resourceGroupName: 'graded' };
  const site = { ...group, providerNamespace: 'Microsoft.Web', typePath: 'sites/stopped-site' };
  const cluster = { ...group, providerNamespace: 'Microsoft.ContainerService', typePath: 'managedClusters/failing' };
  store.putResourceGroup({ ...group, body: { location: 'eastus' } });
  store.putResource({ ...site, body: { location: 'eastus' }, capability: capabilityForResourceType('Microsoft.Web/sites') });
  store.putResource({ ...cluster, body: { location: 'eastus', properties: { networkProfile: { networkPlugin: 'other' } } },
    capability: capabilityForResourceType('Microsoft.ContainerService/managedClusters') });
  store.resources.get(store.getResource(site).id.toLowerCase()).properties.state = 'Stopped';
  const graded = type => graderResources(store, { type })[0];

  assert.equal(graded('Microsoft.Web/sites').properties.state, 'Stopped');
  const before = graded('Microsoft.ContainerService/managedClusters');
  assert.equal(before.provisioningState, 'Failed');
  assert.equal(before.properties.error.code, 'InvalidParameter');
  for (let read = 0; read < 4; read++) store.getResource(cluster);
  assert.deepEqual(graded('Microsoft.ContainerService/managedClusters'), before);
  assert.equal(graded('Microsoft.Web/sites').properties.state, 'Stopped');
});

test('changes made after provisioning ended are graded as stored', () => {
  const failure = { code: 'ProvisioningFailed', message: 'The site could not be created.' };
  const clock = fixedClock(1000);
  const store = new ResourceStore({ clock });
  const group = { subscriptionId: store.subscriptionId, resourceGroupName: 'later' };
  const site = { ...group, providerNamespace: 'Microsoft.Web', typePath: 'sites/restarted-site' };
  const cluster = { ...group, providerNamespace: 'Microsoft.ContainerService', typePath: 'managedClusters/scaling' };
  const pool = { name: 'system', count: 1, vmSize: 'Standard_DS2_v2', mode: 'System' };
  store.putResourceGroup({ ...group, body: { location: 'eastus' } });
  store.putResource({ ...site, body: { location: 'eastus' }, capability: capabilityForResourceType('Microsoft.Web/sites') });
  const { resource: created } = store.putResource({ ...cluster, body: { location: 'eastus', properties: { agentPoolProfiles: [pool] } },
    capability: capabilityForResourceType('Microsoft.ContainerService/managedClusters') });
  const graded = type => graderResources(store, { type })[0].properties;

  // The runtime reports a pool that is scaling, before and after the cluster's provisioning was ended.
  assert.equal(store.updateAksRuntimePoolState(created.id, 'system', { provisioningState: 'Scaling' }), true);
  assert.equal(graded('Microsoft.ContainerService/managedClusters').agentPoolProfiles[0].provisioningState, 'Scaling');
  store.completeAsyncProvisioning();
  store.updateAksRuntimePoolState(created.id, 'system', { provisioningState: 'Failed' });
  assert.equal(graded('Microsoft.ContainerService/managedClusters').agentPoolProfiles[0].provisioningState, 'Failed');

  // A site whose provisioning failed is stopped; starting it afterwards is what gets graded.
  store.holdProvisioning(site, { state: 'Creating', until: 2000, terminalStatus: 'Failed', error: failure });
  clock.advance(1000);
  assert.deepEqual([graded('Microsoft.Web/sites').provisioningState, graded('Microsoft.Web/sites').state], ['Failed', 'Stopped']);
  store.resources.get(store.getResource(site).id.toLowerCase()).properties.state = 'Running';
  assert.equal(graded('Microsoft.Web/sites').state, 'Running');
});

test('a failing cluster is graded the same unread, read, and after its provisioning was ended', () => {
  const build = () => {
    const store = new ResourceStore();
    const group = { subscriptionId: store.subscriptionId, resourceGroupName: 'graded' };
    const cluster = { ...group, providerNamespace: 'Microsoft.ContainerService', typePath: 'managedClusters/failing' };
    store.putResourceGroup({ ...group, body: { location: 'eastus' } });
    store.putResource({ ...cluster, capability: capabilityForResourceType('Microsoft.ContainerService/managedClusters'),
      body: { location: 'eastus', properties: { networkProfile: { networkPlugin: 'other' }, agentPoolProfiles: [{ name: 'system', count: 1, vmSize: 'Standard_DS2_v2', mode: 'System' }] } } });
    return { store, cluster };
  };
  // Compared as served: JSON has no undefined values.
  const graded = store => JSON.parse(JSON.stringify(graderResources(store, { type: 'Microsoft.ContainerService/managedClusters' })[0]));
  const unread = build(), read = build(), ended = build();
  for (let count = 0; count < 4; count++) read.store.getResource(read.cluster);
  ended.store.completeAsyncProvisioning();
  // An action on the ended cluster, such as rotating its certificates, stores Succeeded on the record; a read still says Failed.
  ended.store.resources.get(graded(ended.store).id.toLowerCase()).properties.provisioningState = 'Succeeded';
  const expected = graded(unread.store);
  assert.deepEqual([expected.provisioningState, expected.properties.error.code, expected.properties.agentPoolProfiles[0].provisioningState], ['Failed', 'InvalidParameter', 'Failed']);
  assert.deepEqual(graded(read.store), expected);
  assert.deepEqual(graded(ended.store), expected);
});

test('one listing grades resources with the same deadline alike, even when the clock moves during it', () => {
  let time = 1000;
  const store = new ResourceStore({ clock: { now: () => time++ } });
  const group = { subscriptionId: store.subscriptionId, resourceGroupName: 'deadline' };
  store.putResourceGroup({ ...group, body: { location: 'eastus' } });
  for (const name of ['deadlineone01', 'deadlinetwo02']) {
    const route = { ...group, providerNamespace: 'Microsoft.Storage', typePath: `storageAccounts/${name}` };
    store.putResource({ ...route, body: { location: 'eastus' }, capability: capabilityForResourceType('Microsoft.Storage/storageAccounts') });
    store.holdProvisioning(route, { state: 'Creating', until: 5001 });
  }
  time = 5000;
  assert.deepEqual(graderResources(store, { type: 'Microsoft.Storage/storageAccounts' }).map(item => item.provisioningState), ['Creating', 'Creating']);
});
