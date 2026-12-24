import assert from 'node:assert/strict';
import test from 'node:test';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { capabilityById, capabilityForResourceType } from '../../core/src/azure-tier1-capabilities.mjs';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { validateWebPlan } from '../../azure-control-plane/src/web-plan-validation.mjs';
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

const linuxApp = (fx, extra = {}) => ({ location: 'swedencentral', kind: 'app,linux',
  properties: { serverFarmId: `${base}/serverfarms/plan`, httpsOnly: true, siteConfig: { linuxFxVersion: fx, ...extra } } });

test('Linux and Windows web plans are accepted as single-instance metadata, other shapes stay explicit gaps', () => {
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
  assert.equal(validateWebPlan({ kind: 'linux', sku: { name: 'S1', capacity: 3 }, properties: { reserved: true } }).status, 501);
  assert.equal(validateWebPlan({ sku: { name: 'P0v3', tier: 'PremiumV3' }, properties: {} }).status, 501);
  assert.equal(validateWebPlan({ kind: 'linux', sku: { name: 'Z9' }, properties: { reserved: true } }).status, 400);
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
