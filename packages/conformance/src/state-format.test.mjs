import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { capabilityForResourceType } from '../../core/src/azure-tier1-capabilities.mjs';
import { parseState, restoreState, serializeState, stateFormat, stateFormatVersion, StateFormatError } from '../../core/src/state-format.mjs';
import { fixedClock } from '../../core/src/world-sources.mjs';
import { graderResources } from '../../../apps/emulator/grader.mjs';
import { replaceState } from '../../azure-control-plane/src/state-endpoint.mjs';

const subscriptionId = '00000000-0000-0000-0000-000000000000';
const group = `/subscriptions/${subscriptionId}/resourceGroups/state-check`;
const account = `${group}/providers/Microsoft.Storage/storageAccounts/statecheck01`;
const vault = `${group}/providers/Microsoft.KeyVault/vaults/kv-state-check01`;

async function withServer(t, store) {
  const server = createArmServer({ store });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const origin = `http://127.0.0.1:${server.address().port}`;
  return async (method, path, body, version = '2023-07-01') => {
    const response = await fetch(`${origin}${path}${path.includes('?') ? '&' : '?'}api-version=${version}`, { method,
      headers: { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  };
}

async function seeded(t) {
  const store = new ResourceStore();
  const call = await withServer(t, store);
  assert.ok((await call('PUT', group, { location: 'eastus', tags: { purpose: 'state' } }, '2022-09-01')).status < 300);
  assert.ok((await call('PUT', account, { location: 'eastus', kind: 'StorageV2', sku: { name: 'Standard_LRS' } }, '2023-05-01')).status < 300);
  assert.ok((await call('PUT', vault, { location: 'eastus', properties: { tenantId: subscriptionId, sku: { family: 'A', name: 'standard' }, accessPolicies: [] } })).status < 300);
  assert.ok((await call('PUT', `${group}/providers/Microsoft.KeyVault/vaults/kv-state-gone01`, { location: 'eastus', properties: { tenantId: subscriptionId, sku: { family: 'A', name: 'standard' }, accessPolicies: [] } })).status < 300);
  assert.equal((await call('DELETE', `${group}/providers/Microsoft.KeyVault/vaults/kv-state-gone01`)).status, 200);
  const deployment = await call('PUT', `${group}/providers/Microsoft.Resources/deployments/seed`, { properties: { mode: 'Incremental', template: {
    $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#', contentVersion: '1.0.0.0', resources: [],
    outputs: { answer: { type: 'string', value: 'forty-two' } } } } }, '2022-09-01');
  assert.ok(deployment.status < 300, JSON.stringify(deployment.body));
  return { store, call };
}

test('the state document names its format and version and survives a JSON round trip', async t => {
  const { store } = await seeded(t);
  const document = serializeState(store, { savedAt: '2026-12-09T00:00:00.000Z', generator: 'globalstack-azure/test' });
  assert.equal(document.format, stateFormat);
  assert.equal(document.version, stateFormatVersion);
  assert.equal(document.version, 1);
  assert.deepEqual(Object.keys(document), ['format', 'version', 'savedAt', 'generator', 'subscriptionId',
    'resourceGroups', 'resources', 'deployments', 'deploymentOperations', 'searchKeys', 'deletedVaults', 'resourceTimes']);
  assert.equal(JSON.stringify(JSON.parse(JSON.stringify(document))), JSON.stringify(document));
  assert.ok(document.resources.some(entry => entry.key === account.toLowerCase() && entry.value.id === account));
  assert.equal(document.deletedVaults.length, 1);
  assert.equal(document.calls, undefined);
  assert.equal(document.asyncOperations, undefined);
});

test('a restored store answers the same reads as the store that was saved', async t => {
  const { store, call } = await seeded(t);
  const paths = [[group, '2022-09-01'], [account, '2023-05-01'], [vault, '2023-07-01'], [`${group}/resources`, '2022-09-01'],
    [`${group}/providers/Microsoft.Resources/deployments/seed`, '2022-09-01'],
    [`/subscriptions/${subscriptionId}/providers/Microsoft.KeyVault/deletedVaults`, '2023-07-01']];
  // Read until the storage account has finished provisioning, so both stores are at rest.
  for (let round = 0; round < 8; round += 1) for (const [path, version] of paths) await call('GET', path, undefined, version);
  const before = [];
  assert.ok((await Promise.all(paths.map(([path, version]) => call('GET', path, undefined, version)))).every(result => result.status === 200));

  const restored = new ResourceStore();
  const saved = JSON.stringify(serializeState(store));
  for (const [path, version] of paths) before.push((await call('GET', path, undefined, version)));
  restoreState(restored, saved);
  const callRestored = await withServer(t, restored);
  for (const [index, [path, version]] of paths.entries()) assert.deepEqual(await callRestored('GET', path, undefined, version), before[index], path);
  assert.equal((await callRestored('PUT', `${group}/providers/Microsoft.KeyVault/vaults/kv-state-gone01`,
    { location: 'eastus', properties: { tenantId: subscriptionId, sku: { family: 'A', name: 'standard' }, accessPolicies: [] } })).status, 409);
});

test('restoring replaces what the store held and drops running operations and request history', () => {
  const source = new ResourceStore();
  source.putResourceGroup(subscriptionId, 'kept', { location: 'eastus' });
  const target = new ResourceStore();
  target.putResourceGroup(subscriptionId, 'dropped', { location: 'eastus' });
  target.asyncOperations.set('op', {});
  target.calls.push({});
  restoreState(target, serializeState(source));
  assert.deepEqual([...target.resourceGroups.values()].map(item => item.name), ['kept']);
  assert.equal(target.asyncOperations.size, 0);
  assert.equal(target.calls.length, 0);
  const saved = serializeState(source);
  restoreState(target, saved);
  [...target.resourceGroups.values()][0].tags = { changed: 'yes' };
  assert.notDeepEqual(saved.resourceGroups[0].value.tags, { changed: 'yes' });
});

test('a document this version cannot read is rejected with a reason', () => {
  const valid = serializeState(new ResourceStore());
  const rejects = (input, code, pattern) => assert.throws(() => parseState(input), error => {
    assert.ok(error instanceof StateFormatError);
    assert.equal(error.code, code);
    assert.match(error.message, pattern);
    return true;
  });
  rejects('{not json', 'InvalidStateFile', /not valid JSON/);
  rejects('[]', 'InvalidStateFile', /not a globalstack-state document/);
  rejects({ ...valid, format: 'something-else' }, 'InvalidStateFile', /not a globalstack-state document/);
  rejects({ ...valid, version: '1' }, 'InvalidStateFile', /no valid format version/);
  rejects({ ...valid, version: stateFormatVersion + 1 }, 'UnsupportedStateVersion', /format version 2; this GlobalStack reads up to version 1/);
  rejects({ ...valid, resources: {} }, 'InvalidStateFile', /section 'resources'/);
  rejects({ ...valid, resources: [{ key: 1, value: {} }] }, 'InvalidStateFile', /section 'resources'/);
  const { deletedVaults: _omitted, ...older } = valid;
  assert.equal(parseState(older).version, 1);
  const store = new ResourceStore();
  store.putResourceGroup(subscriptionId, 'kept', { location: 'eastus' });
  assert.throws(() => restoreState(store, { ...valid, version: 99 }), StateFormatError);
  assert.equal(store.resourceGroups.size, 1);
});

test('an entry whose value is not an object is rejected before anything is restored', async t => {
  const { store, call } = await seeded(t);
  const valid = serializeState(store);
  for (const section of ['resourceGroups', 'resources', 'deployments']) {
    for (const value of [null, 'text', 5, true, []]) {
      assert.throws(() => parseState({ ...valid, [section]: [{ key: 'x', value }] }), error => {
        assert.ok(error instanceof StateFormatError);
        assert.equal(error.code, 'InvalidStateFile');
        assert.match(error.message, new RegExp(`section '${section}'`));
        return true;
      }, `${section} with value ${JSON.stringify(value)}`);
    }
  }
  const refused = await call('PUT', '/_globalstack/state', { ...valid, resources: [{ key: 'x', value: null }] });
  assert.equal(refused.status, 400, JSON.stringify(refused.body));
  assert.equal(refused.body.error.code, 'InvalidStateFile');
  assert.equal((await call('GET', account, undefined, '2023-05-01')).status, 200);
});

test('a record without the fields that listings read is refused and the live state stays', async t => {
  const { store, call } = await seeded(t);
  const valid = serializeState(store);
  for (const [section, field, values] of [['resources', 'type', [7, null, undefined]], ['resources', 'id', [7, undefined]], ['resources', 'name', [7, undefined]],
    ['resources', 'properties', ['text', null, [], undefined]], ['resourceGroups', 'id', [7]], ['resourceGroups', 'name', [undefined]]]) {
    for (const value of values) {
      const document = structuredClone(valid);
      document[section][0].value[field] = value;
      const refused = await call('PUT', '/_globalstack/state', document);
      assert.deepEqual([refused.status, refused.body.error?.code], [400, 'InvalidStateFile'], `${section} ${field} ${value}`);
      assert.ok(refused.body.error.message.includes(`section '${section}' has an invalid entry '${valid[section][0].key}'`), refused.body.error.message);
      assert.throws(() => restoreState(store, document), StateFormatError);
    }
  }
  assert.deepEqual(serializeState(store, { savedAt: valid.savedAt }), valid);
  assert.equal((await call('GET', `${group}/resources`, undefined, '2021-04-01')).status, 200);
});

test('a document exported by the state endpoint is accepted and imports again', async t => {
  const { store, call } = await seeded(t);
  const exported = await call('GET', '/_globalstack/state');
  assert.equal(exported.status, 200);
  for (const section of ['resourceGroups', 'resources', 'deployments']) assert.ok(exported.body[section].length > 0, section);
  assert.equal(parseState(JSON.stringify(exported.body)).version, stateFormatVersion);
  const imported = await call('PUT', '/_globalstack/state', exported.body);
  assert.equal(imported.status, 200, JSON.stringify(imported.body));
  assert.equal(imported.body.resources, store.resources.size);
  assert.equal((await call('GET', account, undefined, '2023-05-01')).status, 200);
});

test('a held resource restored from a document still ends its hold, for the grader as for a read', () => {
  const source = new ResourceStore({ clock: fixedClock(1000) });
  const route = { subscriptionId: source.subscriptionId, resourceGroupName: 'held', providerNamespace: 'Microsoft.Storage', typePath: 'storageAccounts/heldaccount01' };
  source.putResourceGroup(route.subscriptionId, 'held', { location: 'eastus' });
  source.putResource({ ...route, body: { location: 'eastus' }, capability: capabilityForResourceType('Microsoft.Storage/storageAccounts') });
  source.holdProvisioning(route, { state: 'Creating', until: 5000 });
  const saved = JSON.parse(JSON.stringify(serializeState(source)));

  const clock = fixedClock(2000);
  const restored = new ResourceStore({ clock });
  restoreState(restored, saved);
  const graded = () => graderResources(restored, { type: 'Microsoft.Storage/storageAccounts' })[0].provisioningState;
  assert.equal(restored.heldProvisioning.size, 1);
  assert.equal(graded(), 'Creating');
  clock.advance(4000);
  assert.equal(graded(), 'Succeeded');
  assert.equal(restored.getResource(route).properties.provisioningState, 'Succeeded');
  assert.equal(restored.heldProvisioning.size, 0);
});

test('restoring replaces the holds the store was tracking', () => {
  const store = new ResourceStore({ clock: fixedClock(1000) });
  const route = { subscriptionId: store.subscriptionId, resourceGroupName: 'held', providerNamespace: 'Microsoft.Storage', typePath: 'storageAccounts/heldaccount02' };
  store.putResourceGroup({ subscriptionId: route.subscriptionId, resourceGroupName: 'held', body: { location: 'eastus' } });
  store.putResource({ ...route, body: { location: 'eastus' }, capability: capabilityForResourceType('Microsoft.Storage/storageAccounts') });
  store.holdProvisioning(route, { state: 'Creating', until: 5000 });
  assert.equal(store.heldProvisioning.size, 1);
  restoreState(store, serializeState(new ResourceStore()));
  assert.equal(store.heldProvisioning.size, 0);
});

test('a failed hold read after its time and before it was ended is restored like one that was never saved', () => {
  const failure = { code: 'ProvisioningFailed', message: 'The site could not be created.' };
  const build = () => {
    const clock = fixedClock(1000);
    const store = new ResourceStore({ clock });
    const group = { subscriptionId: store.subscriptionId, resourceGroupName: 'held' };
    const routes = [{ ...group, providerNamespace: 'Microsoft.Storage', typePath: 'storageAccounts/latefailed01' }, { ...group, providerNamespace: 'Microsoft.Web', typePath: 'sites/late-failed' }];
    store.putResourceGroup(group.subscriptionId, 'held', { location: 'eastus' });
    for (const route of routes) {
      const type = `${route.providerNamespace}/${route.typePath.split('/')[0]}`;
      store.putResource({ ...route, body: { location: 'eastus' }, capability: capabilityForResourceType(type) });
      store.holdProvisioning(route, { state: 'Creating', until: 5000, terminalStatus: 'Failed', error: failure });
    }
    clock.advance(5000);
    for (const route of routes) store.getResource(route);
    return { store, routes };
  };
  const ended = ({ store, routes }) => {
    store.settleHeldProvisioning();
    return routes.map(route => { const { provisioningState, state, error } = store.getResource(route).properties; return { provisioningState, state, error }; });
  };
  const saved = build();
  const restored = new ResourceStore({ clock: fixedClock(6000) });
  restoreState(restored, JSON.parse(JSON.stringify(serializeState(saved.store))));
  const expected = ended(build());
  assert.deepEqual(expected.map(item => [item.provisioningState, item.error]), [['Failed', failure], ['Failed', failure]]);
  assert.deepEqual(ended({ store: restored, routes: saved.routes }), expected);
});

test('a restored failed hold ends Failed with its error, and an ended hold is not ended a second time', () => {
  const failure = { code: 'ProvisioningFailed', message: 'The account could not be created.' };
  const source = new ResourceStore({ clock: fixedClock(1000) });
  const group = { subscriptionId: source.subscriptionId, resourceGroupName: 'held' };
  const account = { ...group, providerNamespace: 'Microsoft.Storage', typePath: 'storageAccounts/failedaccount01' };
  const site = { ...group, providerNamespace: 'Microsoft.Web', typePath: 'sites/stopped-site' };
  source.putResourceGroup(group.subscriptionId, 'held', { location: 'eastus' });
  source.putResource({ ...account, body: { location: 'eastus' }, capability: capabilityForResourceType('Microsoft.Storage/storageAccounts') });
  source.putResource({ ...site, body: { location: 'eastus' }, capability: capabilityForResourceType('Microsoft.Web/sites') });
  source.holdProvisioning(account, { state: 'Creating', until: 5000, terminalStatus: 'Failed', error: failure });
  source.holdProvisioning(site, { state: 'Creating', until: 500 });
  source.settleHeldProvisioning();
  // The site's hold has ended; it is then stopped, as the stop action does.
  const stored = source.resources.get(source.getResource(site).id.toLowerCase());
  assert.equal(stored.properties.state, 'Running');
  stored.properties.state = 'Stopped';

  const clock = fixedClock(2000);
  const restored = new ResourceStore({ clock });
  restoreState(restored, JSON.parse(JSON.stringify(serializeState(source))));
  assert.equal(restored.heldProvisioning.size, 1);
  clock.advance(4000);
  restored.settleHeldProvisioning();
  const failed = restored.getResource(account).properties;
  assert.deepEqual([failed.provisioningState, failed.error], ['Failed', failure]);
  assert.equal(restored.getResource(site).properties.state, 'Stopped');
});

test('ending provisioning does not start a stopped site', () => {
  const store = new ResourceStore();
  const site = { subscriptionId: store.subscriptionId, resourceGroupName: 'sites', providerNamespace: 'Microsoft.Web', typePath: 'sites/stopped-site' };
  store.putResourceGroup({ subscriptionId: site.subscriptionId, resourceGroupName: 'sites', body: { location: 'eastus' } });
  store.putResource({ ...site, body: { location: 'eastus' }, capability: capabilityForResourceType('Microsoft.Web/sites') });
  const stored = store.resources.get(store.getResource(site).id.toLowerCase());
  stored.properties.state = 'Stopped';
  store.completeAsyncProvisioning();
  assert.equal(store.getResource(site).properties.state, 'Stopped');
});

test('provisioning that was ended is not ended again by a sweep or another poll, restored or not', () => {
  const failure = { code: 'ProvisioningFailed', message: 'The site could not be created.' };
  const clock = fixedClock(1000);
  const store = new ResourceStore({ clock });
  const site = { subscriptionId: store.subscriptionId, resourceGroupName: 'held', providerNamespace: 'Microsoft.Web', typePath: 'sites/started-later' };
  store.putResourceGroup(site.subscriptionId, 'held', { location: 'eastus' });
  store.putResource({ ...site, body: { location: 'eastus' }, capability: capabilityForResourceType('Microsoft.Web/sites') });
  store.holdProvisioning(site, { state: 'Creating', until: 2000, terminalStatus: 'Failed', error: failure });
  clock.advance(1000);
  // Ended as an operation poll ends it, which leaves the hold tracked; the site is then started.
  store.completeAsyncProvisioning();
  const stored = store.resources.get(store.getResource(site).id.toLowerCase());
  assert.equal(stored.properties.state, 'Stopped');
  stored.properties.state = 'Running';
  const restored = new ResourceStore({ clock });
  restoreState(restored, JSON.parse(JSON.stringify(serializeState(store))));
  for (const each of [store, restored]) {
    each.settleHeldProvisioning();
    each.completeAsyncProvisioning();
    assert.equal(each.getResource(site).properties.state, 'Running');
    assert.equal(each.heldProvisioning.size, 0);
  }
});

test('importing a resource group no request can name says so and keeps the rest', async () => {
  const saved = new ResourceStore();
  for (const name of ['a/b', 'has space', 'plain']) saved.putResourceGroup(saved.subscriptionId, name, { location: 'eastus' });
  const store = new ResourceStore();
  const { resourceGroups, warnings } = await replaceState({ store, document: serializeState(saved) });
  assert.equal(resourceGroups, 3);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /'a\/b' was loaded, but no request can name it/);
});
