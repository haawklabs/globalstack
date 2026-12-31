import assert from 'node:assert/strict';
import { randomInt, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { buildAzureLiveApiCatalog } from '../../core/src/azure-live-api-catalog.mjs';
import { documentedValues } from '../../azure-control-plane/src/documented-values.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { createReplayTransport } from './arm-replay-transport.mjs';
import { validateNamespaceSku } from '../../azure-control-plane/src/sku-validation.mjs';

// The catalog and the recordings send fixed invalid values. A check that knows only those values passes them and accepts
// every other one, so these tests send values made at run time.
const subscriptionId = '00000000-0000-0000-0000-000000000000';
const group = `/subscriptions/${subscriptionId}/resourceGroups/fresh`;
const calls = new Map();
for (const call of buildAzureLiveApiCatalog().calls) {
  if (call.operation === 'CreateOrUpdate' && !calls.has(call.resourceType.toLowerCase())) calls.set(call.resourceType.toLowerCase(), call);
}

const letters = (length, first = 97) => String.fromCharCode(...Array.from({ length }, () => first + randomInt(26)));
const code = ({ body }) => body?.error?.code ?? body?.code ?? body?.Code ?? (body?.errors && 'errors');
const errorOf = response => `${response.status} ${code(response)}`;
const accepted = response => response.status < 300;

async function groupTransport(options) {
  const send = createReplayTransport(options);
  await send('PUT', `${group}?api-version=2021-04-01`, { location: 'eastus' });
  return send;
}

function fill(value) {
  if (typeof value === 'string') {
    return value.replaceAll('{location}', 'eastus').replaceAll('{tenantId}', subscriptionId).replaceAll('{subscriptionId}', subscriptionId)
      .replaceAll('{resourceGroupName}', 'fresh').replaceAll('{serverFarmId}', `${group}/providers/Microsoft.Web/serverfarms/plan01`)
      .replace(/\{(\w+)\}/g, (_, name) => /zonesname$/i.test(name) ? 'fresh.example.com' : `${name.slice(0, 3).toLowerCase()}fresh01`);
  }
  if (Array.isArray(value)) return value.map(fill);
  return value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, fill(item)])) : value;
}

function bodyOf(call) {
  const body = fill(call.requestBodyTemplate);
  if (call.resourceType === 'Microsoft.Storage/storageAccounts') return { ...body, properties: { ...body.properties, allowBlobPublicAccess: true } };
  return call.resourceType === 'Microsoft.ContainerRegistry/registries' ? { ...body, sku: { name: 'Premium' } } : body;
}

async function put(call, body, { path = fill(call.pathTemplate), apiVersion = call.apiVersion } = {}) {
  const send = await groupTransport();
  if (call.resourceType.startsWith('Microsoft.Web/sites')) {
    await send('PUT', `${group}/providers/Microsoft.Web/serverfarms/plan01?api-version=2023-12-01`, { location: 'eastus', sku: { name: 'Y1', tier: 'Dynamic' }, properties: {} });
  }
  const types = call.resourceType.split('/');
  const [scope, resource] = fill(call.pathTemplate).split(`/${types[0]}/`);
  for (let depth = 1; depth < types.length - 1; depth += 1) {
    const parent = calls.get(types.slice(0, depth + 1).join('/').toLowerCase()) ?? (call.parents && call);
    if (!parent) continue;
    const url = `${scope}/${types[0]}/${resource.split('/').slice(0, depth * 2).join('/')}?api-version=${parent.apiVersion}`;
    await send('PUT', url, call.parents?.[depth - 1] ?? bodyOf(parent));
    for (let reads = 0; reads < 5 && (await send('GET', url)).body?.properties?.provisioningState !== 'Succeeded'; reads += 1);
  }
  return send('PUT', `${path}?api-version=${apiVersion}`, body);
}

const set = (target, [key, ...rest], value) => Object.assign(Array.isArray(target) ? [...target] : { ...target },
  { [key]: rest.length ? set(target[key], rest, value) : value });

function differences(valid, invalid, path = []) {
  if (isDeepStrictEqual(valid, invalid)) return [];
  if (!invalid || typeof invalid !== 'object') return [{ path, valid, invalid }];
  return Object.keys(invalid).flatMap(key => differences(valid?.[key], invalid[key], [...path, key]));
}

// Another value that is invalid in the same way: a number further out, other letters, or another prefix length or address part.
function fresh(invalid, valid) {
  if (typeof invalid === 'number') {
    if (invalid <= 0) return invalid - randomInt(1, 900);
    return invalid < valid ? randomInt(1, invalid + 1) : invalid + randomInt(1, 900);
  }
  if (typeof invalid !== 'string' || !invalid) return undefined;
  return /[a-z]/i.test(invalid) ? invalid.replace(/%[0-9a-f]{2}|[a-z]/gi, part => part[0] === '%' ? part : letters(1, part < 'a' ? 65 : 97))
    : invalid.replace(/\d+$/, digits => String(Number(digits) + randomInt(1, 100)));
}

