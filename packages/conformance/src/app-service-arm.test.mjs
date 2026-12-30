import assert from 'node:assert/strict';
import test from 'node:test';
import { restoreState, serializeState } from '../../core/src/state-format.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { capabilityById, capabilityForResourceType } from '../../core/src/azure-tier1-capabilities.mjs';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { validateWebPlan } from '../../azure-control-plane/src/web-plan-validation.mjs';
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

test('config/web merges settings and updates the worker only on success', async () => {
  for (const sku of ['Y1', 'FC1', 'B1']) {
    const calls = [], store = new ResourceStore();
    store.putResourceGroup(subscriptionId, group, { location: 'eastus' });
    const replay = createReplayTransport({ store, onResourcePut: e => calls.push(e.resource) });
    const call = (method, path, body) => replay(method, base + '/' + path + api, body);
    await call('PUT', 'serverfarms/plan', { location: 'eastus', sku: { name: sku }, properties: { reserved: true } });
    await call('PUT', 'sites/shop', { location: 'eastus', kind: sku === 'B1' ? 'app,linux' : 'functionapp,linux',
      properties: { serverFarmId: base + '/serverfarms/plan', siteConfig: { http20Enabled: true } } });
    const path = 'sites/shop/config/web';
    const properties = { alwaysOn: false, appSettings: [{ name: 'MODE', value: 'local' }], ftpsState: 'Disabled' };
    if (sku !== 'B1') {
      const config = (await call('GET', path)).body;
      const linuxFxVersion = 'DOTNET-ISOLATED|8.0';
      const put = await call('PUT', path, { properties: { linuxFxVersion } });
      assert.deepEqual(put.body.properties, { linuxFxVersion, provisioningState: 'Succeeded' });
      const patch = await call('PATCH', path, { properties });
      assert.equal(patch.status, 200);
      assert.deepEqual(patch.body.properties, { ...put.body.properties, ...properties });
      assert.deepEqual((await call('GET', path)).body, config);
      assert.deepEqual((await call('GET', 'sites/shop')).body.properties.siteConfig, { http20Enabled: true });
      continue;
    }
    assert.equal((await call('PATCH', path, { properties })).status, 200, sku);
    assert.deepEqual(calls.at(-1).properties.siteConfig.appSettings, properties.appSettings);
    const count = calls.length;
    assert.equal((await call('PATCH', path, { properties: { appSettings: [{ name: 'MODE', value: 1 }] } })).status, 400);
    assert.equal(calls.length, count);
    assert.deepEqual((await call('GET', path)).body.properties, { http20Enabled: true, ...properties });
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
    assert.deepEqual([read.sku.capacity, read.properties.reserved, read.properties.maximumElasticWorkerCount], [20, reserved, 100]);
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
    assert.deepEqual((await send('GET', base + '/sites/orders' + api)).body.properties.siteConfig, siteConfig);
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
  assert.equal(patched.body.properties.appSettings.length, 2);
  assert.equal((await send('PATCH', 'sites/shop/config/web', { properties: { linuxFxVersion: 'bad' } })).status, 400);
  const replaced = await send('PUT', 'sites/shop/config/web', { properties: { linuxFxVersion: 'PYTHON|3.12' } });
  assert.equal(replaced.body.properties.alwaysOn, undefined); assert.equal(replaced.body.properties.appSettings.length, 2);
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
  assert.ok([200, 201].includes(slot.status), JSON.stringify(slot.body));
  assert.equal(slot.body.name, 'shop/staging'); assert.equal(slot.body.type, 'Microsoft.Web/sites/slots'); assert.equal(slot.body.kind, 'app,linux');
  assert.equal(slot.body.properties.defaultHostName, 'shop-staging.azurewebsites.net');
  assert.equal(slot.body.properties.serverFarmId, `${base}/serverfarms/plan`);
  assert.deepEqual(calls.at(-1).slice(0, 2), ['put', 'sites/shop/slots/staging']);
  assert.equal((await send('GET', 'sites/shop/slots')).body.value.length, 1);

  assert.equal((await send('PUT', 'sites/shop/slots/other', { properties: { serverFarmId: `${base}/serverfarms/basic` } })).status, 400);
  assert.equal((await send('PUT', 'sites/missing/slots/staging', { properties: {} })).status, 404);
  const limited = await send('PUT', 'sites/small/slots/staging', { properties: {} });
  assert.equal(limited.status, 409); assert.match(limited.body.Message, /number of slots allowed for the 'Basic' SKU/);
  for (const name of ['s2', 's3', 's4', 's5']) assert.ok([200, 201].includes((await send('PUT', `sites/shop/slots/${name}`, { properties: {} })).status));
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
  const { send, plan, calls, store } = await fixture(t, { appServiceRouter: { swapContent: (source, target) => swaps.push([source, target]) } });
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
