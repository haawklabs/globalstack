import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { restoreState, serializeState } from '../../core/src/state-format.mjs';
import { createReplayTransport } from './arm-replay-transport.mjs';

// Tests using fixture(t), except the one for slot settings, assert status codes, default documents and messages captured from Azure on 2026-12-09.
const subscriptionId = '00000000-0000-0000-0000-000000000000';
const group = `/subscriptions/${subscriptionId}/resourceGroups/web-check`;
const web = `${group}/providers/Microsoft.Web`;
// azurerm spells the plan type serverFarms.
const plan = `${web}/serverFarms/plan-local`;
const api = '2023-12-01';

async function fixture(t, provisioningFault = null) {
  const store = new ResourceStore();
  store.putResourceGroup(subscriptionId, 'web-check', { location: 'eastus' });
  const server = createArmServer({ store });
  if (provisioningFault) server.prependListener('request', request => { request.provisioningFault = provisioningFault; });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, path, body) => {
    const response = await fetch(`${origin}${path}?api-version=${api}`, { method,
      headers: { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}) });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  };
  const createdPlan = await call('PUT', plan, { location: 'eastus', kind: 'linux', sku: { name: 'B1' }, properties: { reserved: true } });
  return { call, createdPlan, store };
}

const sitePath = name => `${web}/sites/${name}`;
const webAppBody = { location: 'eastus', properties: { serverFarmId: plan, siteConfig: { linuxFxVersion: 'NODE|20-lts', appSettings: [{ name: 'GREETING', value: 'hello' }] } } };

test('plans and sites are created with 200 and a site without a kind becomes a web app for the plan', async t => {
  const { call, createdPlan } = await fixture(t);
  assert.equal(createdPlan.status, 200);
  const site = await call('PUT', sitePath('app-check-01'), webAppBody);
  assert.equal(site.status, 200);
  assert.equal(site.body.kind, 'app,linux');
  const updated = await call('PUT', sitePath('app-check-01'), webAppBody);
  assert.equal(updated.status, 200);
  assert.equal(updated.body.kind, 'app,linux');
});

test('the site name availability check reports free, taken and invalid names', async t => {
  const { call } = await fixture(t);
  const check = body => call('POST', `/subscriptions/${subscriptionId}/providers/Microsoft.Web/checknameavailability`, body);
  assert.deepEqual((await check({ name: 'app-check-02', type: 'Microsoft.Web/sites' })).body, { nameAvailable: true, reason: '', message: '' });
  assert.equal((await call('PUT', sitePath('app-check-02'), webAppBody)).status, 200);
  assert.deepEqual((await check({ name: 'APP-check-02', type: 'Microsoft.Web/sites' })).body, { nameAvailable: false, reason: 'AlreadyExists',
    message: "Hostname 'APP-check-02' already exists. Please select a different name." });
  assert.deepEqual((await check({ name: 'a_b', type: 'Microsoft.Web/sites' })).body, { nameAvailable: false, reason: 'Invalid',
    message: 'Site names only allow alphanumeric characters and hyphens, cannot start or end in a hyphen, and must be less than 64 chars.' });
  const unsupported = await check({ name: 'abc' });
  assert.equal(unsupported.status, 400);
  assert.equal(unsupported.body.Code, 'BadRequest');
  assert.equal(unsupported.body.Message, 'Availability check is not supported for resource type abc');
});