test('every invalid value of the catalog gets the same error as a fresh value of its class', async () => {
  let compared = 0;
  const changed = [];
  for (const call of calls.values()) {
    for (const variance of call.varianceCases) {
      const body = fill(variance.body), path = fill(variance.pathTemplateOverride ?? call.pathTemplate);
      const requests = differences(fill(call.requestBodyTemplate), body)
        .map(({ path: field, valid, invalid }) => ({ was: invalid, now: fresh(invalid, valid), field }))
        .filter(({ now }) => now !== undefined).map(({ was, now, field }) => ({ was, now, body: set(body, field, now) }));
      if (variance.pathTemplateOverride) {
        const was = path.split('/').at(-1), now = fresh(was);
        requests.push({ was, now, body, path: path.slice(0, -was.length) + now });
      }
      if (variance.apiVersionOverride) requests.push({ was: variance.apiVersionOverride, now: `19${randomInt(10, 99)}-02-03`, body, version: true });
      if (!requests.length) continue;
      const recorded = await put(call, body, { path, apiVersion: variance.apiVersionOverride });
      if (accepted(recorded)) continue;
      for (const request of requests) {
        const response = await put(call, request.body, { path: request.path ?? path, apiVersion: request.version ? request.now : variance.apiVersionOverride });
        compared += 1;
        const echoes = typeof request.was === 'string' && request.was.length > 8 && request.now !== request.was && JSON.stringify(response.body).includes(request.was);
        if (errorOf(response) !== errorOf(recorded) || echoes) {
          changed.push(`${call.resourceType} ${variance.id}: ${errorOf(recorded)} for ${request.was}, ${errorOf(response)} for ${request.now}`);
        }
      }
    }
  }
  assert.deepEqual(changed, []);
  assert.ok(compared > 350, `only ${compared} values compared`);
});

// An invalid request of the catalog can be wrong in two fields at once, which hides a field that nothing checks.
test('a fresh SKU, tier, kind or location is refused when the rest of the request is valid', async () => {
  // Azure ignores the first (captured); the second type has no location.
  const ignored = new Set(['Microsoft.OperationalInsights/workspaces sku.name', 'Microsoft.App/containerApps/authConfigs location']);
  const wrong = [];
  const checked = new Set();
  for (const call of calls.values()) {
    const body = bodyOf(call);
    if (!accepted(await put(call, body))) continue;
    const sku = body.sku ? ['sku'] : ['properties', 'sku'];
    for (const field of [[...sku, 'name'], [...sku, 'tier'], [...sku, 'family'], ['kind'], ['location']]) {
      const label = `${call.resourceType} ${field.join('.')}`;
      if (field.reduce((value, key) => value?.[key], body) === undefined || ignored.has(label)) continue;
      const response = await put(call, set(body, field, `${letters(6, 65)}_${letters(8)}`));
      checked.add(label);
      if (accepted(response)) wrong.push(`${label}: ${errorOf(response)}`);
    }
  }
  assert.deepEqual(wrong, []);
  for (const type of ['DBforPostgreSQL/flexibleServers', 'DBforMySQL/flexibleServers', 'ServiceBus/namespaces', 'EventHub/namespaces', 'Storage/storageAccounts',
    'Cache/redis', 'KeyVault/vaults', 'Web/serverfarms', 'AppConfiguration/configurationStores', 'ApiManagement/service', 'ContainerRegistry/registries', 'Network/applicationGateways']) {
    assert.ok([`Microsoft.${type} sku.name`, `Microsoft.${type} properties.sku.name`].some(label => checked.has(label)), `${type} was not checked`);
  }
});

test('a missing role definition is named in its error', async () => {
  const send = await groupTransport();
  const id = randomUUID();
  const response = await send('GET', `${group}/providers/Microsoft.Authorization/roleDefinitions/${id}?api-version=2022-04-01`);
  assert.equal(response.status, 404);
  assert.equal(response.body.error.message, `The specified role definition with ID '${id}' does not exist.`);
});

const login = { administratorLogin: 'fresh', administratorLoginPassword: `Aa1!${letters(12)}` };
const validSku = { name: 'Standard_B1ms', tier: 'Burstable' };
const skuTypes = [
  // Azure preflight leaves the SKU to the write for the versions marked false (captured, see postgres-preflight and messaging-preflight).
  ['Microsoft.DBforPostgreSQL/flexibleServers', '2023-06-01-preview', { ...login, version: '16' }, validSku, true],
  ['Microsoft.DBforPostgreSQL/flexibleServers', '2024-08-01', { ...login, version: '16' }, validSku, false],
  ['Microsoft.DBforMySQL/flexibleServers', '2023-12-30', { ...login, version: '8.0.21' }, validSku, true],
  ['Microsoft.ServiceBus/namespaces', '2021-11-01', {}, { name: 'Standard', tier: 'Standard' }, true],
  ['Microsoft.ServiceBus/namespaces', '2024-01-01', {}, { name: 'Standard', tier: 'Standard' }, false],
  ['Microsoft.EventHub/namespaces', '2024-01-01', {}, { name: 'Standard', tier: 'Standard' }, false],
];

