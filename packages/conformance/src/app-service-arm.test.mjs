import assert from 'node:assert/strict';
import test from 'node:test';
import { restoreState, serializeState } from '../../core/src/state-format.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { capabilityById, capabilityForResourceType } from '../../core/src/azure-tier1-capabilities.mjs';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { validateWebPlan } from '../../azure-control-plane/src/web-plan-validation.mjs';
import { createEmulatorRuntime } from '../../azure-data-plane/src/emulator-runtime.mjs';
import { createReplayTransport } from './arm-replay-transport.mjs';
import { close, listen, subscriptionId, token } from './app-service-fixture.mjs';

const group = 'web-arm';
const base = `/subscriptions/${subscriptionId}/resourceGroups/${group}/providers/Microsoft.Web`;
const api = '?api-version=2024-11-01';

async function fixture(t, { appServiceRouter = null } = {}) {
  const store = new ResourceStore(), calls = [];
  store.putResourceGroup(subscriptionId, group, { location: 'swedencentral' });
  const server = createArmServer({ store, appServiceRouter,
    onResourcePut: event => calls.push(['put', event.resource.id.split('/providers/Microsoft.Web/')[1], structuredClone(event.resource)]),
    onResourceDelete: async event => { calls.push(['delete', event.resource.id.split('/providers/Microsoft.Web/')[1]]); } });
  const origin = await listen(server);
  t.after(() => close(server));
  const send = async (method, path, body) => {
    const response = await fetch(`${origin}${base}/${path}${path.includes('?') ? '' : api}`, { method,
      headers: { ...token, ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  };
  const plan = (name, sku, extra = {}) => send('PUT', `serverfarms/${name}`, { location: 'swedencentral', kind: 'linux', sku, properties: { reserved: true }, ...extra });
  return { store, calls, send, plan };
}

const hiddenSettings = { appSettings: null, connectionStrings: null };

test('site and slot reads hide settings and a read-modify-write preserves both lists', async () => {
  const store = new ResourceStore(), replay = createReplayTransport({ store });
  store.putResourceGroup(subscriptionId, group, { location: 'swedencentral' });
  const call = (method, path, body) => replay(method, base + '/' + path + api, body);
  const value = crypto.randomUUID();
  const settings = { appSettings: [{ name: 'MODE', value }], connectionStrings: [{ name: 'db', connectionString: value }] };
  assert.equal((await call('PUT', 'sites/shop/config/web', { properties: settings })).status, 404);
  await call('PUT', 'serverfarms/plan', { location: 'swedencentral', sku: { name: 'S1' }, properties: { reserved: true } });
  const connectionStrings = [{ name: 'db', connectionString: value, type: { toString: null } }];
  assert.equal((await call('PUT', 'sites/bad', linuxApp('NODE|22-lts', { connectionStrings }))).status, 400);
  for (const path of ['sites/shop', 'sites/shop/slots/staging']) {
    const put = await call('PUT', path, linuxApp('NODE|22-lts', settings));
    const get = await call('GET', path);
    const list = await call('GET', path.slice(0, path.lastIndexOf('/')));
    for (const item of [put.body, get.body, list.body.value[0]]) {
      assert.deepEqual(item.properties.siteConfig, { linuxFxVersion: 'NODE|22-lts', ...hiddenSettings });
    }
    assert.ok((await call('PUT', path, get.body)).status < 300);
    const web = await call('GET', path + '/config/web');
    assert.ok((await call('PUT', path + '/config/web', web.body)).status < 300);
    assert.equal((await call('POST', path + '/config/appsettings/list')).body.properties.MODE, value);
    assert.equal((await call('POST', path + '/config/connectionstrings/list')).body.properties.db.value, value);
  }
  const config = 'sites/shop/slots/staging/config';
  for (const name of ['authsettings', 'azurestorageaccounts', 'metadata', 'backup']) {
    const path = config + '/' + name;
    assert.ok((await call('PUT', path, { properties: { clientSecret: value } })).status < 300);
    const read = await call('GET', path);
    assert.equal((await call('POST', path + '/list')).body.properties.clientSecret, value);
    if (name === 'authsettings') {
      assert.equal(read.status, 200);
      assert.deepEqual(read.body.properties, {});
      assert.equal((await call('PUT', path, read.body)).status, 200);
      assert.equal((await call('POST', path + '/list')).body.properties.clientSecret, null);
    } else {
      for (const response of [read, await call('GET', 'sites/shop/config/' + name)]) {
        assert.equal(response.status, 405);
        assert.equal(response.body.error.code, 'MethodNotAllowed');
        assert.ok(!JSON.stringify(response.body).includes(value));
      }
    }
  }
  restoreState(store, serializeState(store));
  const list = await call('GET', config);
  assert.equal(list.status, 200);
  assert.ok(list.body.value.some(item => item.name === 'metadata'));
  assert.ok(!JSON.stringify(list.body).includes(value));
});

test('Function Apps keep case-sensitive settings and accept connection types without coercion', async () => {
  const store = new ResourceStore(), replay = createReplayTransport({ store });
  store.putResourceGroup(subscriptionId, group, { location: 'eastus' });
  const path = base + '/sites/orders';
  const values = { MODE: crypto.randomUUID(), mode: crypto.randomUUID() };
  const appSettings = Object.entries(values).map(([name, value]) => ({ name, value }));
  const connectionStrings = [{ name: 'db', connectionString: crypto.randomUUID(), type: { toString: null } }];
  const siteConfig = { appSettings, connectionStrings };
  const body = { location: 'eastus', kind: 'functionapp', properties: { siteConfig } };
  assert.ok((await replay('PUT', path + api, body)).status < 300);
  assert.deepEqual((await replay('POST', path + '/config/appsettings/list' + api)).body.properties, values);
  assert.ok((await replay('PUT', path + '/config/web' + api, { properties: siteConfig })).status < 300);
  for (const invalid of [{ appSettings: [null] }, { connectionStrings: {} }]) {
    assert.equal((await replay('PUT', path + api, { ...body, properties: { siteConfig: invalid } })).status, 400);
  }
  assert.deepEqual(store.resources.get(path.toLowerCase()).properties.siteConfig, siteConfig);
  {
    // A value that looks like a settings resource is answered as it was written.
    const lookalike = name => ({ id: `${path}/config/${name}`, type: 'Microsoft.Web/sites/config', properties: { team: 'ops' } });
    const typed = base + '/sites/typed', typedStrings = [{ name: 'db', connectionString: crypto.randomUUID(), type: lookalike('web') }];
    assert.ok((await replay('PUT', typed + api, { ...body, properties: { siteConfig: { connectionStrings: typedStrings } } })).status < 300);
    assert.deepEqual((await replay('POST', typed + '/config/connectionstrings/list' + api)).body.properties.db.type, lookalike('web'));
    const literal = base.replace('Microsoft.Web', 'Microsoft.Resources') + '/deployments/outputs?api-version=2022-09-01', output = lookalike('metadata');
    const template = { $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#', contentVersion: '1.0.0.0', resources: [],
      outputs: { settings: { type: 'object', value: { '': output, output } } } };
    const deployed = await replay('PUT', literal, { properties: { mode: 'Incremental', template } });
    assert.ok(deployed.status < 300, JSON.stringify(deployed.body));
    assert.deepEqual((await replay('GET', literal)).body.properties.outputs.settings.value, { '': output, output });
  }
  const scope = base.split('/resourceGroups/')[0] + '/providers/Microsoft.Authorization/', app = () => store.resources.get(path.toLowerCase());
  const setConfig = siteConfig => store.change(app(), { properties: { ...app().properties, siteConfig } });
  await replay('PUT', scope + 'policyDefinitions/lists?api-version=2023-04-01', { properties: { mode: 'All', policyRule: {
    if: { field: 'Microsoft.Web/sites/config/appSettings', exists: true }, then: { effect: 'deny' } } } });
  await replay('PUT', scope + 'policyAssignments/lists?api-version=2023-04-01', { properties: { policyDefinitionId: scope + 'policyDefinitions/lists' } });
  for (const properties of [{ appSettings }, { alwaysOn: true }, { appSettings: null, alwaysOn: false }]) {
    const before = structuredClone(app().properties.siteConfig);
    for (const method of ['PUT', 'PATCH']) {
      assert.equal((await replay(method, path + '/config/web' + api, { properties })).status, 403);
      assert.deepEqual(app().properties.siteConfig, before);
    }
  }
  const apiVersion = api.split('=')[1], deployment = base.split('/providers/')[0] + '/providers/Microsoft.Resources/deployments/kept?api-version=2022-09-01';
  const deployed = await replay('PUT', deployment, { properties: { mode: 'Incremental', template: {
    $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#', contentVersion: '1.0.0.0', resources: [
      { type: 'Microsoft.Web/serverfarms', apiVersion, name: 'extra', location: 'eastus', sku: { name: 'Y1', tier: 'Dynamic' } },
      { type: 'Microsoft.Web/sites/config', apiVersion, name: path.split('/').at(-1) + '/web', properties: { appSettings: null, alwaysOn: false } }] } } });
  assert.equal(deployed.body.error?.code, 'InvalidTemplateDeployment');
  assert.equal(store.resources.has((base + '/serverfarms/extra').toLowerCase()), false);
  // A malformed stored list is not kept, so policy does not see it either.
  for (const method of ['PUT', 'PATCH']) {
    setConfig({ ...siteConfig, appSettings: [null] });
    assert.equal((await replay(method, path + '/config/web' + api, { properties: { alwaysOn: false } })).status, 200);
    assert.deepEqual(app().properties.siteConfig, { connectionStrings, alwaysOn: false });
  }
  await replay('DELETE', scope + 'policyAssignments/lists?api-version=2023-04-01');
  for (const method of ['PUT', 'PATCH']) {
    const updated = await replay(method, path + '/config/web' + api, { properties: { alwaysOn: false } });
    assert.ok(updated.status < 300, method + JSON.stringify(updated.body));
  }
  const site = store.resources.get(path.toLowerCase());
  store.change(site, { properties: { ...site.properties, siteConfig: { ...siteConfig, appSettings: [null] } } });
  const kept = await replay('PUT', path + api, { ...body, properties: { serverFarmId: site.properties.serverFarmId, siteConfig: { alwaysOn: false, appSettings: null } } });
  assert.ok(kept.status < 300, JSON.stringify(kept.body));
  assert.deepEqual(store.resources.get(path.toLowerCase()).properties.siteConfig.connectionStrings, connectionStrings);
  // A policy that changes something else does not send the kept lists again.
  await replay('PUT', scope + 'policyDefinitions/tagged?api-version=2023-04-01', { properties: { mode: 'All', policyRule: {
    if: { field: 'type', like: 'Microsoft.Web/sites*' }, then: { effect: 'append', details: [{ field: 'tags.team', value: 'ops' }] } } } });
  await replay('PUT', scope + 'policyAssignments/tagged?api-version=2023-04-01', { properties: { policyDefinitionId: scope + 'policyDefinitions/tagged' } });
  setConfig({ appSettings: [null] });
  const settings = await replay('PUT', path + '/config/web' + api, { properties: { alwaysOn: false } });
  assert.ok(settings.status < 300, JSON.stringify(settings.body));
  const current = store.resources.get(path.toLowerCase());
  store.change(current, { properties: { ...current.properties, siteConfig: { appSettings: [null] } } });
  const appended = await replay('PUT', path + api, { ...body, properties: { serverFarmId: site.properties.serverFarmId, siteConfig: { alwaysOn: false } } });
  assert.ok(appended.status < 300, JSON.stringify(appended.body));
  const after = store.resources.get(path.toLowerCase());
  assert.equal(after.tags?.team, 'ops');
  assert.notDeepEqual(after.properties.siteConfig.appSettings, [null]);
  // What a policy clears is not restored from the stored settings.
  setConfig({ appSettings });
  await replay('PUT', scope + 'policyDefinitions/tagged?api-version=2023-04-01', { properties: { mode: 'All', policyRule: {
    if: { field: 'type', equals: 'Microsoft.Web/sites/config' }, then: { effect: 'modify', details: { roleDefinitionIds: ['/providers/Microsoft.Authorization/roleDefinitions/17d1049b-9a84-46fb-8f53-869881c3d3ab'],
      operations: [{ operation: 'addOrReplace', field: 'Microsoft.Web/sites/config/appSettings', value: null }] } } } } });
  await replay('PUT', scope + 'policyAssignments/tagged?api-version=2023-04-01', { location: 'eastus', identity: { type: 'SystemAssigned' }, properties: { policyDefinitionId: scope + 'policyDefinitions/tagged' } });
  for (const sent of [{ alwaysOn: true, appSettings: [] }, { alwaysOn: true }]) {
    const cleared = await replay('PUT', path + '/config/web' + api, { properties: sent });
    assert.ok(cleared.status < 300, JSON.stringify(cleared.body));
    assert.ok(!app().properties.siteConfig.appSettings?.length);
  }
  // Another document can have a key with the same name.
  await replay('PUT', scope + 'policyDefinitions/tagged?api-version=2023-04-01', { properties: { mode: 'All', policyRule: {
    if: { field: 'type', equals: 'Microsoft.Web/sites/slots/config' }, then: { effect: 'modify', details: { roleDefinitionIds: ['/providers/Microsoft.Authorization/roleDefinitions/17d1049b-9a84-46fb-8f53-869881c3d3ab'],
      operations: [{ operation: 'remove', field: 'Microsoft.Web/sites/slots/config/appSettings' }] } } } } });
  const blue = await replay('PUT', path + '/slots/blue' + api, { location: 'eastus', properties: {} });
  assert.ok(blue.status < 300, JSON.stringify(blue.body));
  assert.ok((await replay('PUT', path + '/slots/blue/config/metadata' + api, { properties: { appSettings: 'blue', other: 'red' } })).status < 300);
  assert.deepEqual((await replay('POST', path + '/slots/blue/config/metadata/list' + api)).body.properties, { other: 'red' });
  await replay('DELETE', scope + 'policyAssignments/tagged?api-version=2023-04-01');
  // A write without a kind keeps the kind, so the stored lists follow the rules of that kind.
  await replay('PUT', base + '/serverfarms/web' + api, { location: 'eastus', kind: 'linux', sku: { name: 'S1' }, properties: { reserved: true } });
  const properties = { serverFarmId: base + '/serverfarms/web', siteConfig: { alwaysOn: false } }, portal = base + '/sites/portal';
  for (const id of [portal, portal + '/slots/next']) {
    const made = await replay('PUT', id + api, { location: 'eastus', kind: 'app,linux', properties });
    assert.ok(made.status < 300, JSON.stringify(made.body));
    const legacy = store.resources.get(id.toLowerCase());
    store.change(legacy, { properties: { ...legacy.properties, siteConfig: { appSettings: [{}] } } });
    const rewritten = await replay('PUT', id + api, { location: 'eastus', properties });
    assert.ok(rewritten.status < 300, JSON.stringify(rewritten.body));
    assert.notDeepEqual(store.resources.get(id.toLowerCase()).properties.siteConfig.appSettings, [{}]);
  }
  const slot = portal + '/slots/worker', cased = { MODE: 'a', mode: 'b' };
  const worker = await replay('PUT', slot + api, { location: 'eastus', kind: 'functionapp,linux',
    properties: { ...properties, siteConfig: { appSettings: Object.entries(cased).map(([name, value]) => ({ name, value })) } } });
  assert.ok(worker.status < 300, JSON.stringify(worker.body));
  const taken = await replay('PUT', slot + api, { location: 'eastus', properties });
  assert.ok(taken.status < 300, JSON.stringify(taken.body));
  // A malformed stored list does not survive a write of the slot settings either.
  const broken = store.resources.get(slot.toLowerCase());
  for (const [method, sent] of [['PUT', { appSettings: null }], ['PATCH', { alwaysOn: false }]]) {
    store.change(store.resources.get(broken.id.toLowerCase()), { properties: { ...broken.properties, siteConfig: { appSettings: [null] } } });
    assert.equal((await replay(method, slot + '/config/web' + api, { properties: sent })).status, 200);
    assert.equal(store.resources.get(broken.id.toLowerCase()).properties.siteConfig.appSettings, undefined);
    assert.equal((await replay('POST', slot + '/config/appsettings/list' + api)).status, 200);
  }
  // A read adds no configuration to an app that has none.
  const bare = base + '/sites/bare';
  const plain = await replay('PUT', bare + api, { location: 'eastus', kind: 'app,linux', properties: { serverFarmId: properties.serverFarmId } });
  assert.ok(plain.status < 300, JSON.stringify(plain.body));
  assert.equal((await replay('GET', bare + api)).body.properties.siteConfig, store.resources.get(bare.toLowerCase()).properties.siteConfig);
  // The name of the resource group does not decide which app a slot belongs to.
  store.putResourceGroup(subscriptionId, 'slots', { location: 'eastus' });
  const other = portal.replace(/\/resourceGroups\/[^/]+/, '/resourceGroups/slots');
  await replay('PUT', other + api, { location: 'eastus', kind: 'app,linux', properties });
  const record = store.resources.get(other.toLowerCase());
  store.change(record, { properties: { ...record.properties, siteConfig: { appSettings: [{}] } } });
  const again = await replay('PUT', other + api, { location: 'eastus', properties });
  assert.ok(again.status < 300, JSON.stringify(again.body));
});

test('config/web merges settings and updates the worker only on success', async () => {
  for (const sku of ['Y1', 'FC1', 'B1']) {
    const calls = [], store = new ResourceStore();
    store.putResourceGroup(subscriptionId, group, { location: 'eastus' });
    const replay = createReplayTransport({ store, onResourcePut: e => calls.push(e.resource) });
    const call = (method, path, body) => replay(method, base + '/' + path + api, body);
    await call('PUT', 'serverfarms/plan', { location: 'eastus', sku: { name: sku }, properties: { reserved: true } });
    const value = crypto.randomUUID();
    const created = await call('PUT', 'sites/shop', { location: 'eastus', kind: sku === 'B1' ? 'app,linux' : 'functionapp,linux',
      properties: { serverFarmId: base + '/serverfarms/plan', siteConfig: { http20Enabled: true, appSettings: [{ name: 'MODE', value }] } } });
    assert.deepEqual(created.body.properties.siteConfig, { http20Enabled: true, ...hiddenSettings });
    assert.equal((await call('POST', 'sites/shop/config/appsettings/list')).body.properties.MODE, value);
    const path = 'sites/shop/config/web';
    const properties = { alwaysOn: false, appSettings: [{ name: 'MODE', value: 'local' }], ftpsState: 'Disabled' };
    if (sku !== 'B1') {
      const count = calls.length;
      for (const properties of [null, { appSettings: [null] }, { connectionStrings: false }]) {
        for (const method of ['PUT', 'PATCH']) assert.equal((await call(method, path, { properties })).status, 400);
      }
      assert.equal(calls.length, count);
      const linuxFxVersion = 'DOTNET-ISOLATED|8.0', put = await call('PUT', path, { properties: { linuxFxVersion } });
      assert.equal(put.status, 200, sku);
      assert.deepEqual(put.body.properties, { http20Enabled: true, linuxFxVersion, ...hiddenSettings });
      assert.equal((await call('POST', 'sites/shop/config/appsettings/list')).body.properties.MODE, value);
      const patch = await call('PATCH', path, { properties });
      assert.equal(patch.status, 200);
      assert.deepEqual(patch.body.properties, { ...put.body.properties, ...properties, ...hiddenSettings });
      assert.deepEqual((await call('GET', path)).body.properties, patch.body.properties);
      assert.deepEqual((await call('GET', 'sites/shop')).body.properties.siteConfig, patch.body.properties);
      assert.equal((await call('POST', 'sites/shop/config/appsettings/list')).body.properties.MODE, 'local');
      assert.deepEqual(calls.at(-1).properties.siteConfig, { http20Enabled: true, linuxFxVersion, ...properties });
      assert.equal(store.resources.has((base + '/' + path).toLowerCase()), false);
      continue;
    }
    assert.equal((await call('PATCH', path, { properties })).status, 200, sku);
    assert.deepEqual(calls.at(-1).properties.siteConfig.appSettings, properties.appSettings);
    const count = calls.length;
    assert.equal((await call('PATCH', path, { properties: { appSettings: [{ name: 'MODE', value: 1 }] } })).status, 400);
    assert.equal(calls.length, count);
    assert.deepEqual((await call('GET', path)).body.properties, { http20Enabled: true, ...properties, ...hiddenSettings });
  }
});

const linuxApp = (fx, extra = {}) => ({ location: 'swedencentral', kind: 'app,linux',
  properties: { serverFarmId: `${base}/serverfarms/plan`, httpsOnly: true, siteConfig: { linuxFxVersion: fx, ...extra } } });

test('Linux and Windows web plans are accepted as metadata, other shapes stay explicit gaps', () => {
  for (const [name, tier] of [['B1', 'Basic'], ['S1', 'Standard'], ['P1v3', 'PremiumV3'], ['P0v3', undefined], ['F1', 'Free'], ['P1mv3', 'PremiumMV3']]) {
    assert.equal(validateWebPlan({ kind: 'linux', sku: { name, ...(tier ? { tier } : {}) }, properties: { reserved: true } }), null, name);
  }
  assert.equal(validateWebPlan({ kind: 'app', sku: { name: 'S1', tier: 'Standard' }, properties: {} }), null);
  // Shapes Azure accepted in a live check on 2026-12-08: no kind with reserved true, app,linux, and an elastic limit on a dedicated plan.
  assert.equal(validateWebPlan({ sku: { name: 'S1', tier: 'Standard' }, properties: { reserved: true } }), null);
  assert.equal(validateWebPlan({ kind: 'app,linux', sku: { name: 'B1', tier: 'Basic' }, properties: { reserved: true, zoneRedundant: false, maximumElasticWorkerCount: 1 } }), null);
  assert.equal(validateWebPlan({ kind: 'linux', sku: { name: 'S1', tier: 'Standard' }, properties: { reserved: true, maximumElasticWorkerCount: 20 } }), null);
  assert.equal(validateWebPlan({ kind: 'linux', sku: { name: 'S1', tier: 'Standard' }, properties: { reserved: true, maximumElasticWorkerCount: 0 } }).status, 501);
  assert.equal(validateWebPlan({ kind: 'linux', sku: { name: 'B1', tier: 'Standard' }, properties: { reserved: true } }).status, 501);
  assert.equal(validateWebPlan({ kind: 'linux', sku: { name: 'S1', capacity: 31 }, properties: { reserved: true } }).status, 501);
  assert.equal(validateWebPlan({ sku: { name: 'P0v3', tier: 'PremiumV3' }, properties: {} }), null);
  assert.equal(validateWebPlan({ kind: 'linux', sku: { name: 'Z9' }, properties: { reserved: true } }).status, 400);
});

function planReplay() {
  const store = new ResourceStore();
  store.putResourceGroup(subscriptionId, group, { location: 'eastus' });
  return createReplayTransport({ store });
}

const basic = { location: 'northeurope', sku: { name: 'B1', tier: 'Basic', capacity: 1 } };

test('dedicated plans default to Windows and reject unsupported zones', async () => {
  const send = planReplay(), path = `${base}/serverfarms/plan?api-version=2023-12-01`;
  assert.equal((await send('PUT', path, { ...basic, properties: { zoneRedundant: true } })).status, 501);
  assert.equal((await send('GET', path)).status, 404);
  const created = await send('PUT', path, basic);
  assert.deepEqual([created.body.kind, created.body.properties.reserved], ['app', false]);
  const read = (await send('GET', path)).body;
  assert.deepEqual([read.kind, read.properties.reserved], ['app', false]);
});

test('a web app with a vault reference deploys on a default Windows plan', async () => {
  const send = planReplay(), apiVersion = '2023-12-01', serverFarmId = "[resourceId('Microsoft.Web/serverfarms', 'plan-partner-12345678')]";
  const path = `/subscriptions/${subscriptionId}/resourceGroups/${group}/providers/Microsoft.Resources/deployments/apps`;
  const site = { type: 'Microsoft.Web/sites', apiVersion, location: basic.location, identity: { type: 'SystemAssigned' } };
  const config = { minTlsVersion: '1.2', ftpsState: 'Disabled' };
  const vault = 'kvpartner12345678', vaultItem = `[resourceId('Microsoft.KeyVault/vaults/secrets', '${vault}', 'partner-token')]`;
  const template = { $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#', contentVersion: '1.0.0.0',
    parameters: { partnerToken: { type: 'secureString' } },
    variables: {
      secretsUser: "[subscriptionResourceId('Microsoft.Authorization/roleDefinitions', '4633458b-17de-408a-b874-0445c86b69e6')]",
    }, resources: [
      { type: 'Microsoft.Web/serverfarms', apiVersion, name: 'plan-partner-12345678', ...basic },
      { type: 'Microsoft.KeyVault/vaults', apiVersion: '2023-07-01', name: 'kvpartner12345678', location: basic.location,
        properties: { tenantId: '[tenant().tenantId]', sku: { family: 'A', name: 'standard' }, enableRbacAuthorization: true,
          accessPolicies: [], softDeleteRetentionInDays: 7 } },
      { type: 'Microsoft.KeyVault/vaults/secrets', apiVersion: '2023-07-01', name: 'kvpartner12345678/partner-token',
        dependsOn: ["[resourceId('Microsoft.KeyVault/vaults', 'kvpartner12345678')]"], properties: { value: "[parameters('partnerToken')]", contentType: 'text/plain' } },
      { ...site, name: 'partnerapp12345678', dependsOn: [serverFarmId, vaultItem], properties: { serverFarmId, httpsOnly: true, siteConfig: { ...config,
        appSettings: [{ name: 'PARTNER_TOKEN', value: '@Microsoft.KeyVault(VaultName=kvpartner12345678;SecretName=partner-token)' }] } } },
      { type: 'Microsoft.Authorization/roleAssignments', apiVersion: '2022-04-01', scope: 'Microsoft.KeyVault/vaults/kvpartner12345678',
        name: "[guid(resourceId('Microsoft.KeyVault/vaults', 'kvpartner12345678'), resourceId('Microsoft.Web/sites', 'partnerapp12345678'), variables('secretsUser'))]",
        dependsOn: ["[resourceId('Microsoft.Web/sites', 'partnerapp12345678')]", "[resourceId('Microsoft.KeyVault/vaults', 'kvpartner12345678')]"],
        properties: { roleDefinitionId: "[variables('secretsUser')]", principalType: 'ServicePrincipal',
          principalId: "[reference(resourceId('Microsoft.Web/sites', 'partnerapp12345678'), '2023-12-01', 'full').identity.principalId]" } },
    ] };
  const body = { properties: { mode: 'Incremental', template, parameters: { partnerToken: { value: 'sample' } } } };
  assert.equal((await send('POST', path + '/validate?api-version=2025-04-01', body)).status, 200);
  const result = await send('PUT', path + '?api-version=2025-04-01', body);
  assert.equal(result.body.properties.provisioningState, 'Succeeded');
  const app = (await send('GET', base + '/sites/partnerapp12345678?api-version=' + apiVersion)).body;
  assert.equal(app.kind, 'app');
  assert.equal(app.properties.serverFarmId, base + '/serverfarms/plan-partner-12345678');
});

test('a default Windows plan hosts the function app with queue settings', async () => {
  const send = planReplay(), apiVersion = '2023-12-01', serverFarmId = "[resourceId('Microsoft.Web/serverfarms', 'plan-invoices-12345678')]";
  const path = `/subscriptions/${subscriptionId}/resourceGroups/${group}/providers/Microsoft.Resources/deployments/apps`;
  const site = { type: 'Microsoft.Web/sites', apiVersion, location: basic.location, identity: { type: 'SystemAssigned' } };
  const config = { minTlsVersion: '1.2', ftpsState: 'Disabled' };
  const storage = "[resourceId('Microsoft.Storage/storageAccounts', 'stfnhost12345678')]";
  const ns = "[resourceId('Microsoft.ServiceBus/namespaces', 'sbtrigger12345678')]";
  const queue = "[resourceId('Microsoft.ServiceBus/namespaces/queues', 'sbtrigger12345678', 'invoices')]";
  const template = { $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#', contentVersion: '1.0.0.0',
    resources: [
      { type: 'Microsoft.Web/serverfarms', apiVersion, name: 'plan-invoices-12345678', ...basic },
      { type: 'Microsoft.Storage/storageAccounts', apiVersion: '2023-05-01', name: 'stfnhost12345678', location: basic.location,
        kind: 'StorageV2', sku: { name: 'Standard_LRS' }, properties: { supportsHttpsTrafficOnly: true, minimumTlsVersion: 'TLS1_2', allowBlobPublicAccess: false } },
      { type: 'Microsoft.ServiceBus/namespaces', apiVersion: '2024-01-01', name: 'sbtrigger12345678', location: basic.location,
        sku: { name: 'Standard', tier: 'Standard' }, properties: { minimumTlsVersion: '1.2' } },
      { type: 'Microsoft.ServiceBus/namespaces/queues', apiVersion: '2024-01-01', name: 'sbtrigger12345678/invoices',
        dependsOn: [ns], properties: { lockDuration: 'PT1M', maxDeliveryCount: 8 } },
      { ...site, name: 'fninvoice12345678', kind: 'functionapp', dependsOn: [serverFarmId, storage, queue, ns],
        properties: { serverFarmId, httpsOnly: true, siteConfig: { ...config, alwaysOn: true, netFrameworkVersion: 'v8.0', appSettings: [
          { name: 'AzureWebJobsStorage', value: "[format('DefaultEndpointsProtocol=https;AccountName={0};AccountKey={1};EndpointSuffix={2}', 'stfnhost12345678', listKeys(resourceId('Microsoft.Storage/storageAccounts', 'stfnhost12345678'), '2023-05-01').keys[0].value, environment().suffixes.storage)]" },
          { name: 'FUNCTIONS_EXTENSION_VERSION', value: '~4' },
          { name: 'FUNCTIONS_WORKER_RUNTIME', value: 'dotnet-isolated' },
          { name: 'InvoiceBus__fullyQualifiedNamespace', value: "[format('{0}.servicebus.windows.net', 'sbtrigger12345678')]" },
          { name: 'InvoiceQueue', value: 'invoices' },
        ] } } },
    ] };
  const body = { properties: { mode: 'Incremental', template } };
  assert.equal((await send('POST', path + '/validate?api-version=2025-04-01', body)).status, 200);
  const result = await send('PUT', path + '?api-version=2025-04-01', body);
  assert.equal(result.body.properties.provisioningState, 'Succeeded');
  const settings = (await send('POST', base + '/sites/fninvoice12345678/config/appsettings/list?api-version=' + apiVersion)).body.properties;
  assert.equal(/AccountName=stfnhost12345678;AccountKey=[^;]+;EndpointSuffix=core\.windows\.net$/.test(settings.AzureWebJobsStorage), true);
  assert.equal(settings.InvoiceBus__fullyQualifiedNamespace, 'sbtrigger12345678.servicebus.windows.net');
  assert.equal(settings.InvoiceQueue, 'invoices');
  const app = (await send('GET', base + '/sites/fninvoice12345678?api-version=' + apiVersion)).body;
  assert.equal(app.properties.serverFarmId, base + '/serverfarms/plan-invoices-12345678');
});

test('dedicated plan capacity survives updates and refused writes', async () => {
  const send = planReplay();
  for (const [name, reserved] of [['B1', true], ['S1', false], ['P0v3', false]]) {
    const path = `${base}/serverfarms/${name}${api}`;
    const plan = { location: 'eastus', kind: reserved ? 'linux' : 'app', sku: { name, capacity: 30 }, properties: { reserved } };
    assert.equal((await send('PUT', path, plan)).body.sku.capacity, 30);
    const current = (await send('GET', path)).body;
    current.sku.capacity = 2;
    assert.equal((await send('PUT', path, current)).body.sku.capacity, 2);
    assert.equal((await send('PUT', path, { ...plan, sku: { name, capacity: 31 } })).status, 501);
    for (const properties of [{ zoneRedundant: true }, { perSiteScaling: true }]) {
      assert.equal((await send('PUT', path, { ...plan, properties: { reserved, ...properties } })).status, 501);
    }
    assert.equal((await send('GET', path)).body.sku.capacity, 2);
  }
});

test('B1 refuses fields generated only for P0v3 among dedicated plans', async () => {
  const send = planReplay(), path = `${base}/serverfarms/worker${api}`;
  for (const properties of [{ name: 'worker' }, { numberOfWorkers: 1 }, { currentNumberOfWorkers: 1 }]) {
    const plan = { location: 'eastus', kind: 'app', sku: { name: 'B1', capacity: 2 }, properties };
    assert.equal((await send('PUT', path, plan)).status, 501);
  }
  assert.equal((await send('GET', path)).status, 404);
});

test('templates validate without creating regional plans and share them on deployment', async () => {
  const send = planReplay();
  const path = `/subscriptions/${subscriptionId}/resourceGroups/${group}/providers/Microsoft.Resources/deployments/regional`;
  const resources = ['functionapp', 'functionapp, linux'].flatMap((kind, index) => ['one', 'two'].map(suffix => ({
    type: 'Microsoft.Web/sites', apiVersion: '2024-11-01', name: `app${index}${suffix}`, location: 'eastus', kind,
    properties: { httpsOnly: true, reserved: null },
  })));
  const body = { properties: { mode: 'Incremental', template: {
    $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#', contentVersion: '1.0.0.0', resources,
  } } };
  const validation = await send('POST', path + '/validate?api-version=2025-04-01', body);
  assert.equal(validation.status, 200, JSON.stringify(validation.body));
  const plans = ['EastUSPlan', 'EastUSLinuxDynamicPlan'].map(name => base + '/serverfarms/' + name);
  for (const plan of plans) assert.equal((await send('GET', plan + api)).status, 404);
  assert.equal((await send('GET', base + '/sites/app0one' + api)).status, 404);
  for (let attempt = 0; attempt < 2; attempt++) {
    const deployed = await send('PUT', path + '?api-version=2025-04-01', body);
    assert.equal(deployed.body.properties?.provisioningState, 'Succeeded', JSON.stringify(deployed.body));
  }
  for (const [index, plan] of plans.entries()) {
    const read = (await send('GET', plan + api)).body;
    assert.deepEqual([read.sku.name, read.properties.reserved], ['Y1', index === 1]);
    for (const suffix of ['one', 'two']) {
      assert.equal((await send('GET', base + `/sites/app${index}${suffix}` + api)).body.properties.serverFarmId, plan);
    }
  }
});

for (const [kind, properties, plan] of [
  ['functionapp', null, 'EastUSPlan'],
  ['functionapp,linux', { reserved: 'bad' }, 'EastUSLinuxDynamicPlan'],
]) {
  test(`template validation and deployment reject ${kind} with properties ${JSON.stringify(properties)}`, async () => {
    const send = planReplay();
    const path = `/subscriptions/${subscriptionId}/resourceGroups/${group}/providers/Microsoft.Resources/deployments/invalid`;
    for (const apiVersion of ['2024-11-01', '2023-12-01']) {
      const site = { type: 'Microsoft.Web/sites', apiVersion, name: 'invalidapp', location: 'eastus', kind, properties };
      const template = { $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#',
        contentVersion: '1.0.0.0', resources: [site] };
      const body = { properties: { mode: 'Incremental', template } };
      for (const [method, suffix] of [['POST', '/validate'], ['PUT', '']]) {
        const result = await send(method, path + suffix + '?api-version=2025-04-01', body);
        assert.equal(result.status, 400, JSON.stringify(result.body));
        assert.equal((await send('GET', base + '/sites/invalidapp' + api)).status, 404);
        assert.equal((await send('GET', base + '/serverfarms/' + plan + api)).status, 404);
      }
    }
  });
}

test('Function App updates keep an explicitly chosen plan when no plan is supplied', async () => {
  const send = planReplay();
  const serverFarmId = base + '/serverfarms/chosen';
  const path = base + '/sites/worker' + api;
  const deployment = `/subscriptions/${subscriptionId}/resourceGroups/${group}/providers/Microsoft.Resources/deployments/chosen?api-version=2025-04-01`;
  const site = { location: 'eastus', kind: 'functionapp' };
  await send('PUT', serverFarmId + api, { location: 'eastus', sku: { name: 'Y1' } });
  assert.equal((await send('PUT', path, { ...site, properties: { serverFarmId } })).body.properties.serverFarmId, serverFarmId);
  for (const properties of [{}, { serverFarmId: null }, { serverFarmId: '' }]) {
    const result = await send('PUT', path, { ...site, properties });
    assert.equal(result.body.properties?.serverFarmId, serverFarmId, JSON.stringify(result.body));
    const template = { $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#',
      contentVersion: '1.0.0.0', resources: [{ ...site, type: 'Microsoft.Web/sites', apiVersion: '2024-11-01', name: 'worker', properties }] };
    const deployed = await send('PUT', deployment, { properties: { mode: 'Incremental', template } });
    assert.equal(deployed.body.properties?.provisioningState, 'Succeeded', JSON.stringify(deployed.body));
    assert.equal((await send('GET', path)).body.properties.serverFarmId, serverFarmId);
  }
  assert.equal((await send('GET', base + '/serverfarms/EastUSPlan' + api)).status, 404);
});

test('a later deployment failure keeps the app and its regional plan', async () => {
  const send = planReplay();
  const path = `/subscriptions/${subscriptionId}/resourceGroups/${group}/providers/Microsoft.Resources/deployments/partial`;
  const site = { type: 'Microsoft.Web/sites', apiVersion: '2023-12-01', location: 'eastus', kind: 'functionapp' };
  const template = { $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#',
    contentVersion: '1.0.0.0', resources: [
      { ...site, name: 'first', properties: {} },
      { ...site, name: 'second', dependsOn: ["[resourceId('Microsoft.Web/sites', 'first')]"],
        properties: { serverFarmId: base + '/serverfarms/missing' } },
    ] };
  await send('PUT', path + '?api-version=2025-04-01', { properties: { mode: 'Incremental', template } });
  const result = await send('GET', path + '?api-version=2025-04-01');
  assert.equal(result.body.properties?.provisioningState, 'Failed', JSON.stringify(result.body));
  const plan = base + '/serverfarms/EastUSPlan';
  assert.equal((await send('GET', plan + api)).body.sku.name, 'Y1');
  assert.equal((await send('GET', base + '/sites/first' + api)).body.properties.serverFarmId, plan);
  assert.equal((await send('GET', base + '/sites/second' + api)).status, 404);
});

test('validation knows the plan that an earlier app makes and accepts deferred settings again', async () => {
  const store = new ResourceStore(), send = createReplayTransport({ store });
  store.putResourceGroup(subscriptionId, group, { location: 'eastus' });
  const type = 'Microsoft.Web/sites', apiVersion = '2024-04-01', location = 'eastus', kind = 'functionapp';
  const template = { $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#', contentVersion: '1.0.0.0', resources: [
    { type: 'Microsoft.Web/serverfarms', apiVersion, name: 'source', location, sku: { name: 'Y1', tier: 'Dynamic' }, properties: { reserved: false } },
    { type, apiVersion, name: 'first', location, kind, dependsOn: ["[resourceId('Microsoft.Web/serverfarms', 'source')]"],
      properties: { reserved: "[reference(resourceId('Microsoft.Web/serverfarms', 'source'), '2024-04-01').reserved]" } },
    { type, apiVersion, name: 'second', location, kind, dependsOn: ["[resourceId('Microsoft.Web/sites', 'first')]"],
      properties: { serverFarmId: "[resourceId('Microsoft.Web/serverfarms', 'EastUSPlan')]" } }] };
  const path = base.split('/providers/')[0] + '/providers/Microsoft.Resources/deployments/regional', version = '?api-version=2022-09-01';
  const body = { properties: { mode: 'Incremental', template } };
  for (let round = 0; round < 2; round += 1) {
    const before = [...store.resources.keys()];
    const validated = await send('POST', path + '/validate' + version, body);
    assert.equal(validated.status, 200, JSON.stringify(validated.body));
    assert.deepEqual([...store.resources.keys()], before);
    await send('PUT', path + version, body);
    assert.equal((await send('GET', path + version)).body.properties.provisioningState, 'Succeeded');
  }
  await send('PUT', base + '/serverfarms/WestUSPlan' + api, { location: 'westus', kind: 'functionapp', sku: { name: 'Y1', tier: 'Dynamic' } });
  const kept = structuredClone([...store.resources]);
  const check = resource => send('POST', path + '/validate' + version, { properties: { mode: 'Incremental', template: { ...template, resources: [{ apiVersion, ...resource }] } } });
  assert.equal((await check({ type, name: 'third', location: 'westus', kind })).status, 200);
  assert.equal((await check({ type, name: 'fourth', location: 'westus', kind, properties: { serverFarmId: base + '/serverfarms/WestUSPlan' } })).status, 200);
  assert.deepEqual([...store.resources], kept);
  const encoded = base + '/serverfarms/%57estUSPlan';
  assert.equal((await check({ type, name: 'fourth', location: 'westus', kind, properties: { serverFarmId: encoded } })).status, 200);
  store.change(store.resources.get((base + '/sites/second').toLowerCase()), { properties: { serverFarmId: encoded } });
  assert.equal((await check({ type, name: 'second', location: 'westus', kind })).status, 200);
  const orphan = { type, name: 'orphan', location, kind };
  store.change(store.resources.get((base + '/sites/first').toLowerCase()), { properties: { serverFarmId: base + '/serverfarms/gone' } });
  assert.notEqual((await check({ ...orphan, name: 'first' })).status, 200);
  assert.equal((await check(orphan)).status, 200);
  assert.equal((await check({ type: 'Microsoft.Web/serverfarms', name: 'elastic', location, kind: 'elastic', sku: { name: 'EP2', tier: 'ElasticPremium', size: 42, capacity: 1 } })).status, 400);
});

test('Y1 accepts consumption fields without a tier and invalid SKU names leave the plan unchanged', async () => {
  const store = new ResourceStore(), send = createReplayTransport({ store });
  store.putResourceGroup(subscriptionId, group, { location: 'eastus' });
  const path = base + '/serverfarms/worker' + api;
  const sku = { name: 'Y1', family: 'Y', size: 'Y1', capacity: 0 };
  const linux = path.replace('/worker?', '/linux?');
  await send('PUT', linux, { location: 'eastus', kind: 'functionapp', sku: { ...sku, tier: 'Dynamic' }, properties: { reserved: true } });
  assert.equal((await send('PUT', linux, { location: 'eastus', sku })).body.properties.reserved, true);
  assert.equal((await send('PUT', path, { location: 'eastus', sku })).body.sku.tier, 'Dynamic');
  assert.equal((await send('PUT', path, { location: 'eastus', sku: { ...sku, family: null, size: null, capacity: null } })).body.sku.capacity, 0);
  assert.equal((await send('PUT', path.replace('/worker?', '/flex?'), { location: 'eastus', sku: { name: 'FC1', capacity: null }, properties: { reserved: true } })).status, 501);
  const other = path.replace('/worker?', '/other?');
  for (const change of [{ name: 'Y1' }, { name: 'Y1', family: null }]) {
    await send('PUT', other, { location: 'eastus', kind: 'functionapp', sku: { ...sku, tier: 'Dynamic' }, properties: { reserved: true } });
    assert.equal((await send('PUT', other, { location: 'eastus', sku: change })).body.properties.reserved, false);
  }
  const site = { location: 'eastus', kind: 'functionapp', properties: { reserved: true } }, app = base + '/sites/kept' + api, serverFarmId = linux.split('?')[0];
  assert.equal((await send('PUT', app, { ...site, kind: 'functionapp,linux', properties: { serverFarmId } })).status, 200);
  const template = { $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#', contentVersion: '1.0.0.0',
    resources: [{ type: 'Microsoft.Web/sites', apiVersion: '2024-04-01', name: 'kept', ...site }] };
  const stored = structuredClone([...store.resources]);
  for (const [kind, status, properties = site.properties] of [['functionapp', 200], [undefined, 200], [['functionapp'], 400], [null, 400],
    [undefined, 400, null], [undefined, 400, []], [undefined, 400, { reserved: 'bad' }]]) {
    Object.assign(template.resources[0], { kind, properties });
    const validated = await send('POST', base.split('/providers/')[0] + '/providers/Microsoft.Resources/deployments/kept/validate?api-version=2022-09-01',
      { properties: { mode: 'Incremental', template } });
    assert.equal(validated.status, status, JSON.stringify(validated.body));
    assert.deepEqual([...store.resources], stored);
  }
  assert.equal((await send('PUT', app, site)).body.properties.serverFarmId, serverFarmId);
  const before = structuredClone([...store.resources]);
  for (const name of [['B1'], 1]) {
    assert.equal((await send('PUT', path, { location: 'eastus', sku: { name } })).status, 400);
  }
  assert.deepEqual([...store.resources], before);
});

test('Elastic Premium plans retain platform and worker limits', async () => {
  const send = planReplay();
  for (const [name, reserved] of [['EP1', true], ['EP1', false], ['EP2', false], ['EP3', false]]) {
    const path = `${base}/serverfarms/${name}${reserved}${api}`;
    const plan = { location: 'eastus', kind: 'elastic', sku: { name, tier: 'ElasticPremium', capacity: 20 },
      properties: { reserved, maximumElasticWorkerCount: 100 } };
    assert.equal((await send('PUT', path, plan)).body.sku.capacity, 20);
    assert.equal((await send('PUT', path, { ...plan, sku: { ...plan.sku, capacity: 21 } })).status, 501);
    plan.properties.maximumElasticWorkerCount = 101;
    assert.equal((await send('PUT', path, plan)).status, 501);
    const read = (await send('GET', path)).body;
    assert.equal((await send('PUT', path, { ...read, properties: { ...read.properties, numberOfWorkers: 2 } })).status, 501);
    for (const change of [{ reserved: 'false' }, { sku: { ...read.sku, family: [] } }, { sku: { ...read.sku, size: 42 } }]) {
      assert.equal((await send('PUT', path, { ...read, ...change, tags: { bad: 'yes' } })).status, 400);
    }
    assert.equal((await send('GET', path)).body.tags?.bad, undefined);
    assert.equal((await send('PUT', path, read)).status, 200);
    const updated = (await send('GET', path)).body;
    assert.deepEqual(updated.sku, read.sku);
    assert.deepEqual([updated.sku.capacity, updated.properties.reserved, updated.properties.maximumElasticWorkerCount], [20, reserved, 100]);
  }
});

test('a B1 update without reserved defaults to Windows and accepts a Windows site', async () => {
  const send = planReplay(), serverFarmId = base + '/serverfarms/orders', path = serverFarmId + api;
  const body = { location: 'eastus', sku: { name: 'B1' } };
  assert.equal((await send('PUT', path, { ...body, kind: 'linux', properties: { reserved: true } })).body.properties.reserved, true);
  const updated = (await send('PUT', path, body)).body;
  assert.deepEqual([updated.kind, updated.properties.reserved], ['app', false]);
  const site = { location: 'eastus', kind: 'app', properties: { serverFarmId } };
  assert.equal((await send('PUT', base + '/sites/orders' + api, site)).status, 200);
});

test('an EP1 update to EP2 defaults to Windows and rejects Linux', async () => {
  const send = planReplay(), path = base + '/serverfarms/orders' + api;
  const plan = name => ({ location: 'eastus', kind: 'elastic', sku: { name, tier: 'ElasticPremium', capacity: 1 } });
  const properties = { reserved: true };
  assert.equal((await send('PUT', path, { ...plan('EP1'), properties })).body.properties.reserved, true);
  assert.equal((await send('PUT', path, plan('EP2'))).status, 200);
  assert.equal((await send('PUT', path, { ...plan('EP2'), properties })).status, 501);
  const read = (await send('GET', path)).body;
  assert.deepEqual([read.sku.name, read.properties.reserved], ['EP2', false]);
  for (const identity of ['bad', { type: { toString: 1 } }, { type: 'UserAssigned', userAssignedIdentities: [] }]) {
    assert.equal((await send('PUT', path, { ...read, identity })).status, 400);
    assert.deepEqual((await send('GET', path)).body.identity, undefined);
  }
});

test('Y1 with only a SKU name replaces a Linux plan with Windows', async () => {
  const send = planReplay(), path = base + '/serverfarms/orders' + api;
  for (const name of ['B1', 'Y1']) {
    const linux = { location: 'eastus', sku: { name }, properties: { reserved: true } };
    assert.equal((await send('PUT', path, linux)).body.properties.reserved, true);
    const updated = await send('PUT', path, { location: 'eastus', sku: { name: 'Y1' } });
    for (const { body } of [updated, await send('GET', path)]) {
      assert.deepEqual([body.sku.name, body.kind, body.properties.reserved], ['Y1', 'functionapp', false]);
    }
  }
});

test('a Linux Y1 plan retains reserved when a Dynamic update omits properties', async () => {
  const send = planReplay(), path = base + '/serverfarms/orders' + api;
  const body = { location: 'eastus', kind: 'functionapp,linux', sku: { name: 'Y1', tier: 'Dynamic' } };
  assert.equal((await send('PUT', path, { ...body, properties: { reserved: true } })).status, 200);
  const updated = await send('PUT', path, body);
  assert.equal(updated.status, 200);
  assert.equal(updated.body.properties.reserved, true);
  assert.equal((await send('GET', path)).body.properties.reserved, true);
  assert.equal((await send('PUT', path, { location: body.location, sku: body.sku })).status, 200);
  const stored = (await send('GET', path)).body;
  assert.equal(stored.properties.reserved, true);
  assert.equal((await send('PUT', path, stored)).status, 200);
  assert.equal((await send('PUT', path, { ...body, properties: { reserved: null } })).status, 200);
  assert.equal((await send('GET', path)).body.properties.reserved, true);
  const windows = path.replace('orders', 'returns');
  assert.equal((await send('PUT', windows, { location: body.location, sku: body.sku, properties: { reserved: null } })).status, 200);
  assert.equal((await send('GET', windows)).body.properties.reserved, false);
});

test('Windows plans default reserved on write and after restoring older records', async () => {
  const store = new ResourceStore(), path = base + '/serverfarms';
  store.putResourceGroup(subscriptionId, group, { location: 'eastus' });
  const send = createReplayTransport({ store });
  const created = await send('PUT', path + '/orders' + api, { ...basic, kind: 'app' });
  assert.equal(created.body.properties.reserved, false);
  const state = structuredClone(serializeState(store));
  delete state.resources[0].value.properties.reserved;
  restoreState(store, state);
  assert.equal((await send('GET', path + '/orders' + api)).body.properties.reserved, false);
  assert.equal((await send('GET', path + api)).body.value[0].properties.reserved, false);
});

test('Windows Elastic Premium plans without kind validate and deploy with a function app', async () => {
  const location = 'eastus', apiVersion = '2023-12-01', serverFarmId = "[resourceId('Microsoft.Web/serverfarms', 'hosting')]";
  const path = `/subscriptions/${subscriptionId}/resourceGroups/${group}/providers/Microsoft.Resources/deployments/orders`;
  const siteConfig = { netFrameworkVersion: 'v8.0', appSettings: [{ name: 'FUNCTIONS_WORKER_RUNTIME', value: 'dotnet-isolated' }] };
  for (const name of ['EP1', 'EP2', 'EP3']) {
    const send = planReplay();
    const template = { $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#', contentVersion: '1.0.0.0', resources: [
      { type: 'Microsoft.Web/serverfarms', apiVersion, name: 'hosting', location, sku: { name, tier: 'ElasticPremium', capacity: 1 },
        properties: { reserved: false, maximumElasticWorkerCount: 5 } },
      { type: 'Microsoft.Web/sites', apiVersion, name: 'orders', location, kind: 'functionapp', dependsOn: [serverFarmId],
        properties: { serverFarmId, siteConfig } },
    ] };
    const body = { properties: { mode: 'Incremental', template } };
    assert.equal((await send('POST', path + '/validate?api-version=2025-04-01', body)).status, 200);
    const deployed = await send('PUT', path + '?api-version=2025-04-01', body);
    assert.equal(deployed.body.properties.provisioningState, 'Succeeded');
    assert.deepEqual((await send('GET', base + '/sites/orders' + api)).body.properties.siteConfig, { ...siteConfig, ...hiddenSettings });
    const hosting = base + '/serverfarms/hosting' + api;
    assert.equal((await send('PUT', hosting, (await send('GET', hosting)).body)).status, 200);
  }
});

