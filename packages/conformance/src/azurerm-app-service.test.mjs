import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { restoreState, serializeState } from '../../core/src/state-format.mjs';
import { createReplayTransport } from './arm-replay-transport.mjs';

// Tests using fixture(t) assert status codes, default documents and messages captured from Azure on 2026-12-09.
const subscriptionId = '00000000-0000-0000-0000-000000000000';
const group = `/subscriptions/${subscriptionId}/resourceGroups/web-check`;
const web = `${group}/providers/Microsoft.Web`;
// azurerm spells the plan type serverFarms.
const plan = `${web}/serverFarms/plan-local`;
const api = '2023-12-01';

async function fixture(t) {
  const store = new ResourceStore();
  store.putResourceGroup(subscriptionId, 'web-check', { location: 'eastus' });
  const server = createArmServer({ store });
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
  return { call, createdPlan };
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
    for (const reserved of [true, 'false']) assert.equal((await call('PUT', path, { location, sku: { name: 'Y1' }, reserved })).status, 501);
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