test('a new site has the default settings documents and keeps what is written to them', async t => {
  const { call } = await fixture(t);
  const site = sitePath('app-check-03');
  assert.equal((await call('PUT', site, webAppBody)).status, 200);

  const logs = await call('GET', `${site}/config/logs`);
  assert.equal(logs.status, 200);
  assert.deepEqual({ id: logs.body.id, name: logs.body.name, type: logs.body.type }, { id: `${site}/config/logs`, name: 'logs', type: 'Microsoft.Web/sites/config' });
  assert.deepEqual(logs.body.properties.httpLogs.fileSystem, { enabled: false, retentionInDays: null, retentionInMb: 35 });
  assert.deepEqual(logs.body.properties.applicationLogs.fileSystem, { level: 'Off' });
  const logsWrite = await call('PUT', `${site}/config/logs`, { properties: { detailedErrorMessages: { enabled: true } } });
  assert.equal(logsWrite.status, 200);
  const logsAfter = (await call('GET', `${site}/config/logs`)).body.properties;
  assert.equal(logsAfter.detailedErrorMessages.enabled, true);
  assert.deepEqual(logsAfter.failedRequestsTracing, { enabled: false });

  assert.deepEqual((await call('GET', `${site}/config/authsettingsV2`)).body.properties, { platform: { enabled: false } });
  const auth = await call('POST', `${site}/config/authsettings/list`);
  assert.equal(auth.body.properties.enabled, false);
  assert.equal(auth.body.properties.configVersion, 'v1');
  assert.equal(auth.body.properties.clientId, null);

  for (const name of ['metadata', 'azurestorageaccounts']) {
    const empty = await call('POST', `${site}/config/${name}/list`);
    assert.equal(empty.status, 200);
    assert.deepEqual(empty.body.properties, {});
  }
  const mounts = { data: { type: 'AzureFiles', accountName: 'storagecheck', shareName: 'share', mountPath: '/data' } };
  const mountsWrite = await call('PUT', `${site}/config/azurestorageaccounts`, { properties: mounts });
  assert.equal(mountsWrite.status, 200);
  assert.deepEqual(mountsWrite.body.properties, mounts);
  assert.deepEqual((await call('POST', `${site}/config/azurestorageaccounts/list`)).body.properties, mounts);
  assert.deepEqual((await call('PUT', `${site}/config/azurestorageaccounts`, { properties: {} })).body.properties, {});

  const backup = await call('POST', `${site}/config/backup/list`);
  assert.equal(backup.status, 404);
  assert.equal(backup.body.Message, "Backup configuration not found for site 'app-check-03' with slot 'Production'");

  for (const name of ['ftp', 'scm']) {
    const policy = await call('GET', `${site}/basicPublishingCredentialsPolicies/${name}`);
    assert.deepEqual(policy.body, { id: `${site}/basicPublishingCredentialsPolicies/${name}`, name,
      type: 'Microsoft.Web/sites/basicPublishingCredentialsPolicies', location: 'eastus', properties: { allow: true } });
  }
  assert.equal((await call('PUT', `${site}/basicPublishingCredentialsPolicies/ftp`, { properties: { allow: false } })).body.properties.allow, false);
  assert.equal((await call('GET', `${site}/basicPublishingCredentialsPolicies/ftp`)).body.properties.allow, false);
  assert.equal((await call('GET', `${site}/basicPublishingCredentialsPolicies/scm`)).body.properties.allow, true);
  assert.equal((await call('PUT', `${site}/basicPublishingCredentialsPolicies/ftp`, { properties: {} })).status, 400);

  assert.equal((await call('GET', `${sitePath('app-missing')}/config/logs`)).status, 404);
  const siteAfter = (await call('GET', site)).body;
  assert.equal(siteAfter.properties.document, undefined);
});