test('Windows Elastic Premium function app validates and deploys', async () => {
  const send = planReplay(), location = 'eastus', apiVersion = '2023-12-01';
  const path = `/subscriptions/${subscriptionId}/resourceGroups/${group}/providers/Microsoft.Resources/deployments/reconcile`;
  const plan = "[resourceId('Microsoft.Web/serverfarms', 'reconcile-plan-test')]";
  const insights = "resourceId('Microsoft.Insights/components', 'monitor')";
  const appSettings = Object.entries({ AzureWebJobsStorage: 'storage', WEBSITE_CONTENTAZUREFILECONNECTIONSTRING: 'storage',
    WEBSITE_CONTENTSHARE: 'reconcile', FUNCTIONS_EXTENSION_VERSION: '~4', FUNCTIONS_WORKER_RUNTIME: 'dotnet-isolated',
    APPLICATIONINSIGHTS_CONNECTION_STRING: `[reference(${insights}, '2020-02-02').ConnectionString]` }).map(([name, value]) => ({ name, value }));
  const template = { $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#', contentVersion: '1.0.0.0', resources: [
    { type: 'Microsoft.Insights/components', apiVersion: '2020-02-02', name: 'monitor', location, kind: 'web', properties: { Application_Type: 'web' } },
    { type: 'Microsoft.Storage/storageAccounts', apiVersion: '2023-05-01', name: 'reconcilehost', location, kind: 'StorageV2', sku: { name: 'Standard_LRS' } },
    { type: 'Microsoft.Web/serverfarms', apiVersion, name: 'reconcile-plan-test', location, kind: 'elastic',
      sku: { name: 'EP1', tier: 'ElasticPremium', capacity: 2 }, properties: { maximumElasticWorkerCount: 10 } },
    { type: 'Microsoft.Web/sites', apiVersion, name: 'reconcile', location, kind: 'functionapp', dependsOn: [plan, `[${insights}]`],
      properties: { serverFarmId: plan, httpsOnly: true, siteConfig: { netFrameworkVersion: 'v8.0', minimumElasticInstanceCount: 2, ftpsState: 'Disabled', appSettings } } },
  ], outputs: { functionName: { type: 'string', value: 'reconcile' }, hostStorage: { type: 'string', value: 'reconcilehost' },
    hostingTier: { type: 'string', value: "[reference(resourceId('Microsoft.Web/serverfarms', 'reconcile-plan-test'), '2023-12-01', 'Full').sku.tier]" } } };
  const body = { properties: { mode: 'Incremental', template } };
  assert.equal((await send('POST', path + '/validate?api-version=2025-04-01', body)).status, 200);
  const deployed = await send('PUT', path + '?api-version=2025-04-01', body);
  assert.equal(deployed.body.properties.outputs.hostingTier.value, 'ElasticPremium');
  assert.equal((await send('GET', `${base}/serverfarms/reconcile-plan-test${api}`)).body.properties.reserved, false);
  assert.equal((await send('GET', `${base}/sites/reconcile${api}`)).body.properties.siteConfig.minimumElasticInstanceCount, 2);
});