for (const [type, version, properties, sku, preflight] of skuTypes) {
  test(`${type} ${version} refuses an unknown SKU in a PUT, a PATCH, a deployment and its validation`, async () => {
    const send = await groupTransport();
    const url = name => `${group}/providers/${type}/${name}?api-version=${version}`;
    const deployment = `${group}/providers/Microsoft.Resources/deployments/fresh`;
    const template = value => ({ properties: { mode: 'Incremental', template: { $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#',
      contentVersion: '1.0.0.0', resources: [{ type, apiVersion: version, name: 'freshtemplate', location: 'eastus', sku: value, properties }] } } });
    const name = `Standard_${letters(5, 65)}_${letters(4)}`;
    const expected = type.startsWith('Microsoft.DBfor')
      ? { code: 'InvalidParameterValue', message: 'Invalid value given for parameter Sku.Name. Specify a valid parameter value.' }
      : { code: 'ValidateResourceInfoFailedWithInvalidSkuName', message: `Sku name '${name}' is invalid` };
    const refused = (response, error = response.body.error) => {
      assert.deepEqual({ code: error?.code, message: error?.message }, expected);
    };

    const direct = await send('PUT', url('freshdirect'), { location: 'eastus', sku: { ...sku, name }, properties });
    assert.equal(direct.status, 400);
    refused(direct);

    assert.ok(accepted(await send('PUT', url('freshpatched'), { location: 'eastus', sku, properties })));
    for (let reads = 0; reads < 5; reads += 1) await send('GET', url('freshpatched'));
    const patched = await send('PATCH', url('freshpatched'), { sku: { name } });
    if (type === 'Microsoft.ServiceBus/namespaces') assert.equal(patched.status, 501); // This type has no PATCH yet.
    else {
      assert.equal(patched.status, 400);
      refused(patched);
      assert.equal((await send('PATCH', url('freshpatched'), { tags: { fresh: 'yes' } })).body.sku.name, sku.name);
    }

    const validation = await send('POST', `${deployment}/validate?api-version=2025-04-01`, template({ ...sku, name }));
    assert.equal(validation.status, preflight ? 400 : 200);
    if (preflight) refused(validation, validation.body.error.details[0]);
    assert.equal((await send('POST', `${deployment}/validate?api-version=2025-04-01`, template(sku))).status, 200);
    assert.ok(!accepted(await send('POST', `${deployment}/whatIf?api-version=2025-04-01`, template({ ...sku, name }))));

    await send('PUT', `${deployment}?api-version=2025-04-01`, template({ ...sku, name }));
    const deployed = await send('GET', `${deployment}?api-version=2025-04-01`);
    assert.equal(deployed.body.properties.provisioningState, 'Failed');
    assert.ok(JSON.stringify(deployed.body.properties.error).includes(expected.code));
    assert.equal((await send('GET', url('freshtemplate'))).status, 404);
  });
}

test('server and namespace SKUs follow the documented families, tiers and capacities', async () => {
  const send = await groupTransport();
  const status = async ([type, version, properties], sku, extra) => {
    const response = await send('PUT', `${group}/providers/${type}/fresh${letters(8)}?api-version=${version}`, { location: 'eastus', sku, properties: { ...properties, ...extra } });
    return accepted(response) ? 'accepted' : code(response);
  };
  const vCores = randomInt(1, 100) * 2, version = randomInt(7, 20);
  for (const server of [skuTypes[1], skuTypes[2]]) {
    for (const [name, tier] of [['Standard_B1ms', 'Burstable'], ['Standard_B2ats_v2', 'Burstable'], ['Standard_D4ds_v5', 'GeneralPurpose'], ['Standard_DC4ads_v5', 'GeneralPurpose'], ['Standard_D2ads_v5', 'GeneralPurpose'],
      ['Standard_E4ds_v5', 'MemoryOptimized'], ['Standard_EC4ads_v5', 'MemoryOptimized'], ['Standard_E80ids_v4', 'MemoryOptimized'], [`Standard_D${vCores}ds_v${version}`, 'GeneralPurpose'], [`Standard_E${vCores}ads_v${version}`, 'MemoryOptimized']]) {
      assert.equal(await status(server, { name, tier }), 'accepted', `${server[0]} ${name}`);
    }
    for (const [name, tier] of [['Standard_B1ms', 'GeneralPurpose'], ['Standard_D4ds_v5', 'Burstable'], ['Standard_E4ds_v5', 'GeneralPurpose'],
      ['Standard_D0ds_v5', 'GeneralPurpose'], ['Standard_Dds_v5', 'GeneralPurpose'], ['D4ds_v5', 'GeneralPurpose'], ['Standard_D4cs_v5', 'GeneralPurpose'], ['Standard_B2s_v', 'Burstable'], ['Standard_B1ms', letters(9)]]) {
      assert.equal(await status(server, { name, tier }), 'InvalidParameterValue', `${server[0]} ${name} ${tier}`);
    }
  }
  const bus = skuTypes[4], capacityError = 'ValidateResourceInfoFailedWithSkuCapacityOutOfRange';
  assert.equal(await status(bus, { name: 'Basic', tier: 'Basic' }), 'accepted');
  for (const server of [skuTypes[4], skuTypes[5]]) {
    assert.equal(await status(server, { name: 'Standard', tier: 'Basic' }), 'accepted'); // No source says that they must match.
    assert.equal(await status(server, { name: 'Standard', tier: letters(9) }), 'BadRequest');
  }
  for (const capacity of [1, 2, 4, 8, 16]) assert.equal(await status(bus, { name: 'Premium', tier: 'Premium', capacity }), 'accepted');
  for (const capacity of [0, 3, 5, 6, 7, 9, randomInt(17, 999)]) assert.equal(await status(bus, { name: 'Premium', tier: 'Premium', capacity }), capacityError);
  assert.equal(await status(bus, { name: 'Premium', tier: 'Premium', capacity: 16 }, { premiumMessagingPartitions: 0 }), 'accepted');
  assert.equal(await status(bus, { name: 'Premium', tier: 'Premium', capacity: 32 }, { premiumMessagingPartitions: 2 }), 'accepted');
  assert.equal(await status(bus, { name: 'Premium', tier: 'Premium', capacity: 1 }, { premiumMessagingPartitions: 2 }), capacityError);
});