test('a slot has settings documents of its own', async t => {
  const { call, store } = await fixture(t, ({ resourceId }) => resourceId.endsWith('/config/metadata') ? { durationMs: 0, error: { code: 'Injected', message: 'failed' } } : null);
  const site = sitePath('app-check-04'), slot = `${site}/slots/staging`;
  assert.equal((await call('PUT', plan, { location: 'eastus', kind: 'linux', sku: { name: 'S1' }, properties: { reserved: true } })).status, 200);
  assert.equal((await call('PUT', site, webAppBody)).status, 200);
  assert.equal((await call('GET', `${slot}/config/logs`)).status, 404);
  assert.equal((await call('PUT', slot, webAppBody)).status, 200);
  const written = await call('PUT', `${slot}/config/logs`, { properties: { detailedErrorMessages: { enabled: true } } });
  assert.deepEqual([written.status, written.body.id, written.body.type], [200, `${slot}/config/logs`, 'Microsoft.Web/sites/slots/config']);
  assert.equal((await call('GET', `${slot}/config/logs`)).body.properties.detailedErrorMessages.enabled, true);
  assert.equal((await call('GET', `${site}/config/logs`)).body.properties.detailedErrorMessages.enabled, false);
  assert.equal((await call('PUT', `${slot}/basicPublishingCredentialsPolicies/ftp`, { properties: { allow: false } })).body.type, 'Microsoft.Web/sites/slots/basicPublishingCredentialsPolicies');
  assert.equal((await call('GET', `${site}/basicPublishingCredentialsPolicies/ftp`)).body.properties.allow, true);
  for (const name of ['metadata', 'azurestorageaccounts', 'authsettings']) assert.equal((await call('POST', `${slot}/config/${name}/list`)).status, 200);
  assert.equal((await call('PUT', `${slot}/config/azurestorageaccounts`, { properties: {} })).status, 200);
  assert.deepEqual((await call('GET', `${slot}/config/authsettingsV2`)).body.properties, { platform: { enabled: false } });
  assert.equal((await call('GET', `${slot}/basicPublishingCredentialsPolicies/ftp`)).body.properties.allow, false);
  for (const properties of [{ one: '1', error: 'user' }, { document: 'two' }, {}]) {
    const saved = await call('PUT', `${slot}/config/metadata`, { properties });
    assert.deepEqual([saved.status, saved.body.properties], [200, properties]);
    assert.deepEqual((await call('POST', `${slot}/config/metadata/list`)).body.properties, properties);
  }
  store.resources.get(`${slot}/config/metadata`.toLowerCase()).properties = { one: '1', provisioningState: 'Succeeded' };
  assert.deepEqual((await call('POST', `${slot}/config/metadata/list`)).body.properties, { one: '1' });
  assert.deepEqual((await call('PUT', `${slot}/config/metadata`, { properties: { one: '1', provisioningState: 'Failed' } })).body.properties, { one: '1' });
  for (const body of [{}, { properties: null }, { properties: [] }, { properties: 'one' }]) assert.equal((await call('PUT', `${slot}/config/metadata`, body)).status, 400);
  assert.deepEqual((await call('POST', `${slot}/config/metadata/list`)).body.properties, { one: '1' });
  const template = { $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#', contentVersion: '1.0.0.0',
    resources: [{ type: 'Microsoft.Web/sites/slots/config', name: 'app-check-04/staging/logs', apiVersion: '2024-04-01', properties: { failedRequestsTracing: { enabled: true } } }] };
  const deployment = `${group}/providers/Microsoft.Resources/deployments/logs`;
  await call('PUT', deployment, { properties: { mode: 'Incremental', template } });
  assert.equal((await call('GET', deployment)).body.properties.provisioningState, 'Succeeded');
  const deployed = (await call('GET', `${slot}/config/logs`)).body.properties;
  assert.deepEqual([deployed.failedRequestsTracing, deployed.detailedErrorMessages, deployed.provisioningState], [{ enabled: true }, { enabled: false }, undefined]);
  assert.equal((await call('POST', `${slot}/config/backup/list`)).body.Message, "Backup configuration not found for site 'app-check-04' with slot 'staging'");
  const backup = { backupName: 'nightly', enabled: true };
  assert.equal((await call('PUT', `${slot}/config/backup`, { properties: backup })).status, 200);
  assert.deepEqual((await call('POST', `${slot}/config/backup/list`)).body.properties, backup);
  assert.equal((await call('PUT', `${slot}/basicPublishingCredentialsPolicies/ftp`, { properties: {} })).status, 400);
  assert.equal((await call('DELETE', slot)).status, 200);
  assert.equal((await call('PUT', slot, webAppBody)).status, 200);
  assert.equal((await call('GET', `${slot}/config/logs`)).body.properties.detailedErrorMessages.enabled, false);
});

test('a Function App serves connection strings and slot setting names like a web app', async t => {
  const { call } = await fixture(t);
  const site = sitePath('func-check-01');
  const created = await call('PUT', site, { location: 'eastus', kind: 'functionapp,linux', properties: { serverFarmId: plan,
    siteConfig: { linuxFxVersion: 'NODE|20', appSettings: [{ name: 'FUNCTIONS_EXTENSION_VERSION', value: '~4' }, { name: 'FUNCTIONS_WORKER_RUNTIME', value: 'node' },
      { name: 'AzureWebJobsStorage', value: 'UseDevelopmentStorage=true' }] } } });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const connections = await call('POST', `${site}/config/connectionstrings/list`);
  assert.equal(connections.status, 200);
  assert.deepEqual(connections.body.properties, {});
  const names = await call('GET', `${site}/config/slotConfigNames`);
  assert.deepEqual(names.body.properties, { appSettingNames: null, connectionStringNames: null, azureStorageConfigNames: null });
  assert.equal((await call('GET', `${site}/config/logs`)).status, 200);
});