test('web app CRUD validates the plan, kind and site configuration', async t => {
  const { send, plan, calls } = await fixture(t);
  assert.ok([200, 201, 202].includes((await plan('plan', { name: 'B1', tier: 'Basic' })).status));
  await plan('windows', { name: 'S1', tier: 'Standard' }, { kind: 'app', properties: {} });
  await send('PUT', 'serverfarms/consumption', { location: 'swedencentral', sku: { name: 'Y1', tier: 'Dynamic' }, properties: { reserved: true } });

  const created = await send('PUT', 'sites/shop', linuxApp('NODE|22-lts', { appSettings: [{ name: 'A', value: '1' }] }));
  assert.ok([200, 201, 202].includes(created.status), JSON.stringify(created.body));
  const read = await send('GET', 'sites/shop');
  assert.equal(read.status, 200); assert.equal(read.body.kind, 'app,linux');
  assert.equal(read.body.properties.defaultHostName, 'shop.azurewebsites.net');
  assert.equal(read.body.properties.siteConfig.linuxFxVersion, 'NODE|22-lts');
  assert.deepEqual(calls.at(-1).slice(0, 2), ['put', 'sites/shop']);
  assert.ok((await send('GET', 'sites')).body.value.some(item => item.name === 'shop'));

  const invalid = await send('PUT', 'sites/bad', linuxApp('NODE 22'));
  assert.equal(invalid.status, 400); assert.equal(invalid.body.Message, 'The parameter LinuxFxVersion has an invalid value.');
  for (const healthCheckPath of ['health', '//example.invalid/probe', '/\\example.invalid/probe']) {
    const rejected = await send('PUT', 'sites/bad', linuxApp('NODE|22-lts', { healthCheckPath }));
    assert.equal(rejected.status, 400);
    assert.equal(rejected.body.Message, 'The parameter HealthCheckPath has an invalid value.');
  }
  assert.equal((await send('PUT', 'sites/bad', linuxApp('NODE|22-lts', { appSettings: [{ name: 'A', value: 1 }] }))).status, 400);
  assert.equal((await send('PUT', 'sites/bad', linuxApp('NODE|22-lts', { connectionStrings: [{ name: 'db', connectionString: 'x', type: 'Oracle' }] }))).status, 400);
  assert.equal((await send('PUT', 'sites/bad', { ...linuxApp('NODE|22-lts'), properties: { serverFarmId: `${base}/serverfarms/missing` } })).status, 404);
  assert.equal((await send('PUT', 'sites/bad', { ...linuxApp('NODE|22-lts'), properties: { serverFarmId: `${base}/serverfarms/windows` } })).status, 400);
  assert.equal((await send('PUT', 'sites/bad', { ...linuxApp('NODE|22-lts'), properties: { serverFarmId: `${base}/serverfarms/consumption` } })).status, 400);
  assert.equal((await send('GET', 'sites/bad')).status, 404);

  const windows = await send('PUT', 'sites/legacy', { location: 'swedencentral', kind: 'app', properties: { serverFarmId: `${base}/serverfarms/windows`, siteConfig: { netFrameworkVersion: 'v4.8' } } });
  assert.ok([200, 201, 202].includes(windows.status));
  const container = await send('PUT', 'sites/api', { ...linuxApp('DOCKER|registry.local/api:1'), kind: 'app,linux,container' });
  assert.ok([200, 201, 202].includes(container.status));

  assert.equal((await send('DELETE', 'sites/shop')).status, 200);
  assert.deepEqual(calls.at(-1), ['delete', 'sites/shop']);
  assert.equal((await send('GET', 'sites/shop')).status, 404);
});