const placed = (target, [key, ...rest], value) => {
  if (key === '*') return [placed(target?.[0], rest, value), ...(target ?? []).slice(1)];
  return { ...target, [key]: rest.length ? placed(target?.[key], rest, value) : value };
};
// Requests for types of the table that have no accepted request in the catalog.
const requests = new Map(calls);
const request = (resourceType, apiVersion, properties, rest, more) => requests.set(resourceType.toLowerCase(), { resourceType, apiVersion,
  requestBodyTemplate: { location: 'eastus', ...rest, properties }, pathTemplate: `${group}/providers/${resourceType}/{freshName}`, ...more });
request('Microsoft.Sql/servers', '2021-11-01', login);
request('Microsoft.Search/searchServices', '2023-11-01', {}, { sku: { name: 'basic' } });
request('Microsoft.CognitiveServices/accounts', '2024-10-01', {}, { kind: 'OpenAI', sku: { name: 'S0' } });
request('Microsoft.DataFactory/factories', '2018-06-01', {});
request('Microsoft.Devices/IotHubs', '2023-06-30', {}, { sku: { name: 'S1', capacity: 1 } });
request('Microsoft.DigitalTwins/digitalTwinsInstances', '2023-01-31', {});
request('Microsoft.Insights/components', '2020-02-02', { Application_Type: 'web' }, { kind: 'web' });
request('Microsoft.Synapse/workspaces', '2021-06-01', { defaultDataLakeStorage: { accountUrl: 'https://fresh.dfs.core.windows.net', filesystem: 'fresh' },
  sqlAdministratorLogin: 'fresh', sqlAdministratorLoginPassword: login.administratorLoginPassword }, { identity: { type: 'SystemAssigned' } });
request('Microsoft.Network/FrontDoorWebApplicationFirewallPolicies', '2022-05-01', { policySettings: { enabledState: 'Enabled', mode: 'Prevention' },
  managedRules: { managedRuleSets: [{ ruleSetType: 'Microsoft_DefaultRuleSet', ruleSetVersion: '2.1' }] } }, { location: 'Global', sku: { name: 'Premium_AzureFrontDoor' } });
request('Microsoft.Web/sites/slots', '2023-12-01', {}, {}, { pathTemplate: `${group}/providers/Microsoft.Web/sites/{siteName}/slots/{slotName}` });

const cosmos = `${group}/providers/Microsoft.DocumentDB/databaseAccounts/{accountName}`;
const cosmosChild = (typePath, properties, parents) => {
  const type = `Microsoft.DocumentDB/databaseAccounts/${typePath.replaceAll(/\/(?:\{\w+\}|default)/g, '')}`;
  request(type, '2024-05-15', properties, {}, { pathTemplate: `${cosmos}/${typePath}`, parents });
};
const account = bodyOf(calls.get('microsoft.documentdb/databaseaccounts'));
const tableAccount = { ...account, properties: { ...account.properties, capabilities: [{ name: 'EnableTable' }] } };
const throughputOwner = (name, more) => ({ properties: { resource: { id: fill(name), ...more }, options: { throughput: 400 } } });
const database = throughputOwner('{databaseName}'), container = throughputOwner('{containerName}', { partitionKey: { paths: ['/id'], kind: 'Hash' } });
cosmosChild('tables/{tableName}', { resource: { id: '{tableName}' } }, [tableAccount]);
cosmosChild('tables/{tableName}/throughputSettings/default', { resource: {} }, [tableAccount, throughputOwner('{tableName}')]);
cosmosChild('sqlDatabases/{databaseName}/throughputSettings/default', { resource: {} }, [account, database]);
cosmosChild('sqlDatabases/{databaseName}/containers/{containerName}/throughputSettings/default', { resource: {} }, [account, database, container]);