test('local B1 plans preserve disabled elastic scaling and HyperV', async () => {
  const store = new ResourceStore();
  store.putResourceGroup(subscriptionId, 'web-check', { location: 'northeurope' });
  const call = createReplayTransport({ store });
  const path = plan + '?api-version=' + api;
  const properties = { elasticScaleEnabled: false, hyperV: false, perSiteScaling: false, reserved: true, zoneRedundant: false };
  const body = { location: 'northeurope', properties, sku: { name: 'B1' }, tags: null };
  assert.equal((await call('PUT', path, body)).status, 200);
  const read = await call('GET', path);
  assert.equal(read.status, 200);
  for (const key of ['elasticScaleEnabled', 'hyperV']) {
    assert.equal(read.body.properties[key], false);
    const rejected = await call('PUT', path, { ...body, properties: { ...properties, [key]: true } });
    assert.equal(rejected.body.error.code, 'GlobalStackUnsupportedAppServicePlan');
  }
});

test('reserved false without kind creates a Windows plan', async () => {
  const call = createReplayTransport(), location = 'northeurope', path = plan + '?api-version=' + api;
  await call('PUT', group + '?api-version=2022-09-01', { location });
  const properties = { elasticScaleEnabled: false, hyperV: false, perSiteScaling: false, reserved: false, zoneRedundant: false };
  const body = { location, properties, sku: { name: 'B1' }, tags: null };
  assert.equal((await call('PUT', path, body)).status, 200);
  await call('GET', path);
  await call('GET', path);
  const before = (await call('GET', path)).body;
  assert.equal(before.kind, 'app');
  assert.equal((await call('PUT', path, { ...body, kind: 'linux' })).status, 501);
  assert.deepEqual((await call('GET', path)).body, before);
});

test('a Consumption plan answers kind functionapp', async () => {
  const store = new ResourceStore(), call = createReplayTransport({ store }), location = 'northeurope', path = plan + '?api-version=' + api;
  await call('PUT', group + '?api-version=2022-09-01', { location });
  for (const [kind, sku] of [['functionapp,non-linux', { name: 'Y1', tier: 'Dynamic' }], [undefined, { name: 'Y1' }], ['linux', { name: 'Y1' }], ['linux', { name: 'Y1', tier: 'Dynamic' }], ['functionapp,linux', { name: 'Y1', tier: 'Dynamic' }]]) {
    const reserved = Boolean(kind) && !kind.includes('non-'), put = await call('PUT', path, { location, kind, properties: { reserved }, sku });
    for (const { body } of [put, await call('GET', path)]) assert.deepEqual([body.kind, body.properties.reserved, body.sku.tier, body.sku.capacity], ['functionapp', reserved, 'Dynamic', 0]);
  }
  const kept = (await call('PUT', path, { location, kind: 'functionapp,linux', sku: { name: 'Y1', tier: 'Dynamic' } })).body;
  assert.deepEqual([kept.kind, kept.properties.reserved], ['functionapp', true]);
  const linux = { location, kind: 'functionapp,linux', sku: { name: 'Y1', tier: 'Dynamic' } };
  assert.equal((await call('PUT', path, { ...linux, reserved: false, properties: { reserved: null } })).body.kind, linux.kind);
  await call('PUT', path, { ...linux, properties: { reserved: true } });
  const saved = structuredClone(store.resources.get(plan.toLowerCase()));
  for (const properties of [{ reserved: true, zoneRedundant: true }, { reserved: true, maximumElasticWorkerCount: 9 }, { reserved: false }, {}]) {
    assert.equal((await call('PUT', path, { location, kind: 'linux', properties, sku: { name: 'Y1', tier: 'Dynamic' } })).status, 501);
  }
  for (const more of [{ capacity: -1 }, { capacity: 'bad' }, { size: 'Y2' }]) {
    assert.equal((await call('PUT', path, { location, kind: 'linux', properties: { reserved: true }, sku: { name: 'Y1', tier: 'Dynamic', ...more } })).status, 501);
  }
  assert.deepEqual(store.resources.get(plan.toLowerCase()), saved);
  for (const [kind, reserved, expected] of [[undefined, true, 'functionapp'], ['functionapp,non-linux', false, 'functionapp'], ['functionapp,linux', false, 'functionapp,linux']]) {
    const older = store.resources.get(plan.toLowerCase());
    older.kind = kind;
    older.properties.reserved = reserved;
    restoreState(store, JSON.stringify(serializeState(store)));
    assert.equal(store.resources.get(plan.toLowerCase()).kind, expected);
  }
});