test('application settings, connection strings and site configuration update the site and resync it', async t => {
  const { send, plan, calls, store } = await fixture(t);
  await plan('plan', { name: 'S1', tier: 'Standard' });
  await send('PUT', 'sites/shop', linuxApp('NODE|22-lts', { alwaysOn: true }));
  calls.length = 0;

  const settings = await send('PUT', 'sites/shop/config/appsettings', { properties: { GREETING: 'hej', MODE: 'prod' } });
  assert.equal(settings.status, 200); assert.equal(settings.body.name, 'appsettings'); assert.equal(settings.body.type, 'Microsoft.Web/sites/config');
  assert.deepEqual(settings.body.properties, { GREETING: 'hej', MODE: 'prod' });
  assert.deepEqual(calls.at(-1)[2].properties.siteConfig.appSettings, [{ name: 'GREETING', value: 'hej' }, { name: 'MODE', value: 'prod' }]);
  assert.deepEqual((await send('POST', 'sites/shop/config/appsettings/list')).body.properties, { GREETING: 'hej', MODE: 'prod' });
  assert.equal((await send('PUT', 'sites/shop/config/appsettings', { properties: { N: 1 } })).status, 400);

  const connections = await send('PUT', 'sites/shop/config/connectionstrings', { properties: { db: { value: 'Server=x', type: 'SQLAzure' } } });
  assert.equal(connections.status, 200);
  assert.deepEqual((await send('POST', 'sites/shop/config/connectionstrings/list')).body.properties, { db: { value: 'Server=x', type: 'SQLAzure' } });

  const patched = await send('PATCH', 'sites/shop/config/web', { properties: { appCommandLine: 'node main.js', healthCheckPath: '/healthz' } });
  assert.equal(patched.status, 200);
  assert.equal(patched.body.properties.appCommandLine, 'node main.js'); assert.equal(patched.body.properties.alwaysOn, true);
  assert.equal(patched.body.properties.appSettings, null);
  assert.equal((await send('PATCH', 'sites/shop/config/web', { properties: { linuxFxVersion: 'bad' } })).status, 400);
  const merged = await send('PUT', 'sites/shop/config/web', { properties: { linuxFxVersion: 'PYTHON|3.12', healthCheckPath: null } });
  const { healthCheckPath, ...others } = patched.body.properties;
  assert.deepEqual(merged.body.properties, { ...others, linuxFxVersion: 'PYTHON|3.12' });
  assert.equal((await send('GET', 'sites/shop/config/web')).body.properties.linuxFxVersion, 'PYTHON|3.12');
  assert.equal(store.resources.get(`${base}/sites/shop`.toLowerCase()).properties.siteConfig.connectionStrings[0].connectionString, 'Server=x');

  const credentials = await send('POST', 'sites/shop/config/publishingcredentials/list');
  assert.equal(credentials.body.properties.publishingUserName, '$shop');
  assert.match(credentials.body.properties.scmUri, /^https:\/\/%24shop:[^@]+@shop\.scm\.azurewebsites\.net$/);
});

