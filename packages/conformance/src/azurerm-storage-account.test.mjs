import { createReplayTransport } from './arm-replay-transport.mjs';
import { restoreState, serializeState } from '../../core/src/state-format.mjs';
import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { test } from 'node:test';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { createStorageDataPlaneRouter } from '../../azure-data-plane/src/storage-router.mjs';
import { seededRandom } from '../../core/src/world-sources.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { localStorageEndpoints, storageAccountFromHost, storageEndpointSuffix, storageEndpointSuffixFor, storageServiceFromHost } from '../../core/src/storage-endpoints.mjs';
import { storageExchange } from './support/storage-http.mjs';

const azureHostMentions = value => JSON.stringify(value).split('core.windows.net').length - 1;

const subscriptionId = '00000000-0000-0000-0000-000000000000';
const groupName = 'storage-check';
const accountName = 'stazurermcheck01';
const accountKey = Buffer.alloc(64, 7).toString('base64');
const accountPath = `/subscriptions/${subscriptionId}/resourceGroups/${groupName}/providers/Microsoft.Storage/storageAccounts/${accountName}`;
const api = 'api-version=2025-08-01';

// `suffix` stands for GLOBALSTACK_STORAGE_ENDPOINT_SUFFIX; leaving it out is the default configuration.
async function fixture(t, { suffix = null } = {}) {
  const store = new ResourceStore();
  store.putResourceGroup(subscriptionId, groupName, { location: 'eastus' });
  const router = createStorageDataPlaneRouter({ store, ...(suffix ? { endpointSuffix: suffix } : {}) });
  router.registerStorageAccount({ accountName, accountKey });
  const server = createArmServer({ store, storageEndpointSuffix: suffix, storageHostHandler: req => router.suffixHostHandler(req) });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const port = server.address().port;
  const origin = `http://127.0.0.1:${port}`;
  async function arm(method, path, { body, headers = {} } = {}) {
    const response = await fetch(`${origin}${path}`, {
      method, headers: { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json', ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  }
  const created = await arm('PUT', `${accountPath}?${api}`, { body: { location: 'eastus', kind: 'StorageV2', sku: { name: 'Standard_LRS' } } });
  assert.ok([200, 202].includes(created.status), `account PUT answered ${created.status}`);
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if ((await arm('GET', `${accountPath}?${api}`)).body?.properties?.provisioningState === 'Succeeded') break;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  const data = (surface, method, path, host) => storageExchange({ account: accountName, key: accountKey, origin, surface, method, path,
    ...(host ? { headers: { host } } : {}) });
  return { arm, data, origin, port, router, store };
}

test('an ARM container read reports private access by default', async t => {
  const { arm } = await fixture(t);
  const path = `${accountPath}/blobServices/default/containers/privatecontainer?${api}`;
  const created = await arm('PUT', path, { body: { properties: { metadata: { stage: 'initial' } } } });
  assert.equal(created.status, 201);
  const read = await arm('GET', path);
  assert.equal(read.status, 200);
  assert.equal(read.body.properties.publicAccess, 'None');
  assert.deepEqual(read.body.properties.metadata, { stage: 'initial' });
});

const shareDeployment = `${accountPath.split('/providers/')[0]}/providers/Microsoft.Resources/deployments/share`;
const deploymentPath = `${shareDeployment}?api-version=2022-09-01`;

function shareTemplate(properties, fields = {}) {
  return { properties: { mode: 'Incremental', template: {
    $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#',
    contentVersion: '1.0.0.0',
    resources: [{ type: 'Microsoft.Storage/storageAccounts/fileServices/shares', apiVersion: api.split('=')[1],
      name: `${accountName}/default/docs`, properties, ...fields }],
  } } };
}

test('share PATCH preserves omitted settings and rejects invalid changes', async t => {
  const { arm } = await fixture(t);
  const path = `${accountPath}/fileServices/default/shares/docs?${api}`;
  const patch = properties => arm('PATCH', path, { body: { properties } });
  assert.equal((await patch({ shareQuota: 100 })).status, 404);
  await arm('PUT', path, { body: { properties: { shareQuota: 50, accessTier: 'Cool' } } });
  const updated = await patch({ shareQuota: 100, metadata: { team: 'ops' } });
  assert.equal(updated.status, 200);
  assert.equal(updated.body.properties.accessTier, 'Cool');
  const read = await patch({ accessTier: 'Hot' });
  assert.equal(read.body.properties.shareQuota, 100);
  assert.deepEqual(read.body.properties.metadata, { team: 'ops' });
  assert.match((await arm('PATCH', path, { body: { tags: {} } })).body.error.message, /supports only properties\.$/);
  const changed = await patch({ enabledProtocols: 'NFS' });
  assert.deepEqual([changed.status, changed.body.error.code], [400, 'InvalidHeaderValue']);
  for (const properties of [{ shareQuota: 0 }, { accessTier: 'bad' }, { enabledProtocols: 'FTP' }]) {
    await arm('PUT', deploymentPath, { body: shareTemplate(properties) });
    assert.match(JSON.stringify((await arm('GET', deploymentPath)).body), /"provisioningState":"Failed".*InvalidHeaderValue/);
    for (const refused of [await patch(properties), await arm('PUT', path, { body: { properties } })]) {
      assert.deepEqual([refused.status, refused.body.error.code], [400, 'InvalidHeaderValue']);
    }
    assert.deepEqual((await arm('GET', path)).body, read.body);
  }
});

test('share PUT and deployment keep the creation protocol while updating quota', async t => {
  const { arm, store } = await fixture(t);
  const id = `${accountPath}/fileServices/default/shares/docs`;
  const path = `${id}?${api}`;
  const put = properties => arm('PUT', path, { body: { properties } });
  assert.equal((await put({ enabledProtocols: 'NFS' })).body.properties.enabledProtocols, 'NFS');
  const updated = await put({ enabledProtocols: 'SMB', shareQuota: 100 });
  assert.equal(updated.status, 200);
  assert.equal(updated.body.properties.enabledProtocols, 'NFS');
  const read = (await arm('GET', path)).body;
  assert.equal(read.properties.enabledProtocols, 'NFS');
  assert.equal(read.properties.shareQuota, 100);

  const body = shareTemplate({ enabledProtocols: 'SMB', shareQuota: 200 });
  assert.equal((await arm('POST', `${shareDeployment}/validate?api-version=2022-09-01`, { body })).status, 200);
  assert.deepEqual((await arm('GET', path)).body, read);
  await arm('PUT', deploymentPath, { body });
  assert.equal((await arm('GET', deploymentPath)).body.properties.provisioningState, 'Succeeded');
  const deployed = (await arm('GET', path)).body.properties;
  assert.equal(deployed.enabledProtocols, 'NFS');
  assert.equal(deployed.shareQuota, 200);
  assert.equal(store.resources.get(id.toLowerCase()).properties.enabledProtocols, 'NFS');
  assert.equal((await put({ enabledProtocols: null })).body.properties.enabledProtocols, 'NFS');
});

test('a default SMB share stays SMB and invalid writes leave it unchanged', async t => {
  const { arm, store } = await fixture(t);
  const path = `${accountPath}/fileServices/default/shares/docs?${api}`;
  await arm('PUT', path, { body: { properties: { shareQuota: 50 } } });
  const update = await arm('PUT', path, { body: { properties: { enabledProtocols: 'NFS' } } });
  assert.equal(update.status, 200);
  const read = (await arm('GET', path)).body;
  assert.equal(read.properties.enabledProtocols, 'SMB');
  for (const body of [null, [], { properties: false }, { properties: { enabledProtocols: false, shareQuota: 100 } },
    { properties: { enabledProtocols: 'NFS', accessTier: false, shareQuota: 100 } },
    { properties: { enabledProtocols: '', shareQuota: 100 } }, { properties: { enabledProtocols: 'NFS', metadata: false, shareQuota: 100 } },
    { properties: { enabledProtocols: 'NFS', metadata: { team: false }, shareQuota: 100 } },
    ...[{ location: [] }, { sku: 5 }, { sku: { name: [] } }, { identity: 42 }, { identity: { type: 5 } }, { tags: { team: 1 } }].map(change => ({ properties: { enabledProtocols: 'NFS', shareQuota: 100 }, ...change }))]) {
    for (const method of ['PUT', 'PATCH']) {
      assert.equal((await arm(method, path, { body })).status, 400);
      assert.deepEqual((await arm('GET', path)).body, read);
    }
  }
  for (const properties of [{ enabledProtocols: '' }, { metadata: { team: false } }]) {
    assert.equal((await arm('POST', `${shareDeployment}/validate?api-version=2022-09-01`, { body: shareTemplate(properties) })).status, 400);
  }
  for (const fields of [{ sku: 5 }, { sku: { tier: 3 } }, { kind: 5 }, { identity: { type: 4 } }, { tags: { team: 5 } }, { properties: false }]) {
    const validated = await arm('POST', `${shareDeployment}/validate?api-version=2022-09-01`, { body: shareTemplate({}, fields) });
    assert.equal(validated.status, 400, JSON.stringify(fields));
  }
  await arm('PUT', deploymentPath, { body: shareTemplate({ enabledProtocols: '', shareQuota: 100 }) });
  assert.equal((await arm('GET', path)).body.properties.shareQuota, 50);
  const scope = accountPath.split('/providers/')[0] + '/providers/Microsoft.Authorization/', version = '?api-version=2023-04-01';
  const define = value => arm('PUT', scope.replace(/\/resourceGroups\/[^/]+/, '') + 'policyDefinitions/protocol' + version, { body: { properties: { mode: 'All', policyRule: {
    if: { field: 'type', equals: 'Microsoft.Storage/storageAccounts/fileServices/shares' },
    then: { effect: 'modify', details: { roleDefinitionIds: ['/providers/Microsoft.Authorization/roleDefinitions/17d1049b-9a84-46fb-8f53-869881c3d3ab'],
      operations: [{ operation: 'addOrReplace', field: 'Microsoft.Storage/storageAccounts/fileServices/shares/enabledProtocols', value }] } } } } } });
  await define('');
  await arm('PUT', scope + 'policyAssignments/protocol' + version, { body: { location: 'eastus', identity: { type: 'SystemAssigned' },
    properties: { policyDefinitionId: scope.replace(/\/resourceGroups\/[^/]+/, '') + 'policyDefinitions/protocol' } } });
  const refused = await arm('PUT', path, { body: { properties: { shareQuota: 100 } } });
  assert.equal(refused.status, 400, JSON.stringify(refused.body));
  assert.equal((await arm('GET', path)).body.properties.shareQuota, 50);
  await define('NFS');
  assert.equal((await arm('PUT', path, { body: { properties: { enabledProtocols: 'FTP', shareQuota: 100 } } })).status, 400);
  assert.equal((await arm('GET', path)).body.properties.shareQuota, 50);
  const definition = scope.replace(/\/resourceGroups\/[^/]+/, '') + 'policyDefinitions/protocol' + version;
  await arm('PUT', definition, { body: { properties: { mode: 'All', policyRule: {
    if: { allOf: [{ field: 'type', equals: 'Microsoft.Storage/storageAccounts/fileServices/shares' },
      { field: 'Microsoft.Storage/storageAccounts/fileServices/shares/enabledProtocols', notEquals: 'NFS' }] }, then: { effect: 'deny' } } } } });
  const denied = await arm('PUT', path, { body: { properties: { enabledProtocols: 'NFS', shareQuota: 123 } } });
  assert.equal(denied.status, 403, JSON.stringify(denied.body));
  await define('NFS');
  const stopped = await arm('PUT', path, { body: { properties: { shareQuota: 123 } } });
  assert.equal(stopped.status, 400, JSON.stringify(stopped.body));
  assert.equal((await arm('GET', path)).body.properties.shareQuota, 50);
  await arm('DELETE', scope + 'policyAssignments/protocol' + version);
  const stored = store.resources.get(path.split('?')[0].toLowerCase());
  store.change(stored, { properties: { ...stored.properties, enabledProtocols: false } });
  assert.equal((await arm('PATCH', path, { body: { properties: { shareQuota: 60 } } })).status, 200);
  await arm('PUT', path, { body: { properties: { metadata: { team: 'a' } } } });
  assert.equal((await arm('PUT', path, { body: { properties: { enabledProtocols: 'NFS', metadata: null } } })).status, 200);
  assert.deepEqual(store.resources.get(path.split('?')[0].toLowerCase()).properties.metadata, { team: 'a' });
  // A policy cannot change a protocol that is stored malformed, and one that adds a tag does not check it again.
  await define('NFS');
  await arm('PUT', scope + 'policyAssignments/protocol' + version, { body: { location: 'eastus', identity: { type: 'SystemAssigned' }, properties: { policyDefinitionId: definition.split('?')[0] } } });
  assert.equal((await arm('PUT', path, { body: { properties: { shareQuota: 70 } } })).status, 400);
  assert.equal((await arm('GET', path)).body.properties.shareQuota, 60);
  await arm('PUT', definition, { body: { properties: { mode: 'All', policyRule: { if: { field: 'type', equals: 'Microsoft.Storage/storageAccounts/fileServices/shares' },
    then: { effect: 'append', details: [{ field: 'Microsoft.Storage/storageAccounts/fileServices/shares/accessTier', value: 'Hot' }] } } } } });
  const appended = await arm('PUT', path, { body: { properties: { enabledProtocols: 'NFS', shareQuota: 70 } } });
  assert.equal(appended.status, 200, JSON.stringify(appended.body));
  // A deployment is held to the same protocol as a write.
  store.change(store.resources.get(path.split('?')[0].toLowerCase()), { properties: { ...stored.properties, enabledProtocols: 'SMB' } });
  await arm('PUT', definition, { body: { properties: { mode: 'All', policyRule: {
    if: { field: 'Microsoft.Storage/storageAccounts/fileServices/shares/enabledProtocols', equals: 'NFS' }, then: { effect: 'deny' } } } } });
  const deployed = await arm('PUT', deploymentPath, { body: shareTemplate({ enabledProtocols: 'NFS', shareQuota: 80 }) });
  assert.ok(deployed.status < 300, JSON.stringify(deployed.body));
  const finished = (await arm('GET', deploymentPath)).body.properties;
  assert.equal(finished.provisioningState, 'Succeeded', JSON.stringify(finished));
  const { shareQuota, enabledProtocols } = (await arm('GET', path)).body.properties;
  assert.deepEqual([shareQuota, enabledProtocols], [80, 'SMB']);
  // What a policy leaves alone is not checked again.
  const share = store.resources.get(path.split('?')[0].toLowerCase());
  store.change(share, { tags: { legacy: 1 }, properties: { ...share.properties, metadata: { legacy: 1 } } });
  await arm('PUT', definition, { body: { properties: { mode: 'All', policyRule: { if: { field: 'type', equals: 'Microsoft.Storage/storageAccounts/fileServices/shares' },
    then: { effect: 'append', details: [{ field: 'tags.team', value: 'ops' }] } } } } });
  const added = await arm('PATCH', path, { body: { properties: { shareQuota: 80 } } });
  assert.equal(added.status, 200, JSON.stringify(added.body));
  store.change(store.resources.get(share.id.toLowerCase()), { tags: {}, properties: { ...share.properties, metadata: undefined } });
  // Policy sees an invalid protocol as sent, before the deployment writes anything.
  await arm('PUT', definition, { body: { properties: { mode: 'All', policyRule: {
    if: { field: 'Microsoft.Storage/storageAccounts/fileServices/shares/enabledProtocols', equals: 'FTP' }, then: { effect: 'deny' } } } } });
  assert.equal((await arm('PUT', deploymentPath, { body: shareTemplate({ enabledProtocols: 'FTP', shareQuota: 81 }) })).status, 400);
  assert.equal((await arm('PUT', path, { body: { properties: { enabledProtocols: 'FTP', shareQuota: 81 } } })).body.error.code, 'RequestDisallowedByPolicy');
  assert.equal((await arm('GET', path)).body.properties.shareQuota, 80);
  await arm('PUT', definition, { body: { properties: { mode: 'All', policyRule: { if: { field: 'type', equals: 'Microsoft.Storage/storageAccounts/fileServices/shares' },
    then: { effect: 'modify', details: { roleDefinitionIds: ['/providers/Microsoft.Authorization/roleDefinitions/17d1049b-9a84-46fb-8f53-869881c3d3ab'],
      operations: [{ operation: 'addOrReplace', field: 'tags.team', value: 42 }] } } } } } });
  assert.equal((await arm('PUT', path, { body: { properties: { shareQuota: 90 } } })).status, 400);
  assert.equal((await arm('GET', path)).body.properties.shareQuota, 80);
});

test('default storage lists omit container and share metadata without changing individual reads', async t => {
  const { arm } = await fixture(t);
  for (const [collection, include] of [
    ['blobServices/default/containers', false],
    ['fileServices/default/shares', false],
    ['queueServices/default/queues', true],
  ]) {
    const base = `${accountPath}/${collection}`;
    const path = `${base}/sample?api-version=2024-01-01`;
    const metadata = { stage: 'sample' };
    const created = await arm('PUT', path, { body: { properties: { metadata } } });
    assert.ok([200, 201].includes(created.status));
    const listing = await arm('GET', `${base}?api-version=2024-01-01`);
    assert.equal(listing.status, 200);
    assert.equal(listing.body.value.length, 1);
    assert.deepEqual(listing.body.value[0].properties.metadata, include ? metadata : undefined);
    assert.deepEqual((await arm('GET', path)).body.properties.metadata, metadata);
  }
});

test('the storage endpoint suffix is off by default and must be a DNS name', () => {
  assert.equal(storageEndpointSuffix({}), null);
  assert.equal(storageEndpointSuffix({ GLOBALSTACK_STORAGE_ENDPOINT_SUFFIX: ' .LocalHost ' }), 'localhost');
  assert.equal(storageEndpointSuffix({ GLOBALSTACK_STORAGE_ENDPOINT_SUFFIX: 'storage.emulator.internal' }), 'storage.emulator.internal');
  for (const value of ['localhost:4770', 'https://localhost', 'local host', 'a..b']) {
    assert.throws(() => storageEndpointSuffix({ GLOBALSTACK_STORAGE_ENDPOINT_SUFFIX: value }), /DNS name/, value);
  }
});

test('storage hostnames resolve to an account under core.windows.net and under the configured suffix only', () => {
  assert.equal(storageAccountFromHost('Acct.blob.core.windows.net:443', 'blob'), 'acct');
  assert.equal(storageAccountFromHost('acct.blob.localhost:4770', 'blob', 'localhost'), 'acct');
  assert.equal(storageAccountFromHost('acct.blob.localhost', 'blob'), null);
  assert.equal(storageAccountFromHost('acct.queue.localhost', 'blob', 'localhost'), null);
  assert.equal(storageAccountFromHost('.blob.localhost', 'blob', 'localhost'), null);
  assert.equal(storageServiceFromHost('acct.queue.localhost:4770', 'localhost'), 'queue');
  assert.equal(storageServiceFromHost('localhost:4770', 'localhost'), null);
  assert.equal(storageServiceFromHost('a.b.c.localhost', 'localhost'), null);
  assert.equal(storageServiceFromHost('acct.blob.core.windows.net', 'localhost'), null);
  assert.equal(storageServiceFromHost('acct.blob.localhost', null), null);
});

test('local storage endpoints keep the caller origin scheme and port and leave other values alone', () => {
  const endpoints = { blob: 'https://acct.blob.core.windows.net/', dfs: 'https://acct.dfs.core.windows.net/',
    microsoftEndpoints: { queue: 'https://acct-microsoftrouting.queue.core.windows.net/' }, other: 'https://example.test/' };
  assert.deepEqual(localStorageEndpoints(endpoints, 'https://localhost:4771', 'localhost'), {
    blob: 'https://acct.blob.localhost:4771/', dfs: 'https://acct.dfs.localhost:4771/',
    microsoftEndpoints: { queue: 'https://acct-microsoftrouting.queue.localhost:4771/' }, other: 'https://example.test/' });
  assert.equal(localStorageEndpoints(endpoints, 'http://emulator.internal', 'emulator.internal').blob, 'http://acct.blob.emulator.internal/');
});

test('without a suffix other clients keep Azure storage hostnames and the metadata document still points at the emulator', async t => {
  const { arm, port } = await fixture(t);
  const account = await arm('GET', `${accountPath}?${api}`);
  assert.equal(account.body.properties.primaryEndpoints.blob, `https://${accountName}.blob.core.windows.net/`);
  assert.equal((await arm('GET', '/metadata/endpoints?api-version=2022-09-01')).body.suffixes.storage, `localhost:${port}`);
});

test('with a suffix every storage endpoint in an ARM body points back at the origin the caller used', async t => {
  const { arm, port } = await fixture(t, { suffix: 'emulator.test' });
  const expected = (scheme, service) => `${scheme}://${accountName}.${service}.emulator.test:${port}/`;
  const direct = await arm('GET', `${accountPath}?${api}`);
  for (const service of ['blob', 'queue', 'table', 'file', 'web', 'dfs']) {
    assert.equal(direct.body.properties.primaryEndpoints[service], expected('http', service), service);
  }
  const forwarded = { headers: { 'x-forwarded-proto': 'https' } };
  assert.equal((await arm('GET', `${accountPath}?${api}`, forwarded)).body.properties.primaryEndpoints.blob, expected('https', 'blob'));
  const listed = await arm('GET', `/subscriptions/${subscriptionId}/resourceGroups/${groupName}/providers/Microsoft.Storage/storageAccounts?${api}`, forwarded);
  assert.equal(listed.body.value[0].properties.primaryEndpoints.queue, expected('https', 'queue'));
  const updated = await arm('PUT', `${accountPath}?${api}`, { ...forwarded, body: { location: 'eastus', kind: 'StorageV2', sku: { name: 'Standard_LRS' }, tags: { stage: 'two' } } });
  assert.equal(azureHostMentions(updated.body), 0);
  assert.equal((await arm('GET', '/metadata/endpoints?api-version=2022-09-01', forwarded)).body.suffixes.storage, `emulator.test:${port}`);
});

test('refused storage account PUTs leave provisioning pending', async () => {
  const store = new ResourceStore(), arm = createReplayTransport({ store });
  store.putResourceGroup(subscriptionId, groupName, { location: 'eastus' });
  const put = name => arm('PUT', accountPath + '?' + api, { location: 'eastus', kind: 'StorageV2', sku: { name } });
  await put('Standard_LRS');
  const account = () => store.resources.get(accountPath.toLowerCase());
  const before = structuredClone(account());
  assert.equal(before.properties.provisioningState, 'Creating');
  for (let i = 0; i < 2; i++) assert.equal((await put('Standard_ZRS')).status, 501);
  assert.equal((await arm('PUT', accountPath + '?' + api, { location: 'eastus', sku: { name: false } })).status, 501);
  assert.deepEqual(account(), before);
  assert.equal((await arm('PUT', accountPath + '?' + api, { location: 'eastus', sku: null })).status, 200);
  assert.equal(account().sku.name, 'Standard_LRS');
  const nested = await arm('PUT', accountPath + 'odd?' + api, { location: 'eastus', properties: { sku: { name: { toString: null } } } });
  assert.equal(nested.status, 202);
});

test('geo redundancy follows the account SKU and known region pair', async () => {
  const store = new ResourceStore(), arm = createReplayTransport({ store });
  store.putResourceGroup(subscriptionId, groupName, { location: 'eastus' });
  for (const [sku, location] of [['GRS', 'eastus'], ['RAGRS', 'eastus'], ['GZRS', 'eastus'], ['RAGZRS', 'eastus'], ['RAGRS', 'italynorth']]) {
    const name = accountName + (location === 'eastus' ? sku.toLowerCase() : 'unpaired');
    const path = accountPath.replace(accountName, name) + '?' + api;
    await arm('PUT', path, { location, kind: 'StorageV2', sku: { name: 'Standard_' + sku } });
    for (let i = 0; i < 4; i++) await arm('GET', path);
    const { properties } = (await arm('GET', path)).body;
    assert.equal(properties.secondaryLocation, location === 'eastus' ? 'westus' : undefined);
    assert.equal(properties.statusOfSecondary, location === 'eastus' ? 'available' : undefined);
    if (location === 'eastus' && sku.startsWith('RA')) assert.equal(properties.secondaryEndpoints.blob, `https://${name}-secondary.blob.core.windows.net/`);
    else assert.equal(properties.secondaryEndpoints, undefined);
    if (location === 'italynorth') {
      const stored = store.resources.get(path.split('?')[0].toLowerCase());
      store.change(stored, { properties: { ...stored.properties, secondaryLocation: 'kept', statusOfSecondary: 'available' } });
      assert.equal((await arm('PATCH', path, { tags: { team: 'core' } })).body.properties.secondaryLocation, 'kept');
    }
    const updated = await arm('PATCH', path, { sku: { name: sku.includes('Z') ? 'Standard_ZRS' : 'Standard_LRS' } });
    assert.equal(updated.status, 200);
    for (const field of ['secondaryLocation', 'statusOfSecondary', 'secondaryEndpoints']) assert.ok(!(field in updated.body.properties));
  }
});

test('a storage account sends a stored null SKU name back', async () => {
  const store = new ResourceStore(), arm = createReplayTransport({ store }), path = `${accountPath}?${api}`;
  store.putResourceGroup(subscriptionId, groupName, { location: 'eastus' });
  await arm('PUT', path, { location: 'eastus', kind: 'StorageV2', sku: { name: null } });
  for (let i = 0; i < 4; i++) await arm('GET', path);
  const { sku } = (await arm('GET', path)).body;
  const patched = await arm('PATCH', path, { sku, tags: { team: 'ops' } });
  assert.equal(patched.status, 200, JSON.stringify(patched.body));
  assert.deepEqual(patched.body.tags, { team: 'ops' });
});

test('storage account PUT and PATCH keep redundancy changes within the group supported by the kind', async () => {
  const store = new ResourceStore(), arm = createReplayTransport({ store });
  store.putResourceGroup(subscriptionId, groupName, { location: 'eastus' });
  for (const kind of ['StorageV2', 'Storage']) {
    const path = accountPath.replace(accountName, kind.toLowerCase()) + '?' + api;
    const put = name => arm('PUT', path, { location: 'eastus', kind, sku: { name } });
    await put('Standard_ZRS');
    for (let i = 0; i < 4; i++) await arm('GET', path);
    assert.deepEqual((await arm('GET', path)).body.sku, { name: 'Standard_ZRS', tier: 'Standard' });
    const patch = await arm('PATCH', path, { sku: { name: 'Standard_GZRS' } });
    assert.equal(patch.status, kind === 'StorageV2' ? 200 : 501);
    if (kind === 'StorageV2') {
      assert.deepEqual(patch.body.sku, { name: 'Standard_GZRS', tier: 'Standard' });
      assert.deepEqual((await put('Standard_RAGZRS')).body.sku, { name: 'Standard_RAGZRS', tier: 'Standard' });
      assert.equal((await arm('PUT', path, { location: 'eastus', kind, properties: { sku: { name: 'Premium_LRS' } } })).status, 501);
      const read = (await arm('GET', path)).body;
      assert.deepEqual((await arm('PATCH', path, { sku: read.sku, tags: { team: 'ops' } })).body.sku, read.sku);
      assert.deepEqual((await arm('PATCH', path, { sku: { name: 'Standard_ZRS', tier: 'Standard' } })).body.sku, { name: 'Standard_ZRS', tier: 'Standard' });
      assert.equal((await arm('PATCH', path, { sku: { name: 'Standard_GZRS', tier: 'Premium' } })).status, 501);
      assert.equal((await arm('PATCH', path, { sku: { name: { toString: 1 }, tier: 'Standard' } })).status, 400);
      assert.equal((await arm('PUT', path, { location: 'eastus', kind, sku: {}, properties: {} })).status, 501);
      const kept = (await arm('PUT', path, { location: 'eastus', properties: {} })).body;
      assert.deepEqual([kept.sku, kept.kind], [{ name: 'Standard_ZRS', tier: 'Standard' }, kind]);
      const nested = await arm('PUT', path, { location: 'eastus', kind, properties: { sku: { name: 'Standard_RAGZRS' } } });
      assert.deepEqual([nested.body.sku, nested.body.properties.sku], [{ name: 'Standard_RAGZRS', tier: 'Standard' }, undefined]);
    }
    assert.equal((await put('Standard_LRS')).status, 501);
    assert.equal((await arm('GET', path)).body.sku.name, kind === 'StorageV2' ? 'Standard_RAGZRS' : 'Standard_ZRS');
    const stored = store.resources.get(path.split('?')[0].toLowerCase());
    stored.sku.family = 'kept';
    assert.equal((await arm('PATCH', path, { sku: { name: stored.sku.name } })).body.sku.family, 'kept');
    delete store.resources.get(path.split('?')[0].toLowerCase()).sku;
    const tagged = await arm('PATCH', path, { tags: { team: 'web' } });
    assert.deepEqual([tagged.status, tagged.body.sku], [200, undefined]);
  }
});

test('storage SKU changes ignore kind casing and refuse nonstring kinds', async () => {
  const store = new ResourceStore(), arm = createReplayTransport({ store });
  store.putResourceGroup(subscriptionId, groupName, { location: 'eastus' });
  for (const kind of ['storagev2', ['StorageV2']]) {
    const path = accountPath + (Array.isArray(kind) ? 'array' : '') + '?' + api;
    const put = (kind, name) => arm('PUT', path, { location: 'eastus', kind, sku: { name } });
    await put(kind, 'Standard_LRS');
    for (let i = 0; i < 4; i++) await arm('GET', path);
    const patch = await arm('PATCH', path, { sku: { name: 'Standard_GRS' } });
    if (Array.isArray(kind)) {
      assert.equal(patch.status, 501);
      assert.equal((await arm('GET', path)).body.sku.name, 'Standard_LRS');
    } else {
      assert.equal(patch.status, 200);
      assert.equal((await put('StorageV2', 'Standard_RAGRS')).body.sku.name, 'Standard_RAGRS');
    }
  }
});

test('migration reads preserve pending provisioning and report a missing SKU as null', async () => {
  const store = new ResourceStore(), arm = createReplayTransport({ store });
  store.putResourceGroup(subscriptionId, groupName, { location: 'eastus' });
  const created = await arm('PUT', `${accountPath}?${api}`, { location: 'eastus', kind: 'StorageV2' });
  assert.ok([200, 202].includes(created.status));
  for (let i = 0; i < 3; i++) {
    const migration = await arm('GET', `${accountPath}/accountMigrations/default?${api}`);
    assert.deepEqual(migration.body.properties, { targetSkuName: null });
  }
  assert.equal((await arm('GET', `${accountPath}/blobServices/default?${api}`)).status, 409);
});

test('the default account migration is computed and cannot be written', async t => {
  const { arm, store } = await fixture(t);
  const id = `${accountPath}/accountMigrations/default`;
  const path = `${id}?${api}`;
  assert.deepEqual(await arm('GET', path), { status: 200, body: {
    id, name: 'default', type: 'Microsoft.Storage/storageAccounts/accountMigrations',
    properties: { targetSkuName: 'Standard_LRS' },
  } });
  assert.equal(store.resources.has(id.toLowerCase()), false);
  assert.equal((await arm('GET', path.replace(accountName, 'stazurermabsent01'))).status, 404);
  assert.equal((await arm('GET', path.replace('/default', '/other'))).status, 404);
  const before = structuredClone(serializeState(store).resources);
  assert.equal((await arm('PUT', path, { body: { properties: { targetSkuName: 'Standard_GRS' } } })).status, 501);
  assert.deepEqual(serializeState(store).resources, before);
});

test('the default blob and file services of an account answer before anything configured them', async t => {
  const { arm } = await fixture(t);
  const { sku } = (await arm('GET', `${accountPath}?${api}`)).body;
  const blob = await arm('GET', `${accountPath}/blobServices/default?${api}`);
  assert.equal(blob.status, 200);
  assert.deepEqual(blob.body, {
    sku,
    id: `${accountPath}/blobServices/default`,
    name: 'default',
    type: 'Microsoft.Storage/storageAccounts/blobServices',
    properties: { cors: { corsRules: [] }, deleteRetentionPolicy: { allowPermanentDelete: false, enabled: false }, staticWebsite: { enabled: false } },
  });
  const file = await arm('GET', `${accountPath}/fileServices/default?${api}`);
  assert.equal(file.status, 200);
  assert.equal(file.body.id, `${accountPath}/fileServices/default`);
  assert.deepEqual(file.body.sku, sku);
  assert.equal(file.body.type, 'Microsoft.Storage/storageAccounts/fileServices');
  assert.deepEqual(file.body.properties, { protocolSettings: { smb: {} }, cors: { corsRules: [] }, shareDeleteRetentionPolicy: { enabled: true, days: 7 } });

  assert.equal((await arm('GET', `${accountPath}/blobServices/other?${api}`)).status, 404);
  const queue = await arm('GET', `${accountPath}/queueServices/default?${api}`);
  assert.deepEqual(queue.body, { id: `${accountPath}/queueServices/default`, name: 'default', type: 'Microsoft.Storage/storageAccounts/queueServices',
    properties: { cors: { corsRules: [] }, logging: { delete: false, read: false, retentionPolicy: { enabled: false }, version: '1.0', write: false } } });
  const table = await arm('GET', `${accountPath}/tableServices/default?${api}`);
  assert.deepEqual(table.body, { id: `${accountPath}/tableServices/default`, name: 'default', type: 'Microsoft.Storage/storageAccounts/tableServices',
    properties: { cors: { corsRules: [] } } });
  const missing = accountPath.replace(accountName, 'stazurermabsent01');
  assert.equal((await arm('GET', `${missing}/fileServices/default?${api}`)).status, 404);
});

test('file service PUT clears empty SMB fields', async t => {
  const { arm } = await fixture(t);
  const path = `${accountPath}/fileServices/default?${api}`;
  const empty = { versions: '', authenticationMethods: '', kerberosTicketEncryption: '', channelEncryption: '' };
  for (const smb of [{ versions: 'SMB3.1.1' }, {}]) {
    const body = { properties: { protocolSettings: { smb: { ...empty, ...smb } } } };
    assert.deepEqual((await arm('PUT', path, { body })).body.properties.protocolSettings, { smb });
    assert.deepEqual((await arm('GET', path)).body.properties.protocolSettings, { smb });
  }
});

test('blob service properties written through ARM replace the default document', async t => {
  const { arm } = await fixture(t);
  const written = await arm('PUT', `${accountPath}/blobServices/default?${api}`, { body: { properties: { isVersioningEnabled: true } } });
  assert.ok(written.status < 300, `PUT answered ${written.status}`);
  const read = await arm('GET', `${accountPath}/blobServices/default?${api}`);
  assert.equal(read.status, 200);
  assert.equal(read.body.properties.isVersioningEnabled, true);
});

test('Get Service Properties answers for blob, queue and table with Shared Key and nothing enabled', async t => {
  const path = '/?restype=service&comp=properties';
  const router = createStorageDataPlaneRouter();
  router.registerStorageAccount({ accountName, accountKey });
  for (const [surface, handler] of [['blob', router.blobHandler()], ['queue', router.queueHandler()], ['table', router.tableHandler()]]) {
    const server = createServer(handler);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
    const listener = `http://127.0.0.1:${server.address().port}`;
    const response = await storageExchange({ account: accountName, key: accountKey, origin: listener, surface, method: 'GET', path });
    assert.equal(response.status, 200, surface);
    assert.match(response.headers['content-type'], /^application\/xml/);
    assert.match(response.body, /^<\?xml version="1\.0" encoding="utf-8"\?><StorageServiceProperties><Logging><Version>1\.0<\/Version><Read>false<\/Read><Write>false<\/Write><Delete>false<\/Delete><RetentionPolicy><Enabled>false<\/Enabled><\/RetentionPolicy><\/Logging><HourMetrics>/);
    assert.match(response.body, /<MinuteMetrics><Version>1\.0<\/Version><Enabled>false<\/Enabled><RetentionPolicy><Enabled>false<\/Enabled><\/RetentionPolicy><\/MinuteMetrics><Cors \/>/);
    assert.equal(/<StaticWebsite><Enabled>false<\/Enabled><\/StaticWebsite>/.test(response.body), surface === 'blob');
    assert.equal(/<DeleteRetentionPolicy><Enabled>false<\/Enabled><AllowPermanentDelete>false<\/AllowPermanentDelete><\/DeleteRetentionPolicy>/.test(response.body), surface === 'blob');
    const unsigned = await fetch(`${listener}${path}`, { headers: { host: `${accountName}.${surface}.core.windows.net` } });
    assert.notEqual(unsigned.status, 200, `${surface} requires a signature`);
    if (surface !== 'table') {
      const write = await storageExchange({ account: accountName, key: accountKey, origin: listener, surface, method: 'PUT', path, body: '<StorageServiceProperties />' });
      // The Blob service accepts a document that changes nothing; the Queue service has no Set Service Properties.
      assert.equal(write.status, surface === 'blob' ? 202 : 501, `${surface} Set Service Properties`);
      assert.equal(write.headers['x-ms-error-code'], surface === 'blob' ? undefined : 'NotImplemented');
    }
  }
});

test('storage hostnames under the suffix are served on the management port and other hosts stay ARM', async t => {
  const { arm, data, port, router } = await fixture(t, { suffix: 'localhost' });
  router.registerContainer({ accountName, containerName: 'content' });
  const path = '/?restype=service&comp=properties';
  for (const surface of ['blob', 'queue', 'table']) {
    const response = await data(surface, 'GET', path, `${accountName}.${surface}.localhost:${port}`);
    assert.equal(response.status, 200, surface);
    assert.match(response.body, /<StorageServiceProperties>/);
  }
  const listed = await data('blob', 'GET', '/?comp=list', `${accountName}.blob.localhost:${port}`);
  assert.match(listed.body, /<Name>content<\/Name>/);
  const file = await data('blob', 'GET', path, `${accountName}.file.localhost:${port}`);
  assert.equal(file.status, 404);
  assert.equal(file.headers['x-ms-error-code'], 'ResourceNotFound');
  assert.equal((await arm('GET', `${accountPath}?${api}`)).status, 200);
});

test('without a configured suffix the storage listeners still accept hostnames under localhost', async t => {
  const router = createStorageDataPlaneRouter();
  assert.equal(typeof router.suffixHostHandler({ headers: { host: `${accountName}.blob.localhost` } }), 'function');
  assert.equal(router.suffixHostHandler({ headers: { host: `${accountName}.blob.core.windows.net` } }), null);
  assert.equal(router.suffixHostHandler({ headers: { host: 'localhost:4770' } }), null);
  const { arm, data, port } = await fixture(t);
  assert.equal((await data('queue', 'GET', '/?restype=service&comp=properties', `${accountName}.queue.localhost:${port}`)).status, 200);
  assert.equal((await arm('GET', `${accountPath}?${api}`)).status, 200);
});

test('azurerm gets storage endpoints that lead back to the emulator even when no suffix is configured', async t => {
  const { arm, port } = await fixture(t);
  const azurerm = { headers: { 'x-forwarded-proto': 'https',
    'user-agent': 'HashiCorp/go-azure-sdk (Go-http-Client/1.1 storageaccounts/2025-08-01) HashiCorp Terraform/1.17.1 (+https://www.terraform.io) terraform-provider-azurerm/4.81.0' } };
  const account = await arm('GET', `${accountPath}?${api}`, azurerm);
  assert.equal(azureHostMentions(account.body), 0);
  assert.equal(account.body.properties.primaryEndpoints.blob, `https://${accountName}.blob.localhost:${port}/`);
  assert.equal(storageEndpointSuffixFor('terraform-provider-azurerm/4.81.0', 'emulator.internal'), 'emulator.internal');
  assert.equal(storageEndpointSuffixFor('azsdk-js-storageblob/12.0.0', null), null);
  assert.equal(storageEndpointSuffixFor(undefined, null), null);
});

test('azurerm keeps Azure storage endpoints when it addressed management.azure.com, as through the proxy for Azure hostnames', async t => {
  const { port } = await fixture(t);
  const body = await new Promise((resolve, reject) => {
    request({ host: '127.0.0.1', port, path: `${accountPath}?${api}`, headers: { host: 'management.azure.com', authorization: 'Bearer globalstack-local-token',
      'x-forwarded-proto': 'https', 'user-agent': 'HashiCorp Terraform/1.17.1 terraform-provider-azurerm/4.81.0' } }, async response => {
      resolve(JSON.parse(Buffer.concat(await response.toArray()).toString()));
    }).on('error', reject).end();
  });
  assert.equal(body.properties.primaryEndpoints.blob, `https://${accountName}.blob.core.windows.net/`);
  assert.equal(storageEndpointSuffixFor('terraform-provider-azurerm/4.81.0', null, 'management.azure.com'), null);
  assert.equal(storageEndpointSuffixFor('AZURECLI/2.92.0', null, 'management.azure.com:443'), null);
  assert.equal(storageEndpointSuffixFor('terraform-provider-azurerm/4.81.0', null, 'localhost:4771'), 'localhost');
  assert.equal(storageEndpointSuffixFor('terraform-provider-azurerm/4.81.0', 'emulator.internal', 'management.azure.com'), 'emulator.internal');
});

// Error bodies were captured from Azure on 2026-12-09.
test('a subscription lists its storage accounts across resource groups and rejects unknown types', async t => {
  const { arm, port } = await fixture(t);
  const listPath = `/subscriptions/${subscriptionId}/providers/Microsoft.Storage/storageAccounts`;
  const listed = await arm('GET', `${listPath}?${api}`);
  assert.equal(listed.status, 200);
  assert.deepEqual(Object.keys(listed.body), ['value']);
  assert.deepEqual(listed.body.value.map(item => item.id), [accountPath]);
  assert.equal(listed.body.value[0].type, 'Microsoft.Storage/storageAccounts');

  const azurerm = await arm('GET', `${listPath}?${api}`, { headers: { 'x-forwarded-proto': 'https', 'user-agent': 'terraform-provider-azurerm/4.81.0' } });
  assert.equal(azureHostMentions(azurerm.body), 0);
  assert.equal(azurerm.body.value[0].properties.primaryEndpoints.blob, `https://${accountName}.blob.localhost:${port}/`);

  const secondGroup = `/subscriptions/${subscriptionId}/resourceGroups/storage-check-two`;
  await arm('PUT', `${secondGroup}?api-version=2022-09-01`, { body: { location: 'eastus' } });
  const secondPath = `${secondGroup}/providers/Microsoft.Storage/storageAccounts/stazurermcheck02`;
  const second = await arm('PUT', `${secondPath}?${api}`, { body: { location: 'eastus', kind: 'StorageV2', sku: { name: 'Standard_LRS' } } });
  assert.ok([200, 202].includes(second.status), `second account PUT answered ${second.status}`);
  const both = await arm('GET', `${listPath}?${api}`);
  assert.deepEqual(both.body.value.map(item => item.id).sort(), [accountPath, secondPath].sort());
  const vaults = await arm('GET', `/subscriptions/${subscriptionId}/providers/Microsoft.KeyVault/vaults?api-version=2023-07-01`);
  assert.deepEqual(vaults.body, { value: [] });

  const unknownType = await arm('GET', `/subscriptions/${subscriptionId}/providers/Microsoft.Storage/notAType?${api}`);
  assert.equal(unknownType.status, 404);
  assert.deepEqual(unknownType.body, { error: { code: 'InvalidResourceType',
    message: "The resource type could not be found in the namespace 'Microsoft.Storage' for api version '2025-08-01'." } });

  const unknownNamespace = await arm('GET', `/subscriptions/${subscriptionId}/providers/Microsoft.Nope/things?${api}`);
  assert.equal(unknownNamespace.status, 404);
  assert.deepEqual(unknownNamespace.body, { error: { code: 'InvalidResourceNamespace', message: "The resource namespace 'Microsoft.Nope' is invalid." } });

  const noVersion = await arm('GET', listPath);
  assert.equal(noVersion.status, 400);
  assert.equal(noVersion.body.error.code, 'MissingApiVersionParameter');
});

test('deleted storage names remain unavailable across restore until the simulated deadline', async t => {
  const { arm, store } = await fixture(t);
  const children = [
    ['blobServices/default/containers', 'ContainerOperationFailure'],
    ['queueServices/default/queues', 'QueueBeingDeleted'],
    ['tableServices/default/tables', 'TableBeingDeleted'],
    ['fileServices/default/shares', 'ShareBeingDeleted'],
  ];
  const path = collection => `${accountPath}/${collection}/sample?${api}`;
  const create = collection => arm('PUT', path(collection), { body: { properties: {} } });
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const clean = serializeState(store);
  for (const [collection] of children) {
    assert.ok((await create(collection)).status < 300);
    assert.ok((await arm('DELETE', path(collection))).status < 300);
  }
  const snapshot = serializeState(store);
  assert.equal(snapshot.storageDeletions.length, 4);
  restoreState(store, clean);
  assert.ok((await create(children[0][0])).status < 300);
  restoreState(store, snapshot);
  t.mock.timers.tick(29999);
  for (const [collection, code] of children) {
    await arm('DELETE', path(collection));
    const result = await create(collection);
    assert.equal(result.status, 409, collection);
    assert.equal(result.body.error.code, code);
    assert.equal((await arm('GET', path(collection))).status, 404);
  }
  t.mock.timers.tick(1);
  assert.ok((await create(children[3][0])).status < 300);
  for (const [collection] of children.slice(0, 3)) assert.equal((await create(collection)).status, 409);
  t.mock.timers.tick(30000);
  for (const [collection] of children.slice(0, 3)) assert.ok((await create(collection)).status < 300);
  assert.equal(serializeState(store).storageDeletions, undefined);
});

test('storage deletion conflicts are scoped to the owning store and parent', async t => {
  const { arm, store } = await fixture(t);
  const id = `${accountPath}/queueServices/default/queues/sample`;
  const type = 'Microsoft.Storage/storageAccounts/queueServices/queues';
  assert.equal((await arm('PUT', `${id}?${api}`, { body: { properties: {} } })).status, 200);
  assert.ok((await arm('DELETE', `${id}?${api}`)).status < 300);
  const state = serializeState(store);
  assert.equal(store.storageDeletionConflict(id.toUpperCase(), type), 'QueueBeingDeleted');
  assert.equal(store.storageDeletionConflict(id.replace(accountName, 'anotheraccount'), type), null);
  assert.equal(new ResourceStore().storageDeletionConflict(id, type), null);
  store.deleteResource({ subscriptionId, resourceGroupName: groupName, providerNamespace: 'Microsoft.Storage', typePath: `storageAccounts/${accountName}` });
  assert.equal(store.storageDeletionConflict(id, type), null);
  restoreState(store, state);
  store.deleteResourceGroup(subscriptionId, groupName);
  assert.equal(store.storageDeletionConflict(id, type), null);
});

test('storage child operations distinguish malformed names from repeated deletes', async t => {
  const { arm } = await fixture(t);
  for (const [collection, createCode, deleteCode, missingStatus] of [
    ['blobServices/default/containers', 'ContainerOperationFailure', 'ContainerOperationFailure', 204],
    ['queueServices/default/queues', 'InvalidQueueName', 'OutOfRangeInput', 204],
    ['fileServices/default/shares', 'OutOfRangeInput', 'OutOfRangeInput', 200],
    ['tableServices/default/tables', 'InvalidTableName', 'ResourceNotFound', 404],
  ]) {
    const url = name => `${accountPath}/${collection}/${name}?api-version=2024-01-01`;
    for (const name of ['a', 'ab', 'x'.repeat(64)]) {
      const rejected = await arm('PUT', url(name), { body: { properties: {} } });
      assert.equal(rejected.status, 400);
      assert.equal(rejected.body.error.code, createCode);
      const removed = await arm('DELETE', url(name));
      assert.equal(removed.status, deleteCode === 'ResourceNotFound' ? 404 : 400);
      assert.equal(removed.body.error.code, deleteCode);
    }
    const valid = url('sample');
    assert.ok([200, 201].includes((await arm('PUT', valid, { body: { properties: {} } })).status));
    assert.ok([200, 204].includes((await arm('DELETE', valid)).status));
    assert.equal((await arm('DELETE', valid)).status, missingStatus);
  }
});

test('invalid storage service updates preserve the last accepted configuration', async t => {
  const { arm } = await fixture(t);
  const cors = method => ({ cors: { corsRules: [{
    allowedMethods: [method], allowedOrigins: ['https://example.invalid'],
    exposedHeaders: ['x-ms-*'], allowedHeaders: ['content-type'], maxAgeInSeconds: 60,
  }] } });
  const blob = days => ({ deleteRetentionPolicy: { enabled: true, days } });
  const file = days => ({ shareDeleteRetentionPolicy: { enabled: true, days } });
  for (const [service, valid, invalid, code] of [
    ['blob', blob(7), blob(0), 'ContainerOperationFailure'],
    ['file', file(7), file(366), 'InvalidRequestPropertyValue'],
    ['queue', cors('GET'), cors('BAD'), 'InvalidXmlNodeValue'],
    ['table', cors('GET'), cors('BAD'), 'InternalSrpError'],
  ]) {
    const url = `${accountPath}/${service}Services/default?api-version=2024-01-01`;
    const put = properties => arm('PUT', url, { body: { properties } });
    assert.ok((await put(valid)).status < 300);
    const before = await arm('GET', url);
    assert.equal(before.status, 200);
    const rejected = await put(invalid);
    assert.equal(rejected.status, 400, service);
    assert.equal(rejected.body.error.code, code);
    assert.deepEqual(await arm('GET', url), before);
  }
});

test('default service PUT acknowledges the update and reads retain service settings', async t => {
  const { arm } = await fixture(t);
  for (const service of ['blobServices', 'fileServices', 'queueServices', 'tableServices']) {
    const base = `${accountPath}/${service}`;
    const path = `${base}/default?api-version=2024-01-01`;
    const put = properties => arm('PUT', path, { body: { properties } });
    const blob = service === 'blobServices';
    const key = blob ? 'deleteRetentionPolicy' : 'shareDeleteRetentionPolicy';
    const cors = { corsRules: [] };
    const settings = blob || service === 'fileServices' ? { [key]: { enabled: true, days: 9 } } : { cors };
    const first = await put(settings);
    assert.equal(first.status, 200, service);
    assert.deepEqual(first.body.properties, settings);
    if (!settings[key]) continue;

    if (blob) {
      const update = await put({ isVersioningEnabled: true });
      assert.deepEqual(update.body.properties, { isVersioningEnabled: true });
    }
    assert.equal((await put({ [key]: { enabled: true, days: 0 } })).status, 400);
    const read = (await arm('GET', path)).body.properties;
    assert.deepEqual(read.cors, cors);
    assert.deepEqual(read[key], blob ? { ...settings[key], allowPermanentDelete: false } : settings[key]);
    await put({ [key]: { enabled: false } });
    const disabled = (await arm('GET', path)).body.properties;
    assert.deepEqual(disabled[key], blob ? { enabled: false, allowPermanentDelete: false } : { enabled: false, days: 0 });
    if (blob) assert.equal(disabled.isVersioningEnabled, true);
    const list = await arm('GET', `${base}?api-version=2024-01-01`);
    assert.deepEqual(list.body.value.map(item => item.properties), [disabled]);
  }
});

test('Table CORS reads converge after accepted updates and preserve pending state across restore', async t => {
  const { arm, store } = await fixture(t);
  const base = accountPath + '/tableServices';
  const url = base + '/default?api-version=2024-01-01';
  const cors = method => ({ corsRules: method ? [{ allowedMethods: [method], allowedOrigins: ['https://example.invalid'],
    exposedHeaders: ['x-ms-*'], allowedHeaders: ['content-type'], maxAgeInSeconds: 60 }] : [] });
  const write = method => arm('PUT', url, { body: { properties: { cors: cors(method) } } });
  async function visible(method) {
    assert.deepEqual((await arm('GET', url)).body.properties.cors, cors(method));
    const list = await arm('GET', base + '?api-version=2024-01-01');
    assert.deepEqual(list.body.value[0].properties.cors, cors(method));
  }
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  assert.deepEqual((await write('GET')).body.properties.cors, cors('GET'));
  await visible(null);
  t.mock.timers.tick(11000);
  assert.equal((await write('GET')).status, 200);
  assert.equal((await write('BAD')).status, 400);
  await visible(null);
  const snapshot = serializeState(store);
  t.mock.timers.tick(22000);
  await visible('GET');
  assert.equal((await write('POST')).status, 200);
  await visible('GET');
  restoreState(store, snapshot);
  await visible('GET');
  await write('POST');
  const pending = serializeState(store);
  assert.equal((await write('HEAD')).status, 200);
  await visible('GET');
  restoreState(store, pending);
  await visible('GET');
  t.mock.timers.tick(33000);
  await visible('POST');
  await write(null);
  await visible('POST');
  t.mock.timers.tick(33000);
  await visible(null);
});

test('Table CORS visibility is scoped to an account and cleaned up with its parent', async t => {
  const { arm, store } = await fixture(t);
  const id = accountPath + '/tableServices/default';
  const cors = { corsRules: [{ allowedMethods: ['GET'], allowedOrigins: ['https://example.invalid'],
    exposedHeaders: [], allowedHeaders: [], maxAgeInSeconds: 60 }] };
  const version = '2024-01-01';
  assert.equal((await arm('PUT', id + '?api-version=' + version, { body: { properties: { cors } } })).status, 200);
  const state = serializeState(store);
  assert.equal(state.pendingTableCors.length, 1);
  const other = { id: id.replace(accountName, 'anotheraccount'), properties: { cors } };
  assert.deepEqual(store.tableServiceRead(other, version).properties.cors, cors);
  assert.deepEqual((await arm('GET', id + '?' + api)).body.properties.cors, cors);
  store.deleteResource({ subscriptionId, resourceGroupName: groupName, providerNamespace: 'Microsoft.Storage',
    typePath: 'storageAccounts/' + accountName });
  assert.equal(store.pendingTableCors.size, 0);
  restoreState(store, state);
  store.deleteResourceGroup(subscriptionId, groupName);
  assert.equal(store.pendingTableCors.size, 0);
  state.pendingTableCors[0].value.until = -1;
  assert.throws(() => restoreState(store, state), /Invalid pending Table CORS/);
});

test('Queue CORS reads reflect accepted writes immediately on 2024-01-01', async t => {
  const { arm } = await fixture(t);
  const url = accountPath + '/queueServices/default?api-version=2024-01-01';
  const cors = { corsRules: [{ allowedMethods: ['GET'], allowedOrigins: ['https://example.invalid'],
    exposedHeaders: ['x-ms-*'], allowedHeaders: ['content-type'], maxAgeInSeconds: 60 }] };
  assert.equal((await arm('PUT', url, { body: { properties: { cors } } })).status, 200);
  assert.deepEqual((await arm('GET', url)).body.properties.cors, cors);
});

test('file share quotas are independent of large file share state', async () => {
  const store = new ResourceStore(), arm = createReplayTransport({ store });
  const account = accountPath.replace(groupName, 'fileServices');
  store.putResourceGroup(subscriptionId, 'fileServices', { location: 'eastus' });
  const path = account + '?' + api;
  const set = largeFileSharesState => ({ location: 'eastus', properties: { largeFileSharesState } });
  const sharePath = `${account}/fileServices/default/shares/docs?${api}`;
  const share = shareQuota => arm('PUT', sharePath, { properties: { shareQuota } });
  await arm('PUT', path, { kind: 'StorageV2', sku: { name: 'Standard_LRS' }, location: 'eastus' });
  for (let i = 0; i < 4; i++) await arm('GET', path);
  assert.equal((await share(10240)).status, 201);
  assert.equal((await share(102400)).body.properties.shareQuota, 102400);
  const refused = await share(102401);
  assert.equal(refused.status, 400);
  assert.equal(refused.body.error.code, 'InvalidHeaderValue');
  assert.equal((await arm('GET', sharePath)).body.properties.shareQuota, 102400);
  const validate = resources => arm('POST', account.split('/providers/')[0] + '/providers/Microsoft.Resources/deployments/files/validate?api-version=2025-04-01',
    { properties: { mode: 'Incremental', template: { $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#', contentVersion: '1.0.0.0', resources } } });
  const target = { type: 'Microsoft.Storage/storageAccounts', apiVersion: '2025-08-01', name: 'stazurermcheck02',
    kind: 'StorageV2', sku: { name: 'Standard_LRS' }, ...set(`[reference('${account}', '2025-08-01').largeFileSharesState]`) };
  const files = { type: target.type + '/fileServices/shares', apiVersion: target.apiVersion, name: accountName + '/default/docs', properties: { shareQuota: 10240 } };
  assert.equal((await validate([target])).status, 200);
  const copied = { ...target, sku: `[reference('${account}', '2025-08-01', 'Full').sku]` };
  assert.equal((await validate([copied])).status, 200);
  assert.equal((await validate([files])).status, 200);
  assert.equal((await validate([{ ...files, properties: { shareQuota: 102401 } }])).body.error.details[0].code, 'InvalidHeaderValue');
  assert.equal((await validate([target, { ...files, name: target.name + '/default/docs' }])).status, 200);
  const whole = { ...target, properties: `[createObject('largeFileSharesState', reference('${account}', '2025-08-01').largeFileSharesState)]` };
  assert.equal((await validate([whole, { ...files, name: target.name + '/default/docs' }])).status, 200);
  assert.equal((await validate([{ ...target, ...set('invalid') }])).body.error.details[0].code, 'InvalidRequestPropertyValue');
  assert.equal((await validate([{ ...target, name: accountName, ...set('Enabled') }, files])).status, 200);
  assert.equal((await arm('PATCH', path, set('Enabled'))).body.properties.largeFileSharesState, 'Enabled');
  const disabled = await arm('PATCH', path, set('Disabled'));
  assert.equal(disabled.status, 200);
  assert.equal(disabled.body.properties.largeFileSharesState, 'Disabled');
  assert.equal((await arm('GET', path)).body.properties.largeFileSharesState, 'Disabled');
  const deploy = resources => arm('PUT', account.split('/providers/')[0] + '/providers/Microsoft.Resources/deployments/pending?api-version=2025-04-01',
    { properties: { mode: 'Incremental', template: { resources } } });
  const first = { ...target, name: 'stazurermcheck04', ...set('Disabled') };
  const firstId = account.replace(accountName, first.name);
  assert.equal((await deploy([first])).status, 201);
  const later = await deploy([{ ...first, ...set('Enabled') },
    { ...target, name: accountName, dependsOn: [firstId], ...set(`[reference('${firstId}', '2025-08-01').largeFileSharesState]`) }]);
  assert.equal(later.body.properties?.provisioningState, 'Succeeded', JSON.stringify(later.body));
  const tagged = state => ({ ...first, name: 'stazurermcheck05', properties: {}, tags: { state } }), taggedId = account.replace(accountName, 'stazurermcheck05');
  assert.equal((await deploy([tagged('pending')])).status, 200);
  const byTag = await deploy([tagged('Enabled'), { ...target, name: 'stazurermcheck06', dependsOn: [taggedId],
    ...set(`[reference('${taggedId}', '2025-08-01', 'Full').tags.state]`) }]);
  assert.equal(byTag.body.properties?.provisioningState, 'Succeeded', JSON.stringify(byTag.body));
  assert.equal((await deploy([tagged('pending')])).body.properties.provisioningState, 'Succeeded');
  const byType = await deploy([tagged('ready'), { ...target, name: 'stazurermcheck07', dependsOn: [taggedId],
    properties: `[if(equals(reference('${taggedId}', '2025-08-01', 'Full').tags.state, 'ready'), createObject('accessTier', 'Hot'), 'pending')]` }]);
  assert.equal(byType.body.properties?.provisioningState, 'Succeeded', JSON.stringify(byType.body));
  assert.equal((await arm('GET', path.replace(accountName, 'stazurermcheck07'))).body.properties.accessTier, 'Hot');
  for (const wrong of [{ name: 'bad-name' }, { sku: { name: 'Nothing' } }, { kind: 'Nothing' }]) {
    const refused = await deploy([tagged('changed'), { ...target, name: 'stazurermcheck08', dependsOn: [taggedId], location: `[if(equals(reference('${taggedId}', '2025-08-01', 'Full').tags.state, 'changed'), 'eastus', 7)]`, properties: `[if(equals(reference('${taggedId}', '2025-08-01', 'Full').tags.state, 'changed'), createObject('accessTier', 'Hot'), 'pending')]`, ...wrong }]);
    assert.equal(refused.status, 400, JSON.stringify(refused.body));
    assert.equal((await arm('GET', path.replace(accountName, 'stazurermcheck05'))).body.tags.state, 'ready');
  }
  const other = { ...target, name: 'stazurermcheck03', ...set('Enabled') };
  for (const state of ['invalid', {}, []]) {
    const refused = await arm('PUT', account.split('/providers/')[0] + '/providers/Microsoft.Resources/deployments/files?api-version=2025-04-01',
      { properties: { mode: 'Incremental', template: { resources: [other, { ...target, name: accountName, ...set(state) }] } } });
    assert.equal(refused.status, 400);
    assert.equal((await arm('GET', path.replace(accountName, other.name))).status, 404);
  }
});

test('container immutability policies check etags and only extend after locking', async () => {
  const container = accountPath + '/blobServices/default/containers/docs';
  const policy = container + '/immutabilityPolicies/default';
  const call = (method, path, properties, etag) => arm(method, path + '?' + api, properties && { properties }, etag && { 'if-match': etag });
  const days = immutabilityPeriodSinceCreationInDays => ({ immutabilityPeriodSinceCreationInDays });
  const flag = async () => (await call('GET', container)).body.properties.hasImmutabilityPolicy;
  const child = (suffix, name, properties) => ({ type: 'Microsoft.Storage/storageAccounts' + suffix,
    apiVersion: '2025-08-01', name: accountName + name, properties });
  const resources = [
    { ...child('', '', {}), location: 'eastus', kind: 'StorageV2', sku: { name: 'Standard_LRS' } },
    child('/blobServices', '/default', {}),
    child('/blobServices/containers', '/default/docs', {}),
    child('/blobServices/containers/immutabilityPolicies', '/default/docs/default', days(1)),
  ];
  const deployment = accountPath.split('/providers/')[0] + '/providers/Microsoft.Resources/deployments/docs?api-version=2025-04-01';
  async function deploy() {
    const store = new ResourceStore({ random: seededRandom('policy') });
    store.putResourceGroup(subscriptionId, groupName, { location: 'eastus' });
    const arm = createReplayTransport({ store });
    assert.equal((await arm('PUT', deployment, { properties: { template: { resources } } })).status, 201);
    const record = store.resources.get(container.toLowerCase()), saved = structuredClone(record);
    assert.equal(store.linked()({ ...record }).properties.hasImmutabilityPolicy, true);
    assert.deepEqual(record, saved);
    // The same seed again, as after restoring a saved state.
    const tags = new Set([store.resources.get(policy.toLowerCase()).etag]);
    for (let round = 0, saved = serializeState(store); round < 3; round++) {
      const again = new ResourceStore({ random: seededRandom('policy') });
      restoreState(again, JSON.stringify(saved));
      const write = createReplayTransport({ store: again });
      for (let day = 1; day < 9; day++) tags.add((await write('PUT', policy + '?' + api, { properties: days(day) })).body.etag);
      saved = serializeState(again);
    }
    assert.equal(tags.size, 25);
    const replaced = new ResourceStore({ random: seededRandom('policy') });
    restoreState(replaced, JSON.stringify(serializeState(store)));
    const change = createReplayTransport({ store: replaced });
    const remove = etag => change('DELETE', policy + '?' + api, null, { 'if-match': etag });
    assert.ok((await remove(replaced.resources.get(policy.toLowerCase()).etag)).status < 300);
    for (let i = 0; i < 8; i++) {
      const { etag } = (await change('PUT', policy + '?' + api, { properties: days(55 + i) })).body;
      assert.ok(!tags.has(etag));
      assert.ok((await remove(etag)).status < 300);
    }
    return arm;
  }
  const arm = await deploy();
  assert.equal((await call('GET', accountPath)).body.properties.largeFileSharesState, undefined);
  assert.equal(await flag(), true);
  const first = (await call('GET', policy)).body;
  assert.deepEqual(first.properties, { ...days(1), state: 'Unlocked', provisioningState: 'Succeeded' });
  assert.ok(first.etag);
  const replay = await deploy();
  assert.equal((await replay('GET', policy + '?' + api)).body.etag, first.etag);
  for (const [method, properties, message] of [
    ['DELETE', null, 'Operation not allowed on immutability policy with incorrect etag.'],
    ['PUT', days(0), 'Operation not allowed on immutability policy with incorrect duration in days.'],
    ['PUT', days(146001), 'Operation allowed on immutability policy with max duration in days 146000.'],
    ['PUT', { ...days(1), allowProtectedAppendWrites: true, allowProtectedAppendWritesAll: true },
      'Container immutability policy properties "allowProtectedAppendWrites" and "allowProtectedAppendWritesAll" are mutually exclusive.'],
  ]) {
    const result = await call(method, policy, properties);
    assert.equal(result.status, method === 'DELETE' ? 412 : 409);
    assert.equal(result.body.error.code, 'ContainerImmutabilityPolicyFailure');
    assert.equal(result.body.error.message, message);
    assert.deepEqual((await call('GET', policy)).body, first);
  }
  assert.ok((await call('DELETE', policy, null, first.etag)).status < 300);
  assert.equal(await flag(), false);
  assert.equal((await call('PUT', policy.replace(/default$/, 'other'), days(1))).status, 400);
  assert.equal((await call('PUT', policy, { ...days(1), allowProtectedAppendWrites: false })).body.properties.allowProtectedAppendWrites, false);
  const answer = await call('PUT', policy, { ...days(30), allowProtectedAppendWritesAll: true });
  assert.equal(answer.status, 200);
  const created = answer.body;
  assert.deepEqual(created.properties, { ...days(30), state: 'Unlocked', allowProtectedAppendWritesAll: true, provisioningState: 'Succeeded' });
  assert.equal((await call('PUT', policy, days(2), first.etag)).status, 412);
  for (const method of ['GET', 'DELETE']) for (const etag of [first.etag, 'x,*,y']) assert.equal((await call(method, policy, null, etag)).status, 412);
  assert.equal((await call('GET', policy, null, `${first.etag}, ${created.etag}`)).status, 200);
  assert.equal((await call('POST', policy + '/lock', null, first.etag)).status, 412);
  assert.deepEqual((await call('GET', policy)).body, created);
  const locked = (await call('POST', policy + '/lock', null, created.etag)).body;
  assert.equal(locked.properties.state, 'Locked');
  assert.notEqual(locked.etag, created.etag);
  assert.equal((await call('POST', policy + '/extend', days(31), created.etag)).status, 412);
  assert.equal((await call('POST', policy + '/extend', days(30), locked.etag)).status, 409);
  assert.equal((await arm('POST', policy + '/extend?' + api, null, { 'if-match': locked.etag })).status, 400);
  assert.equal((await call('POST', policy + '/extend', days({ toString: 0 }), locked.etag)).status, 400);
  assert.equal((await call('POST', policy + '/extend', { ...days(31), allowProtectedAppendWritesAll: false }, locked.etag)).status, 409);
  assert.equal((await call('DELETE', container + '/immutabilityPolicies')).status, 405);
  assert.equal((await call('DELETE', accountPath + '/blobServices/default/containers')).status, 405);
  for (const path of [policy, container])
    assert.equal((await call('DELETE', path, null, locked.etag)).status, 409, path);
  assert.equal(await flag(), true);
  for (const method of ['PUT', 'PATCH', 'DELETE'])
    assert.equal((await arm(method, policy + '/providers/Microsoft.Resources/tags/default?api-version=2021-04-01', { operation: 'Merge', properties: { tags: { owner: 'x' } } })).status, 400);
  assert.equal((await call('PUT', policy, days(2))).status, 409);
  assert.deepEqual((await call('GET', policy)).body, locked);
  const extended = (await arm('POST', policy + '/extend?' + api, { tags: { owner: 'x' }, properties: days(146000) }, { 'if-match': locked.etag })).body;
  assert.deepEqual(extended.tags, {});
  assert.equal(extended.properties.immutabilityPeriodSinceCreationInDays, 146000);
  assert.equal(extended.properties.allowProtectedAppendWritesAll, true);
  for (const path of [accountPath + '/blobServices/default', accountPath, accountPath.split('/providers/')[0]]) {
    const fresh = await deploy();
    assert.equal((await fresh('POST', policy + '/lock?' + api)).status, 200);
    assert.ok((await fresh('DELETE', path + '?' + api)).status < 300, path);
  }
});

test('account management policies survive snapshots and follow account deletion', async () => {
  const store = new ResourceStore(), call = createReplayTransport({ store });
  store.putResourceGroup(subscriptionId, groupName, { location: 'eastus' });
  const path = `${accountPath}/managementPolicies/default?${api}`;
  const body = { properties: { policy: { rules: [{ name: 'expire-incoming-exports', enabled: true, type: 'Lifecycle',
    definition: { filters: { blobTypes: ['blockBlob'], prefixMatch: ['incoming/'] },
      actions: { baseBlob: { delete: { daysAfterModificationGreaterThan: 60 } } } } }] } } };
  assert.equal((await call('PUT', path, body)).status, 404);
  const resources = [{ type: 'Microsoft.Storage/storageAccounts', apiVersion: '2025-08-01', name: accountName,
    location: 'eastus', kind: 'StorageV2', sku: { name: 'Standard_LRS' } },
    { type: 'Microsoft.Storage/storageAccounts/managementPolicies', apiVersion: '2025-08-01', name: accountName + '/default', ...body }];
  const deployment = accountPath.split('/providers/')[0] + '/providers/Microsoft.Resources/deployments/storage?api-version=2025-04-01';
  assert.equal((await call('PUT', deployment, { properties: { template: { resources } } })).status, 201);
  const read = () => call('GET', path);
  assert.deepEqual((await read()).body.properties.policy, body.properties.policy);
  const target = 'stazurermcheck02';
  const source = `reference('${accountPath}/managementPolicies/default', '2025-08-01')`;
  const $schema = 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#';
  const copy = { properties: { mode: 'Incremental', template: { $schema, contentVersion: '1.0.0.0', resources: [
    { ...resources[0], name: target },
    { ...resources[1], name: target + '/default' },
  ] } } };
  const second = deployment.replace('storage?', 'copy?');
  for (const properties of [`[${source}]`, { policy: { rules: `[${source}.policy.rules]` } }, { policy: `[${source}.policy]` }]) {
    copy.properties.template.resources[1].properties = properties;
    assert.equal((await call('POST', second.replace('?', '/validate?'), copy)).status, 200);
  }
  assert.equal((await call('PUT', second, copy)).status, 201);
  assert.deepEqual((await call('GET', path.replace(accountName, target))).body.properties.policy, body.properties.policy);
  assert.equal((await call('PUT', path, { properties: { policy: { rules: [{}] } } })).status, 400);
  assert.deepEqual((await read()).body.properties.policy, body.properties.policy);
  assert.ok((await call('DELETE', path)).status < 300);
  assert.equal((await read()).status, 404);
  assert.equal((await call('DELETE', path)).status, 404);
  assert.equal((await call('PUT', path, body)).status, 200);
  assert.equal((await call('PUT', path, body)).status, 200);
  const snapshot = serializeState(store);
  assert.ok((await call('DELETE', accountPath + '?' + api)).status < 300);
  assert.equal((await read()).status, 404);
  restoreState(store, snapshot);
  assert.deepEqual((await read()).body.properties.policy, body.properties.policy);
});