// Each case is a path, values that pass, values just outside, and other settings that the case needs. The list is written by hand
// and not derived from the table, so that a changed or deleted row fails.
const access = [['Enabled', 'disabled', ''], 'SecuredByPerimeter'], perimeter = [['Enabled', 'Disabled', 'SecuredByPerimeter', ''], 'Perimeter'];
const tls12 = [['1.0', '1.1', '1.2', ''], '1.3'], tls13 = [['1.0', '1.1', '1.2', '1.3', ''], '1.4'];
const publicAccess = 'properties.publicNetworkAccess', sets = 'properties.managedRules.managedRuleSets.*.';
const units = (name, valid, invalid) => ['sku.capacity', valid, invalid, { 'sku.name': name }];
const ruleSet = (type, valid, invalid) => [`${sets}ruleSetVersion`, valid, invalid, { [`${sets}ruleSetType`]: type }];
const documented = [
  ['Microsoft.Storage/storageAccounts', 'InvalidValuesForRequestParameters', [publicAccess, ...perimeter], ['properties.minimumTlsVersion', ['TLS1_0', 'TLS1_1', 'TLS1_2', 'TLS1_3', ''], 'TLS1_4']],
  ['Microsoft.Storage/storageAccounts/blobServices/containers', 'InvalidValuesForRequestParameters', ['properties.publicAccess', ['None', 'blob', 'Container', ''], 'Blobs']],
  ['Microsoft.Cache/redis', 'InvalidRequestBody', [publicAccess, ...access], ['properties.minimumTlsVersion', ...tls12]],
  ['Microsoft.EventGrid/topics', 'InvalidRequest', [publicAccess, ...perimeter], ['properties.minimumTlsVersionAllowed', ...tls12]],
  ...['EventHub', 'ServiceBus'].map(name => [`Microsoft.${name}/namespaces`, 'BadRequest', [publicAccess, ...perimeter], ['properties.minimumTlsVersion', ...tls13]]),
  ['Microsoft.DocumentDB/databaseAccounts', 'BadRequest', [publicAccess, ...perimeter], ['properties.minimalTlsVersion', ['Tls', 'Tls11', 'Tls12', ''], 'Tls13']],
  ...['sqlDatabases', 'sqlDatabases/containers', 'tables'].flatMap(child => [['', 'options'], ['/throughputSettings', 'resource']].map(([setting, holder]) => [
    `Microsoft.DocumentDB/databaseAccounts/${child}${setting}`, 'BadRequest', [`properties.${holder}.throughput`, [400, 500], [300, 450]],
    [`properties.${holder}.autoscaleSettings.maxThroughput`, [1000, 2000], [900, 1500]]])),
  ['Microsoft.Sql/servers', 'InvalidRequestContent', [publicAccess, ...perimeter], ['properties.minimalTlsVersion', ['None', ...tls13[0]], '1.4']],
  ['Microsoft.OperationalInsights/workspaces', 'InvalidRequestContent', ['properties.retentionInDays', [30, 730], [7, 29, 731]],
    ['properties.retentionInDays', [7, 30], [6, 8], { 'properties.sku.name': 'Free' }],
    ['properties.publicNetworkAccessForIngestion', ...perimeter], ['properties.publicNetworkAccessForQuery', ...perimeter]],
  ['Microsoft.Insights/components', 'InvalidRequestContent', ['properties.publicNetworkAccessForIngestion', ...access], ['properties.publicNetworkAccessForQuery', ...access]],
  ['Microsoft.DBforPostgreSQL/flexibleServers', 'InvalidParameterValue', ['properties.version', ['11', '12', '13', '14', '15', '16', '17', '18', '19'], ['10', '20']],
    ['properties.administratorLogin', ['admin', letters(63)], ['pg_admin', letters(64)]], ['properties.network.publicNetworkAccess', ...access]],
  ['Microsoft.DBforMySQL/flexibleServers', 'InvalidParameterValue', ['properties.version', ['5.7', '5.7.44', '8.0.21', '8.4', '9.5'], ['5.6', '9.6', '10.0']],
    ['properties.administratorLogin', ['administrators', letters(32)], ['azure_superuser', 'admin', 'Administrator', 'root', 'guest', 'sa', 'public', letters(33)]],
    ['properties.network.publicNetworkAccess', ...access]],
  ['Microsoft.Network/applicationGateways', 'InvalidRequestFormat', ['properties.sku.capacity', [1, 125], [0, 126]],
    ['properties.sku.capacity', 126, [], { 'properties.autoscaleConfiguration': { minCapacity: 1 } }],
    ['properties.backendHttpSettingsCollection.*.properties.cookieBasedAffinity', ['Enabled', 'disabled'], 'Enable'],
    ['properties.requestRoutingRules.*.properties.priority', [1, 20000], [0, 20001]]],
  ['Microsoft.Network/ApplicationGatewayWebApplicationFirewallPolicies', 'InvalidRequestFormat', [`${sets}ruleSetType`, 'owasp', 'DefaultRuleSet'],
    ruleSet('OWASP', ['2.2.9', '3.0', '3.1', '3.2'], '3.3'), ruleSet('Microsoft_DefaultRuleSet', ['2.1', '2.2'], '2.0'),
    ruleSet('Microsoft_BotManagerRuleSet', ['0.1', '1.0', '1.1'], '1.2'), ruleSet('Microsoft_HTTPDDoSRuleSet', '1.0', '1.1')],
  ['Microsoft.Network/FrontDoorWebApplicationFirewallPolicies', 'InvalidRequestFormat',
    [`${sets}ruleSetType`, ['DefaultRuleSet', 'Microsoft_DefaultRuleSet', 'Microsoft_BotManagerRuleSet', 'Microsoft_HTTPDDoSRuleSet', 'BotProtection'], 'OWASP']],
  ['Microsoft.ApiManagement/service', 'InvalidParameters', units('Consumption', 0, 1), units('Developer', 1, [0, 2]), units('Basic', [1, 2], [0, 3]), units('Standard', [1, 4], [0, 5]),
    units('Premium', [1, 31], 0), units('BasicV2', [1, 10], [0, 11]), units('StandardV2', [1, 10], [0, 11]), units('PremiumV2', [1, 30], [0, 31]),
    ['properties.publisherEmail', letters(100), letters(101)], ['properties.publisherName', letters(100), letters(101)], [publicAccess, ...access]],
  ['Microsoft.Network/dnsZones/CAA', 'InvalidCaaRecord', ['properties.CAARecords.*.flags', [0, 255], [-1, 256]]],
  ...['A', 'AAAA', 'CAA', 'CNAME', 'MX', 'NS', 'PTR', 'SOA', 'SRV', 'TXT'].map(type => [`Microsoft.Network/dnsZones/${type}`, 'InvalidTtl', ['properties.TTL', [1, 2147483647], [0, 2147483648]]]),
  ...['', '/slots'].map(slot => [`Microsoft.Web/sites${slot}`, 'InvalidRequestContent', [publicAccess, ...access],
    ['properties.siteConfig.minTlsVersion', ...tls13], ['properties.siteConfig.scmMinTlsVersion', ...tls13]]),
  ['Microsoft.Search/searchServices', 'InvalidRequestContent', [publicAccess, ...perimeter]],
  ['Microsoft.CognitiveServices/accounts', 'InvalidResourceProperties', [publicAccess, ...perimeter]],
  ...['Microsoft.DataFactory/factories', 'Microsoft.Devices/IotHubs', 'Microsoft.App/managedEnvironments', 'Microsoft.DigitalTwins/digitalTwinsInstances']
    .map(type => [type, 'InvalidRequestContent', [publicAccess, ...access]]),
  ['Microsoft.Synapse/workspaces', 'ValidationFailed', [publicAccess, ...access]],
];