test('deployment slots inherit the plan, get their own hostnames and follow plan slot limits', async t => {
  const { send, plan, calls } = await fixture(t);
  await plan('plan', { name: 'S1', tier: 'Standard' });
  await plan('basic', { name: 'B1', tier: 'Basic' });
  await send('PUT', 'sites/shop', linuxApp('NODE|22-lts'));
  await send('PUT', 'sites/small', { ...linuxApp('NODE|22-lts'), properties: { serverFarmId: `${base}/serverfarms/basic` } });

  const slot = await send('PUT', 'sites/shop/slots/staging', { location: 'swedencentral', properties: { siteConfig: { linuxFxVersion: 'NODE|22-lts' } } });
  assert.equal(slot.status, 200, JSON.stringify(slot.body));
  assert.equal(slot.body.name, 'shop/staging'); assert.equal(slot.body.type, 'Microsoft.Web/sites/slots'); assert.equal(slot.body.kind, 'app,linux');
  assert.equal(slot.body.properties.defaultHostName, 'shop-staging.azurewebsites.net');
  assert.equal(slot.body.properties.serverFarmId, `${base}/serverfarms/plan`);
  assert.deepEqual(calls.at(-1).slice(0, 2), ['put', 'sites/shop/slots/staging']);
  assert.equal((await send('GET', 'sites/shop/slots')).body.value.length, 1);

  assert.equal((await send('PUT', 'sites/shop/slots/other', { properties: { serverFarmId: `${base}/serverfarms/basic` } })).status, 400);
  assert.equal((await send('PUT', 'sites/missing/slots/staging', { properties: {} })).status, 404);
  const limited = await send('PUT', 'sites/small/slots/staging', { properties: {} });
  assert.equal(limited.status, 409); assert.match(limited.body.Message, /number of slots allowed for the 'Basic' SKU/);
  for (const name of ['s2', 's3', 's4', 's5']) assert.equal((await send('PUT', `sites/shop/slots/${name}`, { properties: {} })).status, 200);
  assert.equal((await send('PUT', 'sites/shop/slots/s6', { properties: {} })).status, 409);

  calls.length = 0;
  for (const action of ['stop', 'start', 'restart']) assert.equal((await send('POST', `sites/shop/slots/staging/${action}`)).status, 200);
  assert.deepEqual(calls.map(call => call.slice(0, 2)), [['delete', 'sites/shop/slots/staging'], ['put', 'sites/shop/slots/staging'],
    ['delete', 'sites/shop/slots/staging'], ['put', 'sites/shop/slots/staging']]);
  assert.equal((await send('POST', 'sites/shop/slots/nope/restart')).status, 404);

  const slotSettings = await send('PUT', 'sites/shop/slots/staging/config/appsettings', { properties: { SLOT: 'yes' } });
  assert.equal(slotSettings.body.type, 'Microsoft.Web/sites/slots/config');
  assert.deepEqual((await send('POST', 'sites/shop/slots/staging/config/appsettings/list')).body.properties, { SLOT: 'yes' });
  assert.equal((await send('GET', 'sites/shop/slots/staging/config/web')).body.properties.linuxFxVersion, 'NODE|22-lts');
  assert.equal((await send('POST', 'sites/shop/slots/staging/config/publishingcredentials/list')).body.properties.publishingUserName, '$shop__staging');

  assert.equal((await send('DELETE', 'sites/shop/slots/staging')).status, 200);
  assert.equal((await send('GET', 'sites/shop/slots/staging')).status, 404);
});