test('a function app without a plan shares the Consumption plan of its region', async () => {
  const store = new ResourceStore(), call = createReplayTransport({ store }), version = '?api-version=' + api;
  await call('PUT', group + '?api-version=2022-09-01', { location: 'northeurope' });
  const create = (name, more) => call('PUT', `${web}/sites/${name}${version}`, { location: 'northeurope', kind: 'functionapp', ...more });
  const before = structuredClone([...store.resources]);
  for (const more of [{ properties: { httpsOnly: 'bad' } }, { properties: { serverFarmId: false } }, { properties: { reserved: true } }, { tags: { long: 'x'.repeat(300) } }, { properties: 'bad' }, { properties: ['bad'] }, { identity: { type: { toString: 1 } } }, { kind: 'app' }, { location: 'a/b' }]) {
    assert.equal((await create('orders', more)).status, 400);
    assert.deepEqual([...store.resources], before);
  }
  for (const [name, kind, expected] of [['one', 'functionapp', 'NorthEuropePlan'], ['two', 'functionapp', 'NorthEuropePlan'], ['three', 'functionapp,linux', 'NorthEuropeLinuxDynamicPlan'], ['four', 'functionapp, linux', 'NorthEuropeLinuxDynamicPlan']]) {
    const made = await create(name, { kind });
    assert.deepEqual([made.status, made.body.properties.serverFarmId], [200, `${web}/serverfarms/${expected}`]);
    const regional = (await call('GET', `${web}/serverfarms/${expected}${version}`)).body;
    assert.deepEqual([regional.kind, regional.sku.name, regional.properties.reserved], ['functionapp', 'Y1', kind !== 'functionapp']);
  }
  await create('five', { location: 'uksouth' });
  const stored = structuredClone([...store.resources]);
  for (const more of [{ properties: { httpsOnly: 'bad' } }, { tags: { long: 'x'.repeat(300) } }]) {
    assert.equal((await create('six', { location: 'uksouth', ...more })).status, 400);
    assert.deepEqual([...store.resources], stored);
  }
  const named = group.replace(/[^/]+$/, 'serverfarms');
  await call('PUT', named + '?api-version=2022-09-01', { location: 'northeurope' });
  for (const name of ['one', 'two']) {
    assert.equal((await call('PUT', `${named}/providers/Microsoft.Web/sites/${name}${version}`, { location: 'eastus', kind: 'functionapp' })).status, 200);
  }
  for (const other of [{ location: 'westeurope', properties: { reserved: true } }, { location: 'eastus', properties: {} },
    { location: 'westeurope', kind: 'functionapp, linux', sku: { name: 'Y1', tier: 'Dynamic' } }]) {
    assert.equal((await call('PUT', `${web}/serverfarms/WestEuropePlan${version}`, { sku: { name: 'Y1' }, ...other })).status, 200);
    const kept = structuredClone([...store.resources]);
    assert.equal((await create('west', { location: 'westeurope' })).status, 400);
    assert.deepEqual([...store.resources], kept);
    assert.equal((await call('GET', `${web}/sites/west${version}`)).status, 404);
    await call('DELETE', `${web}/serverfarms/WestEuropePlan${version}`);
  }
});

test('Windows Y1 accepts a function app with reserved false or omitted', async () => {
  const location = 'eastus', path = plan + '?api-version=' + api;
  const disabled = { reserved: false, elasticScaleEnabled: false, hyperV: false, perSiteScaling: false, zoneRedundant: false };
  for (const properties of [disabled, { reserved: false }, {}, undefined]) {
    const store = new ResourceStore(), call = createReplayTransport({ store });
    await call('PUT', group + '?api-version=2022-09-01', { location });
    const body = { location, sku: { name: 'Y1' }, properties };
    const created = await call('PUT', path, body);
    assert.equal(created.status, 200);
    assert.equal(created.body.properties.reserved, false);
    const site = web + '/sites/orders?api-version=' + api;
    const app = await call('PUT', site, { location, kind: 'functionapp', properties: { serverFarmId: plan } });
    assert.ok([200, 201].includes(app.status), JSON.stringify(app.body));
    assert.equal((await call('GET', site)).body.properties.serverFarmId, plan);
    const before = structuredClone(store.resources.get(plan.toLowerCase()));
    const rejected = await call('PUT', path, { ...body, properties: { reserved: false, zoneRedundant: true } });
    assert.equal(rejected.status, 501);
    for (const [reserved, status] of [[true, 501], ['false', 400]]) assert.equal((await call('PUT', path, { location, sku: { name: 'Y1' }, reserved })).status, status);
    const linux = plan + '-linux?api-version=' + api;
    assert.equal((await call('PUT', linux, { location, sku: { name: 'EP1', tier: 'ElasticPremium', capacity: 1 }, reserved: true })).status, 501);
    const basic = plan + '-basic?api-version=' + api, sku = { name: 'B1' };
    await call('PUT', basic, { location, kind: 'linux', sku, properties: { reserved: true } });
    assert.equal((await call('PUT', basic, { location, sku, reserved: false })).body.properties.reserved, false);
    await call('PUT', linux, { location, sku: { name: 'Y1', tier: 'Dynamic' }, reserved: true });
    const read = (await call('GET', linux)).body;
    assert.equal(read.properties.reserved, undefined);
    assert.equal((await call('PUT', linux, read)).status, 200);
    assert.deepEqual(store.resources.get(plan.toLowerCase()), before);
  }
});