test('every documented list and range accepts its values and refuses the next one', async () => {
  const listed = documented.flatMap(([type, , ...cases]) => cases.map(([path]) => `${type} ${path}`));
  assert.deepEqual([...new Set(documentedValues.map(([type, path]) => `${type} ${path}`))].sort(), [...new Set(listed)].sort());
  const autoscaled = parent => (parent.properties.options ? set(parent, ['properties', 'options'], { autoscaleSettings: { maxThroughput: 1000 } }) : parent);
  const wrong = [];
  for (const [type, expected, ...cases] of documented) {
    for (const [path, valid, invalid, others = {}] of cases) {
      const found = requests.get(type.toLowerCase());
      const call = path.includes('autoscale') ? { ...found, parents: found.parents?.map(autoscaled) } : found;
      const base = Object.entries(others).reduce((body, [key, value]) => placed(body, key.split('.'), value), bodyOf(call));
      const send = value => put(call, placed(base, path.split('.'), value));
      for (const value of [valid].flat()) {
        const response = await send(value);
        if (!accepted(response)) wrong.push(`${type} ${path} ${value}: ${errorOf(response)} ${JSON.stringify(response.body).slice(0, 200)}`);
      }
      for (const value of [invalid].flat()) {
        const response = await send(value);
        if (errorOf(response) !== `400 ${expected}`) wrong.push(`${type} ${path} ${value}: ${errorOf(response)}, not ${expected}`);
      }
    }
  }
  assert.deepEqual(wrong, []);
});

test('server passwords need 8 to 128 characters of three kinds', async () => {
  for (const [type, version, properties, sku] of [skuTypes[1], skuTypes[2]]) {
    for (const [password, ok] of [[`Aa1${letters(5)}`, true], [`A1!${letters(125)}`, true], [`Aa1${letters(4)}`, false], [letters(20), false], [`A${letters(20)}`, false], [`Aa1${letters(126)}`, false]]) {
      const send = await groupTransport();
      const response = await send('PUT', `${group}/providers/${type}/fresh?api-version=${version}`, { location: 'eastus', sku, properties: { ...properties, administratorLoginPassword: password } });
      assert.equal(accepted(response), ok, `${type} ${password.length} ${errorOf(response)}`);
    }
  }
});