test('slot swap exchanges content and non-sticky settings and keeps slotConfigNames settings in place', async t => {
  const swaps = [];
  const { send, plan, calls, store } = await fixture(t, { appServiceRouter: { deploying: () => false, swapContent: (source, target) => swaps.push([source, target]) } });
  await plan('plan', { name: 'P1v3', tier: 'PremiumV3' });
  await send('PUT', 'sites/shop', linuxApp('NODE|20-lts', { alwaysOn: true, appSettings: [{ name: 'ENV', value: 'production' }, { name: 'COLOR', value: 'blue' }],
    connectionStrings: [{ name: 'db', connectionString: 'prod-db', type: 'Custom' }] }));
  await send('PUT', 'sites/shop/slots/staging', { properties: { siteConfig: { linuxFxVersion: 'NODE|22-lts', alwaysOn: false,
    appSettings: [{ name: 'ENV', value: 'staging' }, { name: 'COLOR', value: 'green' }], connectionStrings: [{ name: 'db', connectionString: 'staging-db', type: 'Custom' }] } } });
  const names = await send('PUT', 'sites/shop/config/slotConfigNames', { properties: { appSettingNames: ['ENV'], connectionStringNames: ['db'] } });
  assert.equal(names.status, 200);
  assert.deepEqual((await send('GET', 'sites/shop/config/slotConfigNames')).body.properties.appSettingNames, ['ENV']);
  assert.equal((await send('PUT', 'sites/shop/config/slotConfigNames', { properties: { appSettingNames: 'ENV' } })).status, 400);

  calls.length = 0;
  assert.equal((await send('POST', 'sites/shop/slots/staging/slotsswap', { targetSlot: 'production', preserveVnet: true })).status, 200);
  const production = store.resources.get(`${base}/sites/shop`.toLowerCase()).properties.siteConfig;
  const staging = store.resources.get(`${base}/sites/shop/slots/staging`.toLowerCase()).properties.siteConfig;
  const settings = config => Object.fromEntries(config.appSettings.map(item => [item.name, item.value]));
  assert.equal(production.linuxFxVersion, 'NODE|22-lts'); assert.equal(staging.linuxFxVersion, 'NODE|20-lts');
  assert.deepEqual(settings(production), { ENV: 'production', COLOR: 'green' });
  assert.deepEqual(settings(staging), { ENV: 'staging', COLOR: 'blue' });
  assert.equal(production.connectionStrings[0].connectionString, 'prod-db');
  assert.equal(production.alwaysOn, true); assert.equal(staging.alwaysOn, false);
  assert.deepEqual(swaps, [[`${base}/sites/shop/slots/staging`, `${base}/sites/shop`]]);
  assert.deepEqual(calls.map(call => call.slice(0, 2)), [['put', 'sites/shop/slots/staging'], ['put', 'sites/shop']]);
  assert.equal((await send('GET', 'sites/shop')).body.properties.defaultHostName, 'shop.azurewebsites.net');

  assert.equal((await send('POST', 'sites/shop/slotsswap', { targetSlot: 'staging', preserveVnet: true })).status, 200);
  assert.equal(settings(store.resources.get(`${base}/sites/shop`.toLowerCase()).properties.siteConfig).COLOR, 'blue');
  assert.equal((await send('POST', 'sites/shop/slotsswap', { targetSlot: 'missing' })).status, 404);
  assert.equal((await send('POST', 'sites/shop/slotsswap', { targetSlot: 'production' })).status, 400);
  assert.equal((await send('POST', 'sites/shop/slotsswap', {})).status, 400);
});

test('a slot of a function app keeps stored setting names that differ only in case', async t => {
  const { send, plan, store } = await fixture(t);
  await plan('plan', { name: 'P1v3', tier: 'PremiumV3' });
  const app = linuxApp('NODE|20-lts'), kind = 'functionapp,linux';
  assert.ok((await send('PUT', 'sites/jobs', { ...app, kind })).status < 300);
  const appSettings = ['MODE', 'mode'].map(name => ({ name, value: name }));
  const slot = await send('PUT', 'sites/jobs/slots/staging', { ...app, kind, properties: { ...app.properties, siteConfig: { appSettings } } });
  assert.ok(slot.status < 300, JSON.stringify(slot.body));
  const web = await send('PUT', 'sites/jobs/slots/staging/config/web', { properties: { appSettings: null, connectionStrings: null } });
  assert.equal(web.status, 200, JSON.stringify(web.body));
  assert.deepEqual(store.resources.get(`${base}/sites/jobs/slots/staging`.toLowerCase()).properties.siteConfig.appSettings, appSettings);
});

test('apps without settings can be written back from a read and swapped', async t => {
  const { send, plan } = await fixture(t);
  await plan('plan', { name: 'P1v3', tier: 'PremiumV3' });
  await send('PUT', 'sites/shop', linuxApp('NODE|20-lts'));
  await send('PUT', 'sites/shop/slots/staging', { properties: { siteConfig: { linuxFxVersion: 'NODE|22-lts' } } });
  for (const path of ['sites/shop', 'sites/shop/slots/staging']) {
    const { body } = await send('GET', path);
    assert.equal(body.properties.siteConfig.appSettings, null);
    assert.equal((await send('PUT', path, body)).status, 200);
  }
  assert.equal((await send('POST', 'sites/shop/slots/staging/slotsswap', { targetSlot: 'production', preserveVnet: true })).status, 200);
});

test('config/appsettings and config/web change the settings of a Function App, its slot and its worker', async t => {
  const store = new ResourceStore(), started = [];
  store.putResourceGroup(subscriptionId, group, { location: 'swedencentral' });
  const runtime = createEmulatorRuntime({ store, nativeFunctionsProvisioner: async ({ resource }) => {
    started.push(resource.properties.siteConfig.appSettings); return { origin: 'http://127.0.0.1:1234', dispose: async () => {} };
  } });
  t.after(() => runtime.dispose());
  const replay = createReplayTransport({ store, onResourcePut: runtime.syncResource, onResourceDelete: runtime.unsyncResource });
  const call = (method, path, body) => replay(method, base + '/' + path + api, body);
  const list = async path => (await call('POST', path + '/config/appsettings/list')).body.properties;
  await call('PUT', 'serverfarms/plan', { location: 'swedencentral', kind: 'linux', sku: { name: 'S1' }, properties: { reserved: true } });
  const app = value => ({ ...linuxApp('DOCKER|worker:local', { appSettings: [{ name: 'MODE', value }] }), kind: 'functionapp,linux,container' });
  const template = (name, properties, operation = '') => replay(operation ? 'POST' : 'PUT', base.replace('Microsoft.Web', 'Microsoft.Resources') + `/deployments/settings${operation}?api-version=2022-09-01`, { properties: { mode: 'Incremental', template: {
    $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#', contentVersion: '1.0.0.0', resources: [
      { type: 'Microsoft.Web/sites/config', apiVersion: '2024-11-01', name: 'jobs/' + name, properties }] } } });
  for (const path of ['sites/jobs', 'sites/jobs/slots/staging']) {
    assert.ok((await call('PUT', path, app('one'))).status < 300);
    const written = await call('PUT', path + '/config/appsettings', { properties: { MODE: 'two', mode: 'other' } });
    assert.equal(written.status, 200, JSON.stringify(written.body));
    assert.deepEqual(written.body.properties, { MODE: 'two', mode: 'other' });
    assert.deepEqual(await list(path), { MODE: 'two', mode: 'other' });
    assert.equal((await call('GET', path)).body.properties.siteConfig.linuxFxVersion, 'DOCKER|worker:local');
    assert.equal((await call('PUT', path + '/config/appsettings', { properties: { MODE: 1 } })).status, 400);
    assert.equal((await call('PUT', path + '/config/connectionstrings', { properties: { db: { value: 'x', type: 'Custom' } } })).status, 200);
    assert.deepEqual(await list(path), { MODE: 'two', mode: 'other' });
  }
  await runtime.nativeFunctionsLifecycle.settle();
  assert.deepEqual(started.at(-1), [{ name: 'MODE', value: 'two' }, { name: 'mode', value: 'other' }]);
  assert.ok((await call('PUT', 'sites/jobs', app('three'))).status < 300);
  assert.deepEqual(await list('sites/jobs'), { MODE: 'three' });
  assert.ok((await template('appsettings', { MODE: 'four' })).status < 300);
  assert.deepEqual(await list('sites/jobs'), { MODE: 'four' });
  await runtime.nativeFunctionsLifecycle.settle();
  assert.deepEqual(started.at(-1), [{ name: 'MODE', value: 'four' }]);
  const count = started.length;
  assert.ok((await template('web', { minTlsVersion: '1.2' })).status < 300);
  await runtime.nativeFunctionsLifecycle.settle();
  assert.equal(started.length, count + 1);
  const { linuxFxVersion, minTlsVersion } = (await call('GET', 'sites/jobs/config/web')).body.properties;
  assert.deepEqual({ linuxFxVersion, minTlsVersion }, { linuxFxVersion: 'DOCKER|worker:local', minTlsVersion: '1.2' });
  for (const [value, status] of [['five', 200], ["[reference(resourceId('Microsoft.Web/sites', 'jobs')).state]", 200], [1, 400], [null, 400]]) {
    const checked = await template('appsettings', { MODE: value }, '/validate');
    assert.equal(checked.status, status, JSON.stringify(checked.body));
    if (status === 400) assert.equal(checked.body.error.details[0].message, 'Application settings must be a dictionary of string values.');
  }

  assert.equal((await call('PATCH', 'sites/jobs/config/web', { properties: { appSettings: [{ name: 'MODE', value: 'four' }, { name: 'mode', value: 'web' }] } })).status, 200);
  assert.deepEqual(await list('sites/jobs'), { MODE: 'four', mode: 'web' });
  await runtime.nativeFunctionsLifecycle.settle();
  assert.deepEqual(started.at(-1), [{ name: 'MODE', value: 'four' }, { name: 'mode', value: 'web' }]);

  // An earlier version kept what was written to config/appsettings or config/web beside the site.
  const state = (await replay('GET', '/_globalstack/state')).body, id = `${base}/sites/jobs/config/appsettings`;
  assert.deepEqual(state.resources.filter(({ key }) => key.endsWith('/config/appsettings')), []);
  const web = id.replace('appsettings', 'web');
  state.resources.push({ key: id.toLowerCase(), value: { id, name: 'appsettings', type: 'Microsoft.Web/sites/config', properties: { MODE: 'stale' } } },
    { key: web.toLowerCase(), value: { id: web, name: 'web', type: 'Microsoft.Web/sites/config', properties: { linuxFxVersion: 'DOCKER|stale:local', appSettings: [{ name: 'MODE', value: 'stale' }] } } });
  assert.equal((await replay('PUT', '/_globalstack/state', state)).status, 200);
  assert.deepEqual(await list('sites/jobs'), { MODE: 'four', mode: 'web' });
  assert.deepEqual((await call('GET', 'sites/jobs/config')).body.value, []);
  assert.ok([id, web].every(item => !store.resources.has(item.toLowerCase())));
  assert.equal((await call('GET', 'sites/jobs/config/web')).body.properties.linuxFxVersion, 'DOCKER|worker:local');
  assert.equal((await call('PUT', 'sites/none/config/appsettings', { properties: { MODE: 'one' } })).status, 404);
});

test('policy decides on a write of config/appsettings', async () => {
  const { call, paths, value, assign, modify, deploy } = await keptSettings();
  const types = ['Microsoft.Web/sites/config', 'Microsoft.Web/sites/slots/config'], list = async path => (await call('POST', path + '/config/appsettings/list')).body.properties;
  const deny = await assign('settings', { allOf: [{ field: 'type', in: types }, { field: 'name', like: '*appsettings' }] });
  for (const path of paths) {
    assert.equal((await call('PUT', path + '/config/appsettings', { properties: { MODE: 'new' } })).status, 403, path);
    assert.equal((await deploy(path + '/config/appsettings', { properties: { MODE: 'new' } })).body.error?.code, 'InvalidTemplateDeployment');
    assert.deepEqual(await list(path), { MODE: value });
  }
  await deny();
  for (const [set, status] of [['forced', 200], [1, 400]]) {
    for (const path of paths) {
      const type = types[Number(path.includes('/slots/'))], before = await list(path);
      const undo = await assign('settings', { field: 'type', equals: type }, modify({ operation: 'addOrReplace', field: type + '/MODE', value: set }));
      assert.equal((await call('PUT', path + '/config/appsettings', { properties: { MODE: 'new' } })).status, status, path);
      assert.deepEqual(await list(path), status === 200 ? { MODE: set } : before);
      await undo();
    }
  }
});

test('a policy decides once on a write of site configuration, directly and through a template', async () => {
  const { call, paths, value, assign, modify, deploy, stored } = await keptSettings();
  const list = async path => (await call('POST', path + '/config/appsettings/list')).body.properties;
  const web = 'Microsoft.Web/sites/config', added = { name: 'ADDED', value: 'x' };
  for (const path of paths) {
    const type = path.includes('/slots/') ? 'Microsoft.Web/sites/slots/config' : web;
    for (const write of [(name, properties) => call('PUT', `${path}/config/${name}`, { properties }), (name, properties) => deploy(`${path}/config/${name}`, { properties })]) {
      assert.equal((await call('PUT', path + '/config/appsettings', { properties: { MODE: value } })).status, 200);
      const undo = [await assign('append', { allOf: [{ field: 'type', equals: web }, { field: 'name', like: '*web' }] }, { effect: 'append', details: [{ field: web + '/appSettings[*]', value: added }] }),
        await assign('mark', { allOf: [{ field: 'type', equals: type }, { field: 'name', like: '*appsettings' }] }, modify({ operation: 'addOrReplace', field: type + '/MODE', value: `[concat(field('${type}/MODE'), '+')]` }))];
      const written = await write('web', { minTlsVersion: '1.2' });
      assert.ok(written.status < 300, JSON.stringify(written.body));
      const config = stored(path).properties.siteConfig;
      assert.deepEqual(config.appSettings, [{ name: 'MODE', value }, added], path);
      assert.equal(config.minTlsVersion, '1.2');
      assert.ok((await write('appsettings', { MODE: 'new' })).status < 300);
      assert.deepEqual(await list(path), { MODE: 'new+' }, path);
      for (const remove of undo) await remove();
      for (const [name, properties, field, changed, read] of [
        ['connectionstrings', { db: { value: 'new', type: 'Custom' } }, 'db.value', { db: { value: 'new+', type: 'Custom' } },
          async () => (await call('POST', path + '/config/connectionstrings/list')).body.properties],
        ['slotConfigNames', { appSettingNames: ['MODE'] }, 'appSettingNames[0]', ['MODE+'],
          async () => (await call('GET', path + '/config/slotConfigNames')).body.properties.appSettingNames]]) {
        if (name === 'slotConfigNames' && type !== web) continue;
        const condition = { allOf: [{ field: 'type', equals: type }, { field: 'name', like: '*' + name }] }, before = await read();
        const allow = await assign('mark', condition), denied = await write(name, properties);
        assert.ok(denied.status === 403 || denied.body.error?.code === 'InvalidTemplateDeployment', `${path} ${name} ${JSON.stringify(denied.body)}`);
        assert.deepEqual(await read(), before);
        await allow();
        for (const [value, expected] of [[1, before], [`[concat(field('${type}/${field}'), '+')]`, changed]]) {
          const reset = await assign('mark', condition, modify({ operation: 'addOrReplace', field: `${type}/${field}`, value }));
          const result = await write(name, properties);
          if (value !== 1) assert.ok(result.status < 300, JSON.stringify(result.body));
          assert.deepEqual(await read(), expected, `${path} ${name}`);
          await reset();
        }
      }
    }
  }
});