test('a policy decides which plan a new function app uses', async () => {
  const store = new ResourceStore(), call = createReplayTransport({ store }), version = '?api-version=' + api, location = 'northeurope';
  await call('PUT', group + '?api-version=2022-09-01', { location });
  const custom = `${web}/serverfarms/custom`, regional = `${web}/serverfarms/NorthEuropePlan`;
  await call('PUT', custom + version, { location, sku: { name: 'Y1' } });
  const policies = `${group}/providers/Microsoft.Authorization`, definition = group.replace(/\/resourceGroups.*/i, '/providers/Microsoft.Authorization/policyDefinitions/plan');
  const assign = async (type, field, value, operation = 'addOrReplace') => {
    await call('PUT', definition + '?api-version=2021-06-01', { properties: { mode: 'All', policyRule: { if: { field: 'type', equals: type }, then: { effect: 'modify', details: {
      roleDefinitionIds: ['/providers/Microsoft.Authorization/roleDefinitions/b24988ac-6180-42a0-ab88-20f7382dd24c'],
      operations: [{ operation, field, value }] } } } } });
    const made = await call('PUT', policies + '/policyAssignments/plan?api-version=2021-06-01', { location, identity: { type: 'SystemAssigned' }, properties: { policyDefinitionId: definition } });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    return () => call('DELETE', policies + '/policyAssignments/plan?api-version=2021-06-01');
  };
  const create = name => call('PUT', `${web}/sites/${name}${version}`, { location, kind: 'functionapp' });
  let remove;
  for (const operation of ['add', 'addOrReplace']) {
    remove = await assign('Microsoft.Web/sites', 'Microsoft.Web/sites/serverFarmId', custom, operation);
    assert.equal((await create(operation)).body.properties.serverFarmId, custom);
    assert.equal(store.resources.has(regional.toLowerCase()), false);
    await remove();
  }
  remove = await assign('Microsoft.Web/serverfarms', 'Microsoft.Web/serverfarms/reserved', true);
  const before = structuredClone([...store.resources]);
  assert.equal((await create('two')).status, 409);
  assert.deepEqual([...store.resources], before);
  await remove();
  await call('PUT', `${web}/sites/kept${version}`, { location, kind: 'functionapp', properties: { serverFarmId: custom } });
  remove = await assign('Microsoft.Web/sites', 'Microsoft.Web/sites/serverFarmId', '');
  const kept = structuredClone([...store.resources]);
  assert.equal((await call('PUT', `${web}/sites/kept${version}`, { location, kind: 'functionapp', properties: { serverFarmId: custom } })).status, 400);
  assert.deepEqual([...store.resources], kept);
  await remove();
  await call('PUT', definition + '?api-version=2021-06-01', { properties: { mode: 'All', policyRule: { then: { effect: 'deny' },
    if: { allOf: [{ field: 'type', equals: 'Microsoft.Web/sites' }, { field: 'Microsoft.Web/sites/serverFarmId', exists: 'false' }] } } } });
  await call('PUT', policies + '/policyAssignments/plan?api-version=2021-06-01', { properties: { policyDefinitionId: definition } });
  assert.equal((await create('three')).status, 403);
  assert.equal(store.resources.has(`${web}/sites/three`.toLowerCase()) || store.resources.has(regional.toLowerCase()), false);
  await remove();
  await assign('Microsoft.Web/sites', 'Microsoft.Web/sites/serverFarmId', regional + '/');
  assert.equal((await create('three')).status, 404);
  assert.equal(store.resources.has(regional.toLowerCase()), false);
});