test('documented values hold in a PATCH and leave null alone', async () => {
  const send = await groupTransport();
  const url = `${group}/providers/Microsoft.EventGrid/topics/fresh?api-version=2022-06-15`;
  assert.ok(accepted(await send('PUT', url, { location: 'eastus', properties: { publicNetworkAccess: null } })));
  for (let reads = 0; reads < 5; reads += 1) await send('GET', url);
  assert.equal((await send('PATCH', url, { properties: { publicNetworkAccess: letters(8) } })).status, 400);
});

test('template validation checks documented values and leaves a resource with a runtime expression to the deployment', async () => {
  const send = await groupTransport();
  const runtime = "[reference(resourceId('Microsoft.Web/staticSites', 'freshfirst'), '2023-12-01').defaultHostname]";
  const validate = (type, apiVersion, sku, properties) => send('POST', `${group}/providers/Microsoft.Resources/deployments/fresh/validate?api-version=2025-04-01`, { properties: { mode: 'Incremental',
    template: { $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#', contentVersion: '1.0.0.0', resources: [
      { type: 'Microsoft.Web/staticSites', apiVersion: '2023-12-01', name: 'freshfirst', location: 'eastus', sku: { name: 'Free', tier: 'Free' }, properties: {} },
      { type, apiVersion, name: 'freshsecond', location: 'eastus', sku, properties, dependsOn: ['freshfirst'] }] } } });
  for (const [type, version, properties, sku] of [skuTypes[0], skuTypes[2]]) {
    for (const [administratorLoginPassword, status] of [[login.administratorLoginPassword, 200], [letters(12), 400], [runtime, 200], [`${runtime.slice(0, -1)}${' '.repeat(128)}]`, 200]]) {
      assert.equal((await validate(type, version, sku, { ...properties, administratorLoginPassword })).status, status, `${type} ${administratorLoginPassword}`);
    }
  }
  for (const [name, status] of [['Free', 200], ['PerGB2018', 400], [runtime, 200]]) {
    assert.equal((await validate('Microsoft.OperationalInsights/workspaces', '2023-09-01', undefined, { sku: { name }, retentionInDays: 7 })).status, status, name);
  }
});

test('a Synapse workspace name follows the rule in the recorded answer', async () => {
  const type = 'Microsoft.Synapse/workspaces', call = requests.get(type.toLowerCase());
  for (const [name, status] of [['a', 201], ['w'.repeat(50), 201], ['w'.repeat(51), 400], ['Upper', 400], ['ends-', 400], ['my-ondemand-ws', 400]]) {
    const send = await groupTransport();
    const answer = await send('PUT', `${group}/providers/${type}/${name}?api-version=${call.apiVersion}`, bodyOf(call));
    assert.equal(answer.status === 400 ? 400 : 201, status, `${name} ${errorOf(answer)}`);
    if (status === 400) assert.equal(answer.body.error.details[0].code, 'InvalidName', name);
    else assert.ok(accepted(answer), `${name} ${errorOf(answer)}`);
  }
});

// Earlier versions stored values that are refused now.
test('a stored value does not block an update that leaves it alone', async () => {
  const hidden = { administratorLoginPassword: letters(12) };
  for (const [type, version, stored, more] of [
    ['Microsoft.EventGrid/topics', '2022-06-15', { properties: { publicNetworkAccess: letters(8) } }],
    ['Microsoft.EventHub/namespaces', '2024-01-01', { sku: { name: 'Standard', tier: letters(8) }, properties: { publicNetworkAccess: letters(8) } }],
    ['Microsoft.Storage/storageAccounts', '2023-01-01', { properties: { publicNetworkAccess: letters(8) } }],
    ['Microsoft.Cache/redis', '2023-08-01', { properties: { minimumTlsVersion: '1.3' } }],
    ['Microsoft.DBforMySQL/flexibleServers', '2023-12-30', { sku: { name: 'Standard_X9', tier: 'Burstable' }, properties: { administratorLogin: 'admin', ...hidden } }, hidden],
    ['Microsoft.DBforPostgreSQL/flexibleServers', '2024-08-01', { sku: { name: 'Standard_X9', tier: 'Burstable' }, properties: { version: '20', ...hidden } }, hidden],
  ]) {
    const store = new ResourceStore();
    const send = await groupTransport({ store });
    const call = calls.get(type.toLowerCase()), path = fill(call.pathTemplate), url = `${path}?api-version=${version}`;
    assert.ok(accepted(await send('PUT', url, bodyOf(call))), type);
    for (let reads = 0; reads < 5; reads += 1) await send('GET', url);
    const resource = store.resources.get(path.toLowerCase());
    Object.assign(resource, { sku: { ...resource.sku, ...stored.sku }, properties: { ...resource.properties, ...stored.properties } });

    const patched = await send('PATCH', url, { tags: { fresh: 'yes' } });
    assert.ok(accepted(patched), `${type} PATCH ${errorOf(patched)}`);
    for (let reads = 0; reads < 5; reads += 1) await send('GET', url);
    const { body } = await send('GET', url);
    const same = { ...body, properties: { ...body.properties, ...more } };
    const again = await send('PUT', url, same);
    assert.ok(accepted(again), `${type} PUT ${errorOf(again)} ${JSON.stringify(again.body)}`);
    const { location, kind, sku } = same, deployment = `${group}/providers/Microsoft.Resources/deployments/fresh`;
    const template = { properties: { mode: 'Incremental', template: { $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#', contentVersion: '1.0.0.0',
      resources: [{ type, apiVersion: version, name: path.split('/').at(-1), location, kind, sku, properties: { ...bodyOf(call).properties, ...stored.properties } }] } } };
    const validation = await send('POST', `${deployment}/validate?api-version=2025-04-01`, template);
    assert.equal(validation.status, 200, `${type} ${JSON.stringify(validation.body)}`);
    await send('PUT', `${deployment}?api-version=2025-04-01`, template);
    const deployed = await send('GET', `${deployment}?api-version=2025-04-01`);
    assert.equal(deployed.body.properties?.provisioningState, 'Succeeded', `${type} ${JSON.stringify(deployed.body)}`);
    for (const [part, values] of Object.entries(stored)) {
      for (const field of Object.keys(values)) {
        assert.equal((await send('PUT', url, set(same, [part, field], `pg_${letters(40)}`))).status, 400, `${type} ${part}.${field}`);
      }
    }
  }
});