test('template deployments of sites/config children update the web app and slot settings', async t => {
  const { send, plan, store } = await fixture(t);
  await plan('plan', { name: 'S1', tier: 'Standard' });
  const template = { $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#', contentVersion: '1.0.0.0', resources: [
    { type: 'Microsoft.Web/sites', apiVersion: '2024-11-01', name: 'shop', location: 'swedencentral', kind: 'app,linux',
      properties: { serverFarmId: `${base}/serverfarms/plan`, siteConfig: { linuxFxVersion: 'NODE|22-lts' } } },
    { type: 'Microsoft.Web/sites/config', apiVersion: '2024-11-01', name: 'shop/appsettings', dependsOn: ["[resourceId('Microsoft.Web/sites', 'shop')]"],
      properties: { GREETING: 'from-template' } },
    { type: 'Microsoft.Web/sites/slots', apiVersion: '2024-11-01', name: 'shop/staging', location: 'swedencentral', dependsOn: ["[resourceId('Microsoft.Web/sites', 'shop')]"],
      properties: { siteConfig: { linuxFxVersion: 'NODE|22-lts' } } },
    { type: 'Microsoft.Web/sites/slots/config', apiVersion: '2024-11-01', name: 'shop/staging/appsettings',
      dependsOn: ["[resourceId('Microsoft.Web/sites/slots', 'shop', 'staging')]"], properties: { GREETING: 'slot' } },
  ] };
  const deployed = await send('PUT', `../Microsoft.Resources/deployments/web?api-version=2021-04-01`, { properties: { mode: 'Incremental', template } });
  assert.ok([200, 201].includes(deployed.status), JSON.stringify(deployed.body));
  const site = store.resources.get(`${base}/sites/shop`.toLowerCase());
  assert.deepEqual(site.properties.siteConfig.appSettings, [{ name: 'GREETING', value: 'from-template' }]);
  assert.equal(site.properties.siteConfig.linuxFxVersion, 'NODE|22-lts');
  assert.deepEqual(store.resources.get(`${base}/sites/shop/slots/staging`.toLowerCase()).properties.siteConfig.appSettings, [{ name: 'GREETING', value: 'slot' }]);
});

test('the capability registry lists App Service web apps with honest gaps', () => {
  const capability = capabilityById('app-service-web-apps');
  assert.ok(capability.resourceTypes.includes('Microsoft.Web/sites/slots'));
  assert.ok(capability.knownGaps.some(gap => /Windows web apps/.test(gap)));
  assert.equal(capabilityForResourceType('Microsoft.Web/sites/slots').id, 'app-service-web-apps');
  assert.equal(capabilityForResourceType('Microsoft.Web/sites').id, 'azure-functions');
});

test('site child reads distinguish a missing site from a missing slot', async t => {
  const { send, plan, calls } = await fixture(t);
  for (const version of ['2023-12-01', '2024-04-01', '2024-11-01']) {
    const read = path => send('GET', `sites/shop/${path}?api-version=${version}`);
    for (const path of ['slots', 'hostNameBindings', 'hostNameBindings/orders.example.com']) {
      const result = await read(path);
      assert.deepEqual([result.status, result.body.error.code], [404, 'ParentResourceNotFound'], path);
    }
    for (const path of ['slots/staging', 'functions', 'functions/process', 'functions/process/status',
      'slots/staging/functions', 'slots/staging/functions/process', 'config/web', 'deployments', 'backups/daily']) {
      const result = await read(path);
      assert.deepEqual([result.status, result.body.error.code], [404, 'ResourceNotFound'], path);
      assert.match(result.body.error.message, /sites\/shop'/i);
    }
  }
  assert.deepEqual(calls, []);
  await plan('plan', { name: 'S1', tier: 'Standard' });
  const created = await send('PUT', 'sites/shop', linuxApp('NODE|22-lts'));
  assert.ok([200, 201, 202].includes(created.status));
  const slots = await send('GET', 'sites/shop/slots');
  assert.deepEqual([slots.status, slots.body.value], [200, []]);
  const nested = await send('GET', 'sites/shop/slots/staging/functions');
  assert.deepEqual([nested.status, nested.body.error.code], [404, 'ParentResourceNotFound']);
});

test('a Function App without a plan refuses a malformed identity and another plan with the regional name', async () => {
  const send = planReplay();
  const worker = base + '/sites/worker' + api;
  const site = { location: 'eastus', kind: 'functionapp,linux', properties: {} };
  const named = base + '/serverfarms/EastUSLinuxDynamicPlan' + api;
  await send('PUT', named, { location: 'eastus', sku: { name: 'B1' } });
  assert.ok((await send('PUT', worker, site)).status >= 400);
  assert.equal((await send('GET', worker)).status, 404);
  await send('DELETE', named);
  assert.equal((await send('PUT', worker, site)).status, 200);
  const deployment = `/subscriptions/${subscriptionId}/resourceGroups/${group}/providers/Microsoft.Resources/deployments/odd?api-version=2025-04-01`;
  for (const odd of [{ identity: { type: 1 } }, { identity: { type: { toString: 1 } } }, { identity: 'bad' }, { properties: { siteConfig: 42 } },
    { identity: { type: 'UserAssigned', userAssignedIdentities: 42 } }, { properties: { siteConfig: { appSettings: 123 } } }, { properties: { siteConfig: { connectionStrings: [1] } } }]) {
    const template = { $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#', contentVersion: '1.0.0.0',
      resources: [{ ...site, ...odd, type: 'Microsoft.Web/sites', apiVersion: '2024-11-01', name: 'odd' }] };
    assert.notEqual((await send('PUT', deployment, { properties: { mode: 'Incremental', template } })).body.properties?.provisioningState, 'Succeeded');
    assert.equal((await send('GET', base + '/sites/odd' + api)).status, 404);
    const result = await send('PUT', worker, { ...site, ...odd, properties: { ...odd.properties, httpsOnly: true } });
    assert.ok(result.status >= 400 && result.status < 500 || result.status === 501, String(result.status));
    assert.notEqual((await send('GET', worker)).body.properties.httpsOnly, true);
  }
  for (const odd of [{ kind: { toString: 1 } }, { kind: ['functionapp'] }, { identity: 'x' }, { identity: { type: { toString: 1 } } }, { identity: { type: ['SystemAssigned'] } }, { identity: { type: 'UserAssigned', userAssignedIdentities: 42 } }, { reserved: 'bad', properties: { reserved: false } }]) {
    const path = base + '/serverfarms/odd' + api;
    assert.equal((await send('PUT', path, { location: 'eastus', ...odd, sku: { name: 'Y1', capacity: 0 } })).status, 400);
    assert.equal((await send('GET', path)).status, 404);
  }
});

async function keptSettings() {
  const store = new ResourceStore(), replay = createReplayTransport({ store });
  store.putResourceGroup(subscriptionId, group, { location: 'swedencentral' });
  const call = (method, path, body) => replay(method, base + '/' + path + api, body);
  await call('PUT', 'serverfarms/plan', { location: 'swedencentral', sku: { name: 'S1' }, properties: { reserved: true } });
  const value = crypto.randomUUID(), connectionString = crypto.randomUUID();
  const app = linuxApp('NODE|22-lts', { alwaysOn: true, cors: { supportCredentials: true }, appSettings: [{ name: 'MODE', value }], connectionStrings: [{ name: 'db', connectionString }] });
  const worker = { ...app, kind: 'functionapp,linux' }, paths = ['sites/shop', 'sites/shop/slots/blue', 'sites/jobs'];
  for (const path of paths) assert.ok((await call('PUT', path, path === 'sites/jobs' ? worker : app)).status < 300);
  const scope = base.split('/resourceGroups/')[0] + '/providers/Microsoft.Authorization/', version = '?api-version=2023-04-01';
  const assign = async (name, condition, then = { effect: 'deny' }) => {
    const policyDefinitionId = scope + 'policyDefinitions/' + name;
    for (const [id, body] of [[policyDefinitionId, { properties: { mode: 'All', policyRule: { if: condition, then } } }],
      [scope + 'policyAssignments/' + name, { location: 'eastus', identity: { type: 'SystemAssigned' }, properties: { policyDefinitionId } }]]) {
      const result = await replay('PUT', id + version, body);
      assert.ok(result.status < 300, JSON.stringify(result.body));
    }
    return () => replay('DELETE', scope + 'policyAssignments/' + name + version);
  };
  const modify = (...operations) => ({ effect: 'modify', details: { operations,
    roleDefinitionIds: ['/providers/Microsoft.Authorization/roleDefinitions/' + crypto.randomUUID()] } });
  // An earlier resource shows whether the deployment was refused before its first write.
  const deploy = (path, body) => replay('PUT', base.replace('Microsoft.Web', 'Microsoft.Resources') + '/deployments/kept?api-version=2022-09-01', { properties: { mode: 'Incremental', template: {
    $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#', contentVersion: '1.0.0.0', resources: [
      { type: 'Microsoft.Web/serverfarms', apiVersion: '2024-11-01', name: 'extra', location: 'swedencentral', sku: { name: 'S1' } },
      { type: 'Microsoft.Web/' + path.split('/').filter((_, i) => i % 2 === 0).join('/'), apiVersion: '2024-11-01', name: path.split('/').filter((_, i) => i % 2).join('/'), ...body }] } } });
  const events = async () => (await replay('GET', '/_globalstack/policy/events')).body.value;
  const stored = path => store.resources.get((base + '/' + path).toLowerCase());
  const without = path => ({ ...(path === 'sites/jobs' ? worker : app), properties: { serverFarmId: app.properties.serverFarmId, httpsOnly: true } });
  return { store, call, app, paths, value, connectionString, assign, modify, deploy, events, stored, without };
}

test('policy sees the site and slot settings that a write keeps', async () => {
  const { store, call, paths, value, assign, modify, deploy, stored, without } = await keptSettings();
  const typed = make => ({ anyOf: ['Microsoft.Web/sites', 'Microsoft.Web/sites/slots'].map(type => ({ allOf: [{ field: 'type', equals: type }, make(type)] })) });
  const remove = await assign('on', typed(type => ({ field: type + '/siteConfig.alwaysOn', equals: true })));
  for (const path of paths) {
    const before = structuredClone(stored(path)), body = without(path);
    for (const properties of [body.properties, { ...body.properties, siteConfig: null }]) {
      const denied = await call('PUT', path, { ...body, properties });
      assert.equal(denied.status, 403, path);
      assert.equal(denied.body.error.additionalInfo[0].info.evaluationDetails.evaluatedExpressions.at(-1).expressionValue, true);
      assert.equal((await deploy(path, { ...body, properties })).body.error?.code, 'InvalidTemplateDeployment');
    }
    assert.deepEqual(stored(path), before);
    // What a request sends is what counts.
    assert.ok((await call('PUT', path, { ...body, properties: { ...body.properties, siteConfig: { alwaysOn: false } } })).status < 300);
    store.change(stored(path), { properties: before.properties });
  }
  assert.equal(stored('serverfarms/extra'), undefined);
  await remove();
  for (const path of paths) {
    const type = 'Microsoft.Web/' + (path.includes('/slots/') ? 'sites/slots' : 'sites'), before = structuredClone(stored(path).properties.siteConfig);
    const done = await assign('set', { field: type + '/siteConfig.alwaysOn', equals: true }, modify({ operation: 'addOrReplace', field: type + '/siteConfig.healthCheckPath', value: '/ready' },
      { operation: 'remove', field: type + '/siteConfig.cors.supportCredentials' }));
    assert.ok((await call('PUT', path, without(path))).status < 300);
    assert.deepEqual(stored(path).properties.siteConfig, { ...before, cors: {}, healthCheckPath: '/ready' });
    await done();
    // A list that an earlier version stored malformed blocks no write, whether a policy changes something else or not.
    for (const field of ['tags.team', type + '/siteConfig.http20Enabled']) {
      store.change(stored(path), { properties: { ...stored(path).properties, siteConfig: { ...before, appSettings: [null] } } });
      const undo = await assign('other', { field: 'type', equals: type }, modify({ operation: 'addOrReplace', field, value: true }));
      const written = await call('PUT', path, without(path));
      assert.ok(written.status < 300, JSON.stringify(written.body));
      assert.deepEqual(stored(path).properties.siteConfig.connectionStrings, before.connectionStrings);
      assert.equal(stored(path).properties.siteConfig.http20Enabled, field.startsWith('tags') ? undefined : true);
      await undo();
    }
    const refused = structuredClone(stored(path));
    const malformed = await assign('malformed', { field: 'type', equals: type }, modify({ operation: 'addOrReplace', field: type + '/siteConfig.appSettings', value: { bad: true } }));
    assert.equal((await call('PUT', path, without(path))).status, 400);
    await malformed();
    const scalar = await assign('malformed', { field: 'type', equals: type }, modify({ operation: 'addOrReplace', field: type + '/siteConfig', value: 42 }));
    assert.equal((await call('PUT', path, without(path))).status, 400);
    await scalar();
    const holed = await assign('malformed', { field: 'type', equals: type }, modify({ operation: 'remove', field: type + '/siteConfig.connectionStrings[0]' }));
    assert.equal((await call('PUT', path, without(path))).status, 400);
    await holed();
    const undo = await assign('gone', { field: 'type', equals: type }, modify({ operation: 'remove', field: type + '/siteConfig' }));
    assert.equal((await call('PUT', path, without(path))).body.error?.code, 'GlobalStackPolicyEffectNotSupported');
    assert.deepEqual(stored(path), refused);
    await undo();
    store.change(stored(path), { properties: { ...stored(path).properties, siteConfig: before } });
    // Without a policy that concerns it, null keeps the settings too.
    assert.ok((await call('PUT', path, { ...without(path), properties: { ...without(path).properties, siteConfig: null } })).status < 300);
    assert.deepEqual(stored(path).properties.siteConfig, before);
    assert.equal(stored(path).properties.siteConfig.appSettings[0].value, value);
  }
});

test('config/web is evaluated once as the properties that it stores', async () => {
  const { store, call, app, paths, value, assign, modify, deploy, events, stored } = await keptSettings();
  const type = 'Microsoft.Web/sites/config', config = path => stored(path).properties, settings = path => config(path).siteConfig;
  await assign('parents', { field: 'type', in: ['Microsoft.Web/sites', 'Microsoft.Web/sites/slots', type.replace('sites', 'sites/slots')] });
  const allow = await assign('child', { allOf: [{ field: 'type', equals: type }, { field: type + '/http20Enabled', equals: true }, { field: type + '/appSettings[0].value', equals: value },
    { field: type + '/cors', exists: true }, ...['tags', 'location', 'identity.type'].map(field => ({ field, exists: false }))] });
  const body = { location: app.location, tags: { team: 'ops' }, identity: { type: 'SystemAssigned' }, properties: { http20Enabled: true, appSettings: null } };
  for (const path of paths) {
    const before = structuredClone(config(path)), kept = structuredClone(settings(path)), count = (await events()).length;
    const denied = await call('PATCH', path + '/config/web', body);
    assert.equal(denied.status, 403, path + JSON.stringify(denied.body));
    assert.equal(denied.body.error.additionalInfo.length, 1);
    assert.ok(!JSON.stringify(denied.body).includes(value));
    const put = { ...body, properties: { ...body.properties, cors: {} } };
    assert.equal((await call('PUT', path + '/config/web', put)).status, 403);
    assert.equal((await events()).length, count + 2);
    assert.equal((await deploy(path + '/config/web', { properties: put.properties })).body.error?.code, 'InvalidTemplateDeployment');
    assert.deepEqual(settings(path), kept);
    // A PUT keeps what it leaves out, and null clears a field.
    assert.equal((await call('PUT', path + '/config/web', body)).status, 403);
    for (const method of ['PUT', 'PATCH']) {
      assert.equal((await call(method, path + '/config/web', { properties: { ...body.properties, cors: null } })).status, 200);
      const { cors, ...rest } = kept;
      assert.deepEqual(settings(path), { ...rest, http20Enabled: true });
      store.change(stored(path), { properties: before });
    }
  }
  assert.equal(stored('serverfarms/extra'), undefined);
  await allow();
  // The check before the first write and the write see the same name, as it was sent.
  const named = await assign('named', { allOf: [{ field: 'type', equals: type }, { field: 'name', match: 'WEB' }] });
  for (const path of paths) {
    assert.equal((await call('PUT', path + '/config/WEB', { properties: {} })).status, 403);
    assert.equal((await deploy(path + '/config/WEB', { properties: {} })).body.error?.code, 'InvalidTemplateDeployment');
  }
  assert.equal(stored('serverfarms/extra'), undefined);
  await named();
  const undo = await assign('set', { field: 'type', equals: type }, modify({ operation: 'addOrReplace', field: type + '/http20Enabled', value: false },
    { operation: 'addOrReplace', field: type + '/alwaysOn', value: false }));
  for (const path of paths) {
    const before = structuredClone(settings(path));
    assert.equal((await call('PATCH', path + '/config/web', { properties: { http20Enabled: true } })).status, 200);
    assert.deepEqual(settings(path), { ...before, http20Enabled: false, alwaysOn: false });
    if (path === 'sites/jobs') continue;
    const invalid = await call('PATCH', path + '/config/web', { properties: { alwaysOn: 'yes' } });
    assert.equal(invalid.status, 400);
    assert.deepEqual(settings(path), { ...before, http20Enabled: false, alwaysOn: false });
  }
  await undo();
  // Policy sees a provisioning state only when it was sent.
  const state = await assign('sent', { allOf: [{ field: 'type', equals: type }, { anyOf: [
    { field: type + '/provisioningState', exists: true }, { field: type + '/.', containsKey: 'provisioningState' }] }] });
  assert.equal((await call('PUT', 'sites/jobs/config/web', { properties: {} })).status, 200);
  assert.equal((await call('PUT', 'sites/jobs/config/web', { properties: { provisioningState: 'Failed' } })).status, 403);
  await state();
  for (const [change, status] of [[{ operation: 'addOrReplace', value: 42 }, 400], [{ operation: 'addOrReplace', value: [] }, 400], [{ operation: 'remove' }, 501]]) {
    const whole = await assign('whole', { field: 'type', equals: type }, modify({ ...change, field: type + '/.' }));
    for (const path of paths) for (const method of ['PUT', 'PATCH']) {
      const before = structuredClone(config(path));
      const answer = await call(method, path + '/config/web', { properties: { http20Enabled: true } });
      assert.equal(answer.status, status, `${method} ${path} ${change.operation} ${JSON.stringify(answer.body)}`);
      assert.deepEqual(config(path), before);
    }
    await whole();
  }
  const sentOnly = await assign('sent', { field: 'type', equals: type }, modify({ operation: 'remove', field: type + '/webSocketsEnabled' }));
  for (const path of paths) {
    const before = structuredClone(settings(path));
    assert.equal((await call('PATCH', path + '/config/web', { properties: { webSocketsEnabled: true } })).status, 200);
    assert.deepEqual(settings(path), before);
  }
  await sentOnly();
  const holed = await assign('sent', { field: 'type', equals: type }, modify({ operation: 'remove', field: type + '/connectionStrings[0]' }));
  for (const path of paths) {
    const before = structuredClone(settings(path));
    assert.equal((await call('PATCH', path + '/config/web', { properties: {} })).status, 400);
    assert.deepEqual(settings(path), before);
  }
  await holed();
  await assign('cors', { field: 'type', equals: type }, modify({ operation: 'remove', field: type + '/cors' }));
  for (const path of paths) {
    const before = structuredClone(settings(path)), removed = await call('PATCH', path + '/config/web', { properties: { ftpsState: 'Disabled' } });
    assert.equal(removed.status, 200);
    const { cors, ...rest } = before;
    assert.deepEqual(settings(path), { ...rest, ftpsState: 'Disabled' });
  }
});

test('a policy denial shows everything but the secrets that a write keeps', async () => {
  const { call, app, value, connectionString, assign, modify, deploy, events, without } = await keptSettings();
  const type = 'Microsoft.Web/sites', first = type + '/siteConfig.appSettings[0].value';
  await assign('copy', { field: 'type', equals: type }, modify({ operation: 'addOrReplace', field: 'tags.copy', value: `[concat('v-', field('${first}'))]` },
    { operation: 'addOrReplace', field: `[concat('tags.', substring(field('${first}'), 24, 12))]`, value: 'named' },
    { operation: 'addOrReplace', field: 'tags.part', value: `[substring(field('${first}'), 0, 4)]` },
    { operation: 'addOrReplace', field: 'tags.late', value: `[substring(field('${first}'), 24, 12)]` },
    { operation: 'addOrReplace', field: type + '/clientAffinityEnabled', value: true, condition: `[equals(field('${first}'), '${value}')]` },
    { operation: 'addOrReplace', field: type + '/clientAffinityEnabled', value: false, condition: `[not(equals(field('${first}'), '${value}'))]` },
    { operation: 'addOrReplace', field: 'tags.db', value: `[field('${type}/siteConfig.connectionStrings[0].connectionString')]` }));
  const fields = ['tags.copy', 'tags.part', 'tags.late', 'tags.db', first, type + '/clientAffinityEnabled', type + '/siteConfig.linuxFxVersion', type + '/siteConfig.cors'];
  await assign('stop', { allOf: [{ field: `[if(equals(field('tags.copy'), 'v-${value}'), 'tags.copy', 'tags.none')]`, exists: true }, ...fields.map(field => ({ field, exists: true }))] });
  const shown = (error, from = 1) => {
    const { evaluatedExpressions } = error.additionalInfo[0].info.evaluationDetails;
    assert.ok(evaluatedExpressions.every(item => item.result === 'True'));
    return evaluatedExpressions.slice(from).map(item => item.expressionValue);
  };
  const denied = await call('PUT', 'sites/shop', without('sites/shop')), refused = await deploy('sites/shop', without('sites/shop'));
  const visible = [true, 'NODE|22-lts', { supportCredentials: true }];
  for (const error of [denied.body.error, refused.body.error.details[0]]) {
    // The late part cannot be taken from a hidden value.
    assert.deepEqual(shown(error), ['v-********', '****', '********', '********', '********', ...visible]);
  }
  const output = JSON.stringify([denied.body, refused.body, await events()]);
  for (const secret of [value, connectionString, value.slice(24)]) assert.ok(!output.includes(secret));
  // The name of a Redis secret says nothing in the settings of an app.
  const label = 'storage-connection-string-label';
  assert.equal((await call('PATCH', 'sites/shop/config/web', { properties: { [label]: 'public' } })).status, 200);
  await assign('label', { field: 'type', equals: type }, modify({ operation: 'addOrReplace', field: 'tags.label', value: `[field('${type}/siteConfig.${label}')]` }));
  await assign('stop', { field: 'tags.label', exists: true });
  assert.deepEqual(shown((await call('PUT', 'sites/shop', without('sites/shop'))).body.error, 0), ['public']);
  // A function that fails on a hidden value takes no other detail with it.
  const late = `[substring(field('${first}'), 24, 12)]`;
  const split = `[split(substring(field('${first}'), 24, 12), 'x')]`;
  await assign('stop', { allOf: [{ value: late, notEquals: 'none' }, { field: 'tags.team', notEquals: late }, { count: { value: split, name: 'part' }, greater: 0 }] });
  const failing = (await call('PUT', 'sites/shop', without('sites/shop'))).body.error.additionalInfo[0].info.evaluationDetails.evaluatedExpressions;
  assert.deepEqual(failing.map(({ expressionKind, expression, operator, targetValue }) => [expressionKind, expression, operator, targetValue]),
    [['Value', late, 'NotEquals', '********'], ['Field', 'tags.team', 'NotEquals', '********'], ['Count', null, 'Greater', 0]]);
  assert.ok(!JSON.stringify(failing).includes(value.slice(24)));
  // More work on the hidden view than on the real one does not lose the denial.
  const pattern = '*' + 'x*'.repeat(300);
  await assign('stop', { allOf: [{ count: { value: `[if(equals(field('${first}'), '${value}'), createArray('x'), split(padLeft('', 3000, 'x'), 'x'))]`, name: 'part',
    where: { value: 'x'.repeat(4000), like: pattern } }, greaterOrEquals: 0 }, { field: 'tags.team', exists: false }] });
  assert.equal((await call('PUT', 'sites/shop', without('sites/shop'))).status, 403);
  // Settings that the request sends are its own.
  const own = crypto.randomUUID(), siteConfig = { ...app.properties.siteConfig, appSettings: [{ name: 'MODE', value: own }], connectionStrings: null };
  await assign('stop', { allOf: ['tags.copy', 'tags.db'].map(field => ({ field, exists: true })) });
  const sent = await call('PUT', 'sites/shop', { ...app, properties: { ...app.properties, siteConfig } });
  assert.deepEqual(sent.body.error.additionalInfo[0].info.evaluationDetails.evaluatedExpressions.map(item => item.expressionValue), ['v-' + own, '********']);
  // One that it sends again among others is still a kept one.
  await assign('copyConfig', { field: 'type', equals: type + '/config' }, modify({ operation: 'addOrReplace', field: type + '/config/copied', value: `[field('${type}/config/appSettings[1].value')]` }));
  await assign('stopConfig', { field: type + '/config/copied', exists: true });
  const again = await call('PATCH', 'sites/shop/config/web', { properties: { appSettings: [{ name: 'NEW', value: own }, { name: 'MODE', value }] } });
  assert.equal(again.status, 403);
  assert.ok(!JSON.stringify(again.body).includes(value));
});