test('a stored Service Bus capacity that is refused now does not block another change', () => {
  const type = 'Microsoft.ServiceBus/namespaces', old = { sku: { name: 'Premium', capacity: 3 }, properties: {} };
  assert.equal(validateNamespaceSku(type, { ...old, properties: { minimumTlsVersion: '1.2' } }, old), null);
  assert.equal(validateNamespaceSku(type, old).status, 400);
});

test('a stored value is checked again when a change of another setting gives it another rule', async () => {
  for (const [type, path, value, field, before, after] of [
    ['Microsoft.ApiManagement/service', 'sku.capacity', 10, 'sku.name', 'Premium', 'Developer'],
    ['Microsoft.OperationalInsights/workspaces', 'properties.retentionInDays', 7, 'properties.sku.name', 'Free', 'PerGB2018'],
    ['Microsoft.ServiceBus/namespaces', 'sku.capacity', 3, 'sku.name', 'Standard', 'Premium'],
    ['Microsoft.ServiceBus/namespaces', 'sku', { name: 'Premium', capacity: 1 }, 'properties.premiumMessagingPartitions', 1, 4],
    ['Microsoft.Network/ApplicationGatewayWebApplicationFirewallPolicies', `${sets}ruleSetVersion`, '3.2', `${sets}ruleSetType`, 'OWASP', 'Microsoft_DefaultRuleSet'],
    ['Microsoft.Network/applicationGateways', 'properties.sku.capacity', 126, 'properties.autoscaleConfiguration', { minCapacity: 1 }, null],
  ]) {
    const call = requests.get(type.toLowerCase()), send = await groupTransport(), url = `${fill(call.pathTemplate)}?api-version=${call.apiVersion}`;
    const write = other => send('PUT', url, placed(placed(bodyOf(call), path.split('.'), value), field.split('.'), other));
    assert.ok(accepted(await write(before)), `${type} ${before}`);
    for (let reads = 0; reads < 5; reads += 1) await send('GET', url);
    assert.ok(accepted(await write(before)), `${type} ${before} again`);
    for (let reads = 0; reads < 5; reads += 1) await send('GET', url);
    assert.equal((await write(after)).status, 400, `${type} ${after}`);
  }
});

test('a value that a policy sets is checked like one that the caller sends', async () => {
  const type = 'Microsoft.EventGrid/topics', field = `${type}/publicNetworkAccess`;
  const roleDefinitionIds = [`/providers/Microsoft.Authorization/roleDefinitions/${randomUUID()}`];
  for (const [value, ok] of [['Disabled', true], [letters(8), false]]) {
    for (const then of [{ effect: 'append', details: [{ field, value }] }, { effect: 'modify', details: { roleDefinitionIds, operations: [{ operation: 'addOrReplace', field, value }] } }]) {
      const send = await groupTransport();
      const url = `${group}/providers/${type}/fresh?api-version=2022-06-15`, topic = { location: 'eastus', properties: {} };
      assert.ok(accepted(await send('PUT', url, topic)));
      for (let reads = 0; reads < 5; reads += 1) await send('GET', url);
      const policyDefinitionId = `/subscriptions/${subscriptionId}/providers/Microsoft.Authorization/policyDefinitions/fresh`;
      assert.equal((await send('PUT', `${policyDefinitionId}?api-version=2023-04-01`, { properties: { mode: 'All', policyRule: { if: { field: 'type', equals: type }, then } } })).status, 201);
      assert.equal((await send('PUT', `${group}/providers/Microsoft.Authorization/policyAssignments/fresh?api-version=2023-04-01`, { location: 'eastus', identity: { type: 'SystemAssigned' }, properties: { policyDefinitionId } })).status, 201);
      for (const response of [await send('PUT', url, topic), await send('PATCH', url, { tags: { fresh: 'yes' } }), await send('PUT', url.replace('fresh?', 'other?'), topic)]) {
        assert.equal(accepted(response), ok, `${then.effect} ${value} ${errorOf(response)}`);
      }
    }
  }
});
