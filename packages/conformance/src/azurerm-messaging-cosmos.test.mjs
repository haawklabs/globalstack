import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';

// Service Bus and Cosmos DB account shapes were captured from Azure on 2026-12-09.
// SQL scripts and Cosmos tables have local expectations only.
// Event Hubs shapes follow the published REST reference; they are not captured yet.
const subscriptionId = '00000000-0000-0000-0000-000000000000';
const group = `/subscriptions/${subscriptionId}/resourceGroups/messaging-check`;
const defaultRuleSet = { defaultAction: 'Allow', ipRules: [], publicNetworkAccess: 'Enabled', trustedServiceAccessEnabled: false, virtualNetworkRules: [] };
const longestDuration = 'P10675199DT2H48M5.4775807S';

async function fixture(t) {
  const store = new ResourceStore();
  store.putResourceGroup(subscriptionId, 'messaging-check', { location: 'eastus' });
  const server = createArmServer({ store });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const origin = `http://127.0.0.1:${server.address().port}`;
  return async (method, path, body, version) => {
    const response = await fetch(`${origin}${path}?api-version=${version}`, { method,
      headers: { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const text = await response.text();
    return { status: response.status, headers: response.headers, body: text ? JSON.parse(text) : null };
  };
}
const ruleSetFields = ({ defaultAction, ipRules, publicNetworkAccess, trustedServiceAccessEnabled, virtualNetworkRules }) =>
  ({ defaultAction, ipRules, publicNetworkAccess, trustedServiceAccessEnabled, virtualNetworkRules });

test('a Service Bus namespace has a default network rule set and its entities are created with 200', async t => {
  const call = await fixture(t), v = '2024-01-01';
  const namespace = `${group}/providers/Microsoft.ServiceBus/namespaces/sb-check-01`;
  assert.ok((await call('PUT', namespace, { location: 'eastus', sku: { name: 'Standard', tier: 'Standard' }, properties: {} }, v)).status < 300);
  const rules = await call('GET', `${namespace}/networkRuleSets/default`, undefined, v);
  assert.equal(rules.status, 200);
  assert.equal(rules.body.name, 'default');
  assert.deepEqual(ruleSetFields(rules.body.properties), defaultRuleSet);

  const pending = await call('PUT', `${namespace}/queues/orders`, { properties: {} }, v);
  assert.equal(pending.status, 429);
  assert.equal(pending.body.error.code, 'NamespaceInTransition');
  let state;
  for (let read = 0; read < 5 && state !== 'Succeeded'; read++) {
    state = (await call('GET', namespace, undefined, v)).body.properties.provisioningState;
  }
  assert.equal(state, 'Succeeded');
  assert.equal((await call('PUT', `${namespace}/queues/orders`, { properties: {} }, v)).status, 200);
  const inventory = (await call('GET', `${group}/resources`, undefined, '2022-09-01')).body.value.map(item => item.type);
  assert.ok(inventory.includes('Microsoft.ServiceBus/namespaces'));
  assert.ok(!inventory.some(type => /networkRuleSets/i.test(type)), inventory.join());
  const topic = await call('PUT', `${namespace}/topics/events`, { properties: { maxSizeInMegabytes: 0,
    defaultMessageTimeToLive: longestDuration, autoDeleteOnIdle: longestDuration } }, v);
  assert.equal(topic.status, 200, JSON.stringify(topic.body));
  assert.equal((await call('PUT', `${namespace}/topics/bad`, { properties: { maxSizeInMegabytes: -1 } }, v)).status, 400);
  assert.equal((await call('PUT', `${namespace}/topics/bad`, { properties: { defaultMessageTimeToLive: 'ten minutes' } }, v)).status, 400);

  const subscription = `${namespace}/topics/events/subscriptions/audit`;
  const created = await call('PUT', subscription, { properties: { maxDeliveryCount: 5, isClientAffine: false, clientAffineProperties: {} } }, v);
  assert.equal(created.status, 200);
  assert.equal(created.body.properties.clientAffineProperties, undefined);
  assert.equal((await call('GET', subscription, undefined, v)).body.properties.clientAffineProperties, undefined);
  const affine = await call('PUT', `${namespace}/topics/events/subscriptions/client`,
    { properties: { isClientAffine: true, clientAffineProperties: { clientId: 'c1', isDurable: true, isShared: false } } }, v);
  assert.deepEqual(affine.body.properties.clientAffineProperties, { clientId: 'c1', isDurable: true, isShared: false });
});

test('an Event Hubs namespace reports the fields clients read and serves its rule set, entities and keys', async t => {
  const call = await fixture(t), v = '2024-01-01';
  const namespace = `${group}/providers/Microsoft.EventHub/namespaces/eh-check-01`;
  assert.ok((await call('PUT', namespace, { location: 'eastus', sku: { name: 'Standard', tier: 'Standard', capacity: 1 }, properties: {} }, v)).status < 300);
  const read = (await call('GET', namespace, undefined, v)).body.properties;
  assert.deepEqual({ kafkaEnabled: read.kafkaEnabled, zoneRedundant: read.zoneRedundant, isAutoInflateEnabled: read.isAutoInflateEnabled,
    maximumThroughputUnits: read.maximumThroughputUnits }, { kafkaEnabled: true, zoneRedundant: false, isAutoInflateEnabled: false, maximumThroughputUnits: 0 });
  assert.deepEqual(ruleSetFields((await call('GET', `${namespace}/networkRuleSets/default`, undefined, v)).body.properties), defaultRuleSet);
  assert.equal((await call('PUT', `${namespace}/eventhubs/telemetry`, { properties: { partitionCount: 2, messageRetentionInDays: 1 } }, v)).status, 200);
  assert.equal((await call('PUT', `${namespace}/eventhubs/telemetry/consumergroups/readers`, { properties: {} }, v)).status, 200);

  const keys = await call('POST', `${namespace}/authorizationRules/RootManageSharedAccessKey/listKeys`, undefined, v);
  assert.equal(keys.status, 200);
  assert.equal(keys.body.keyName, 'RootManageSharedAccessKey');
  assert.notEqual(keys.body.primaryKey, keys.body.secondaryKey);
  assert.equal(keys.body.primaryConnectionString,
    `Endpoint=sb://eh-check-01.servicebus.windows.net/;SharedAccessKeyName=RootManageSharedAccessKey;SharedAccessKey=${keys.body.primaryKey}`);
  assert.deepEqual((await call('POST', `${namespace}/authorizationRules/RootManageSharedAccessKey/listKeys`, undefined, v)).body, keys.body);
  assert.equal((await call('POST', `${namespace}/authorizationRules/no-such-rule/listKeys`, undefined, v)).status, 404);
  assert.equal((await call('POST', `${group}/providers/Microsoft.EventHub/namespaces/eh-missing/authorizationRules/RootManageSharedAccessKey/listKeys`, undefined, v)).status, 404);
});

test('a Cosmos DB account is created with 200 and a body, reports its regions and defaults, and deletes with 204', async t => {
  const call = await fixture(t), v = '2024-08-15';
  const account = `${group}/providers/Microsoft.DocumentDB/databaseAccounts/cosmos-check-01`;
  const created = await call('PUT', account, { location: 'eastus', kind: 'GlobalDocumentDB', properties: { databaseAccountOfferType: 'Standard',
    backupPolicy: null, consistencyPolicy: { defaultConsistencyLevel: 'Session' }, locations: [{ locationName: 'eastus', failoverPriority: 0, isZoneRedundant: false }] } }, v);
  assert.equal(created.status, 200);
  assert.ok(created.headers.get('azure-asyncoperation'));
  assert.equal(created.body.name, 'cosmos-check-01');
  let properties;
  for (let attempt = 0; attempt < 10; attempt += 1) {
    properties = (await call('GET', account, undefined, v)).body.properties;
    if (properties.provisioningState === 'Succeeded') break;
  }
  assert.equal(properties.provisioningState, 'Succeeded');
  assert.deepEqual(properties.backupPolicy, { type: 'Periodic', periodicModeProperties: { backupIntervalInMinutes: 240, backupRetentionIntervalInHours: 8, backupStorageRedundancy: 'Geo' } });
  assert.deepEqual(properties.consistencyPolicy, { maxIntervalInSeconds: 5, maxStalenessPrefix: 100, defaultConsistencyLevel: 'Session' });
  const region = { id: 'cosmos-check-01-eastus', locationName: 'eastus', documentEndpoint: 'https://cosmos-check-01-eastus.documents.azure.com:443/',
    provisioningState: 'Succeeded', failoverPriority: 0, isZoneRedundant: false };
  assert.deepEqual(properties.locations, [region]);
  assert.deepEqual(properties.writeLocations, [region]);
  assert.deepEqual(properties.readLocations, [region]);
  assert.deepEqual(properties.failoverPolicies, [{ id: region.id, locationName: 'eastus', failoverPriority: 0 }]);

  const database = `${account}/sqlDatabases/appdb`, container = `${database}/containers/storedProcedures`;
  assert.equal((await call('PUT', database, { properties: { resource: { id: 'appdb' }, options: {} } }, v)).status, 200);
  const putContainer = (path, id, options = {}) => call('PUT', path, { properties: { resource: { id, partitionKey: { paths: ['/tenantId'], kind: 'Hash' } }, options } }, v);
  assert.equal((await putContainer(container, 'storedProcedures')).status, 200);
  const children = ['userDefinedFunctions', 'triggers'];
  for (const child of children) {
    const list = `${container}/${child}`, item = `${list}/readSettings`;
    const write = resource => call('PUT', item, { properties: { resource }, options: {} }, v);
    const record = { id: 'readSettings', body: 'function ...' };
    if (child === 'triggers') {
      for (const triggerOperation of ['All', 'Create', 'Update', 'Delete', 'Replace']) {
        Object.assign(record, { triggerType: triggerOperation === 'All' ? 'Pre' : 'Post', triggerOperation });
        assert.equal((await write(record)).status, 200);
        assert.deepEqual((await call('GET', item, undefined, v)).body.properties.resource, record);
      }
      for (const invalid of [{ triggerType: undefined }, { triggerOperation: undefined }, { triggerType: 'pre' }, { triggerOperation: 'Read' }]) {
        assert.equal((await write({ ...record, body: 'changed', ...invalid })).status, 400);
      }
    } else assert.equal((await write(record)).status, 200);
    assert.equal((await write({ ...record, body: '' })).status, 400);
    assert.equal((await write({ ...record, id: 'other' })).status, 400);
    for (const method of ['PUT', 'PATCH', 'DELETE']) assert.equal((await call(method, list, {}, v)).status, 405);
    const saved = (await call('GET', item, undefined, v)).body;
    assert.deepEqual(saved.properties.resource, record);
    assert.deepEqual((await call('GET', list, undefined, v)).body.value, [saved]);
    assert.equal((await call('DELETE', item, undefined, v)).status, 204);
    assert.equal((await call('GET', item, undefined, v)).status, 404);
    assert.equal((await write(record)).status, 200);
  }
  const procedures = `${container}/storedProcedures`, procedure = `${procedures}/readSettings`;
  const put = (body, id = 'readSettings', path = procedure) => call('PUT', path, { properties: { resource: { id, body }, options: {} } }, v);
  const script = '  function readSettings() { return 1; }\n';
  assert.equal((await put(script, 'readSettings', procedure.replace('/storedProcedures/', '/missing/'))).status, 404);
  for (const body of [script, ' ']) {
    assert.equal((await put(body)).status, 200);
    assert.equal((await call('GET', procedure, undefined, v)).body.properties.resource.body, body);
  }
  const updated = await put('function ...');
  assert.equal(updated.status, 200);
  assert.equal((await put(script, 'storedProcedures')).status, 400);
  for (const body of ['', null, 1, undefined]) assert.equal((await put(body)).status, 400);
  const saved = (await call('GET', procedure, undefined, v)).body;
  assert.equal(saved.properties.resource.body, 'function ...');
  const original = (await call('GET', container, undefined, v)).body;
  assert.equal((await putContainer(procedures, 'storedProcedures')).status, 405);
  assert.equal((await call('PATCH', procedures, {}, v)).status, 405);
  assert.equal((await call('DELETE', procedures, undefined, v)).status, 405);
  assert.deepEqual((await call('GET', container, undefined, v)).body, original);
  assert.deepEqual((await call('GET', procedures, undefined, v)).body.value, [saved]);
  assert.equal((await call('DELETE', procedure, undefined, v)).status, 204);
  assert.equal((await call('GET', procedure, undefined, v)).status, 404);
  assert.equal((await put(script)).status, 200);

  const db = `${account}/sqlDatabases/storedProcedures`, parent = `${db}/containers/cosmos-check-01`;
  const collision = `${parent}/storedProcedures/items`;
  assert.equal((await call('PUT', db, { properties: { resource: { id: 'storedProcedures' }, options: {} } }, v)).status, 200);
  assert.equal((await putContainer(parent, 'cosmos-check-01')).status, 200);
  assert.equal((await putContainer(collision, 'items')).status, 400);
  assert.equal((await put(script, 'items', collision)).status, 200);
  assert.equal((await call('GET', collision, undefined, v)).body.properties.resource.body, script);
  assert.equal((await call('DELETE', collision, undefined, v)).status, 204);
  assert.equal((await call('GET', collision, undefined, v)).status, 404);
  assert.equal((await call('GET', `${db}/containers/items`, undefined, v)).status, 404);

  const databases = `${account}/sqlDatabases`;
  for (const id of ['cosmos-check-01', 'Containers']) {
    assert.equal((await call('PUT', `${databases}/${id}`, { properties: { resource: { id }, options: {} } }, v)).status, 200);
  }
  const first = `${databases}/cosmos-check-01/containers/Containers`;
  const second = `${databases}/Containers/containers/storedProcedures`;
  assert.equal((await putContainer(first, 'Containers')).status, 200);
  assert.equal((await putContainer(second, 'storedProcedures')).status, 200);
  const collection = `${first}/storedProcedures`;
  assert.equal((await put(script, 'readSettings', `${collection}/readSettings`)).status, 200);
  assert.equal((await call('DELETE', collection, undefined, v)).status, 405);
  for (const path of [first, second]) assert.equal((await call('GET', path, undefined, v)).status, 200);
  assert.deepEqual((await call('GET', collection, undefined, v)).body.value.map(item => item.name), ['readSettings']);

  const noThroughput = await call('GET', `${database}/throughputSettings/default`, undefined, v);
  assert.equal(noThroughput.status, 404);
  assert.deepEqual(noThroughput.body, { code: 'NotFound', message: 'Entity with the specified id does not exist in the system. More info: https://aka.ms/cosmosdb-tsg-not-found' });
  const containerThroughput = await call('GET', `${container}/throughputSettings/default`, undefined, v);
  assert.equal(containerThroughput.status, 200);
  assert.equal(containerThroughput.body.properties.resource.throughput, 400);
  assert.equal(containerThroughput.body.type, 'Microsoft.DocumentDB/databaseAccounts/sqlDatabases/containers/throughputSettings');
  const shared = `${account}/sqlDatabases/shared`;
  assert.equal((await call('PUT', shared, { properties: { resource: { id: 'shared' }, options: { throughput: 1000 } } }, v)).status, 200);
  assert.equal((await call('GET', `${shared}/throughputSettings/default`, undefined, v)).body.properties.resource.throughput, 1000);
  assert.equal((await call('GET', `${account}/sqlDatabases/missing/containers/items/throughputSettings/default`, undefined, v)).status, 404);

  const update = (path, resource) => call('PUT', path + '/throughputSettings/default', { location: 'eastus', properties: { resource } }, v);
  const manual = { throughput: 800 }, scale = { autoscaleSettings: { maxThroughput: 4000 } };
  assert.equal((await update(database + '/containers/missing', manual)).status, 404);
  const sharing = shared + '/containers/items';
  assert.equal((await putContainer(sharing, 'items')).status, 200);
  for (const path of [database, sharing]) {
    assert.equal((await call('GET', path + '/throughputSettings/default', undefined, v)).status, 404);
    assert.equal((await update(path, manual)).status, 400);
    assert.deepEqual((await call('GET', path, undefined, v)).body.properties.options, {});
  }
  const dedicated = database + '/containers/orders';
  assert.equal((await putContainer(dedicated, 'orders', { autoscaleSettings: { maxThroughput: 2000 } })).status, 200);
  for (const [path, value, changeMode] of [[shared, manual, scale], [container, manual, scale], [dedicated, scale, manual]]) {
    const result = await update(path, value);
    assert.equal(result.status, 200);
    assert.equal(result.body.properties.resource.throughput, value.throughput ?? value.autoscaleSettings.maxThroughput);
    assert.deepEqual(result.body.properties.resource.autoscaleSettings, value.autoscaleSettings);
    assert.equal((await update(path, changeMode)).status, 400);
    assert.deepEqual((await call('GET', path + '/throughputSettings/default', undefined, v)).body, result.body);
  }
  const policy = { throughputPolicy: { isEnabled: true, incrementPercent: 10 } }, growing = database + '/containers/growing';
  assert.equal((await putContainer(growing, 'growing', { autoscaleSettings: { maxThroughput: 2000, autoUpgradePolicy: policy } })).status, 200);
  assert.equal((await update(growing, { autoscaleSettings: { maxThroughput: 4000, autoUpgradePolicy: null } })).status, 200);
  assert.deepEqual((await call('GET', growing, undefined, v)).body.properties.options.autoscaleSettings, { maxThroughput: 4000, autoUpgradePolicy: policy });
  const empty = account + '/sqlDatabases/empty', items0 = empty + '/containers/items', fixed = empty + '/containers/fixed';
  assert.equal((await call('PUT', empty, { properties: { resource: { id: 'empty' }, options: { autoscaleSettings: {} } } }, v)).status, 200);
  assert.equal((await putContainer(items0, 'items')).status, 200);
  assert.equal((await update(items0, manual)).status, 200);
  assert.equal((await update(items0, { ...manual, autoscaleSettings: {} })).status, 400);
  assert.equal((await putContainer(fixed, 'fixed', { throughput: 400, autoscaleSettings: { autoUpgradePolicy: policy } })).status, 200);
  assert.equal((await update(fixed, scale)).status, 400);
  assert.equal((await update(fixed, { throughput: 500 })).status, 200);
  assert.deepEqual((await call('GET', fixed, undefined, v)).body.properties.options, { throughput: 500, autoscaleSettings: { autoUpgradePolicy: policy } });
  assert.equal((await call('GET', fixed + '/throughputSettings/default', undefined, v)).body.properties.resource.throughput, 500);
  for (const body of [null, {}, { properties: null }, { properties: { resource: null } }]) {
    const refused = await call('PUT', fixed + '/throughputSettings/default', body, v);
    assert.equal(refused.status, 400);
  }
  assert.equal((await call('GET', fixed + '/throughputSettings/default', undefined, v)).body.properties.resource.throughput, 500);
  const serverless = account + '-less', items = serverless + '/sqlDatabases/appdb/containers/items';
  const made = await call('PUT', serverless, { location: 'eastus', kind: 'GlobalDocumentDB', properties: { databaseAccountOfferType: 'Standard', locations: [{ locationName: 'eastus', failoverPriority: 0 }], capabilities: [{ name: 'EnableServerless' }] } }, v);
  assert.equal(made.status, 200, JSON.stringify(made.body));
  await call('PUT', serverless + '/sqlDatabases/appdb', { properties: { resource: { id: 'appdb' }, options: {} } }, v);
  assert.equal((await putContainer(items, 'items')).status, 200);
  assert.equal((await call('GET', items + '/throughputSettings/default', undefined, v)).status, 404);
  assert.equal((await update(items, manual)).status, 400);

  for (const id of [container, database, shared, account]) {
    const removed = await call('DELETE', id, undefined, v);
    assert.equal(removed.status, 204, id);
    assert.equal(removed.body, null);
  }
  assert.equal((await call('GET', procedure, undefined, v)).status, 404);
  for (const child of children) assert.equal((await call('GET', `${container}/${child}/readSettings`, undefined, v)).status, 404);
  assert.equal((await call('GET', account, undefined, v)).status, 404);
});

test('policy judges the throughput that a later write keeps', async t => {
  const call = await fixture(t), v = '2024-05-15', account = group + '/providers/Microsoft.DocumentDB/databaseAccounts/policed';
  assert.equal((await call('PUT', account, { location: 'eastus', properties: { databaseAccountOfferType: 'Standard',
    locations: [{ locationName: 'eastus', failoverPriority: 0 }] } }, v)).status, 200);
  const database = account + '/sqlDatabases/orders', put = options => call('PUT', database, { properties: { resource: { id: 'orders' }, options } }, v);
  assert.equal((await put({ throughput: 800 })).status, 200);
  const scope = group.split('/resourceGroups/')[0], definition = scope + '/providers/Microsoft.Authorization/policyDefinitions/limit';
  assert.equal((await call('PUT', definition, { properties: { mode: 'All', policyRule: { then: { effect: 'deny' },
    if: { field: 'Microsoft.DocumentDB/databaseAccounts/sqlDatabases/options.throughput', equals: 800 } } } }, '2023-04-01')).status, 201);
  assert.equal((await call('PUT', scope + '/providers/Microsoft.Authorization/policyAssignments/limit', { properties: { policyDefinitionId: definition } }, '2023-04-01')).status, 201);
  for (const options of [{ throughput: 800 }, {}, undefined]) assert.equal((await put(options)).status, 403);
  assert.equal((await put({ throughput: 400 })).status, 200);
});

test('Cosmos parent PUTs preserve throughput and settings target decoded and repeated names', async t => {
  const call = await fixture(t), v = '2024-05-15';
  const account = group + '/providers/Microsoft.DocumentDB/databaseAccounts/shop';
  assert.equal((await call('PUT', account, { location: 'eastus', properties: { databaseAccountOfferType: 'Standard',
    locations: [{ locationName: 'eastus', failoverPriority: 0 }], capabilities: [{ name: 'EnableTable' }] } }, v)).status, 200);
  const database = account + '/sqlDatabases/shop';
  const read = path => call('GET', path + '/throughputSettings/default', undefined, v);
  for (const path of [database, database + '/containers/shop', account + '/sqlDatabases/sales%2Ddata',
    database + '/containers/sales%2Ddata', account + '/tables/sales%2Ddata']) {
    const resource = { id: decodeURIComponent(path.split('/').at(-1)) };
    if (path.includes('/containers/')) resource.partitionKey = { paths: ['/id'] };
    const put = options => call('PUT', path, { properties: { resource, options } }, v);
    const scale = { autoscaleSettings: { maxThroughput: 4000 } };
    assert.equal((await call('PUT', path, { toJSON: () => null }, v)).status, 400);
    assert.equal((await put(scale)).status, 200);
    for (const options of [undefined, null, {}, { autoscaleSettings: null }]) {
      assert.equal((await put(options)).status, 200);
      assert.deepEqual((await read(path)).body.properties.resource.autoscaleSettings, scale.autoscaleSettings);
    }
    assert.equal((await put({ throughput: 800 })).status, 200);
    for (const options of [[], 'bad', { throughput: null }]) {
      assert.equal((await put(options)).status, 400);
    }
    assert.equal((await read(path)).body.properties.resource.throughput, 800);
    const throughput = path === database ? 1000 : 1200;
    assert.equal((await call('PUT', path + '/throughputSettings/default', { properties: { resource: { throughput } } }, v)).status, 200);
    assert.equal((await read(path)).body.properties.resource.throughput, throughput);
    assert.equal((await read(database)).body.properties.resource.throughput, 1000);
  }
});

test('Cosmos tables require EnableTable and keep throughput on the table record', async t => {
  const call = await fixture(t), v = '2024-05-15';
  const account = `${group}/providers/Microsoft.DocumentDB/databaseAccounts/tablecheck`;
  const tables = account + '/tables', table = tables + '/orders', setting = table + '/throughputSettings/default';
  const read = path => call('GET', path, undefined, v);
  const put = (options, id = 'orders') => call('PUT', table, { properties: { resource: { id }, options } }, v);
  const configure = name => call('PUT', account, { location: 'eastus', properties: { databaseAccountOfferType: 'Standard',
    locations: [{ locationName: 'eastus', failoverPriority: 0 }], capabilities: [{ name }] } }, v);
  assert.equal((await put({})).status, 404);
  for (const body of [{ properties: { resource: { throughput: 400 } } }, {}, { toJSON: () => null }]) assert.equal((await call('PUT', setting, body, v)).status, 404);
  assert.equal((await call('PUT', table, { toJSON: () => null }, v)).status, 404);
  assert.equal((await configure('EnableGremlin')).status, 200);
  const refused = await put({ throughput: 400 });
  assert.equal(refused.status, 501);
  assert.equal(refused.body.error.code, 'GlobalStackResourceTypeNotEmulated');
  assert.equal(refused.body.error.details[0].code, 'ExplicitGap');
  assert.deepEqual((await read(tables)).body.value, []);
  assert.equal((await configure('enableTABLE')).status, 200);
  assert.equal((await put({ throughput: 400 })).status, 200);
  assert.equal((await call('HEAD', table, undefined, v)).status, 204);
  const saved = (await read(table)).body;
  assert.equal(saved.type, 'Microsoft.DocumentDB/databaseAccounts/tables');
  assert.deepEqual((await read(tables)).body.value, [saved]);
  assert.deepEqual((await read(account + '/sqlDatabases')).body.value, []);
  assert.equal((await put({}, 'other')).status, 400);
  assert.equal((await put({ throughput: 100 })).status, 400);
  assert.equal((await read(setting)).body.properties.resource.throughput, 400);
  const autoscaleSettings = { maxThroughput: 4000 };
  const update = resource => call('PUT', setting, { properties: { resource } }, v);
  assert.equal((await update({ autoscaleSettings })).status, 200);
  const scaled = (await read(setting)).body.properties.resource;
  scaled.autoscaleSettings.maxThroughput = 8000;
  assert.equal((await update(scaled)).status, 200);
  assert.equal((await update({ autoscaleSettings: { maxThroughput: 1000 } })).status, 200);
  const low = (await read(setting)).body.properties.resource;
  low.autoscaleSettings.maxThroughput = 8000;
  for (const throughput of [false, true, 'bad', '1.5', 0, 1, 800, '800', [100], { toString: 0 }]) assert.equal((await update({ ...low, throughput })).status, 400);
  assert.equal((await read(setting)).body.properties.resource.autoscaleSettings.maxThroughput, 1000);
  assert.equal((await update(low)).status, 200);
  assert.deepEqual((await read(table)).body.properties.options, { autoscaleSettings: { maxThroughput: 8000 } });
  assert.equal((await read(setting)).body.properties.resource.autoscaleSettings.maxThroughput, 8000);
  assert.equal((await update({ throughput: 400 })).status, 200);
  for (const maxThroughput of [false, -1, 1000.5]) assert.equal((await update({ autoscaleSettings: { maxThroughput } })).status, 400);
  assert.equal((await read(setting)).body.properties.resource.throughput, 400);
  const policyDefinitionId = `/subscriptions/${subscriptionId}/providers/Microsoft.Authorization/policyDefinitions/denyThroughput`;
  const assignment = group + '/providers/Microsoft.Authorization/policyAssignments/denyThroughput';
  const policyRule = { if: { field: 'type', equals: saved.type + '/throughputSettings' }, then: { effect: 'deny' } };
  assert.equal((await call('PUT', policyDefinitionId, { properties: { mode: 'All', policyRule } }, '2023-04-01')).status, 201);
  assert.equal((await call('PUT', assignment, { properties: { policyDefinitionId } }, '2023-04-01')).status, 201);
  assert.equal((await update({ throughput: 800 })).status, 403);
  assert.deepEqual((await read(table)).body, saved);
  assert.equal((await call('DELETE', assignment, undefined, '2023-04-01')).status, 200);
  assert.equal((await put({ throughput: 400, autoscaleSettings: { maxThroughput: 1000 } })).status, 200);
  assert.equal((await update({ autoscaleSettings })).status, 200);
  assert.deepEqual((await read(setting)).body.properties.resource.autoscaleSettings, autoscaleSettings);
  assert.equal((await update({ throughput: 800 })).body.properties.resource.throughput, 800);
  assert.equal((await update({ throughput: 0 })).status, 400);
  assert.equal((await update({ throughput: '900' })).body.properties.resource.throughput, 900);
  assert.equal((await configure('EnableGremlin')).status, 200);
  assert.equal((await update({ throughput: 1000 })).status, 501);
  assert.equal((await update({ throughput: 1000, autoscaleSettings })).status, 501);
  assert.equal((await configure('EnableTable')).status, 200);
  assert.equal((await read(setting)).body.properties.resource.throughput, 900);
  const database = account + '/sqlDatabases/shop';
  assert.equal((await call('PUT', database, { properties: { resource: { id: 'shop' }, options: { throughput: '400' } } }, v)).status, 200);
  const container = database + '/containers/carts';
  assert.equal((await call('PUT', container, { properties: { resource: { id: 'carts', partitionKey: { paths: ['/id'] } }, options: { throughput: '500' } } }, v)).status, 200);
  assert.equal((await put({ throughput: '600' })).status, 200);
  for (const [path, expected] of [[database, 400], [container, 500], [table, 600]]) {
    assert.equal((await read(path + '/throughputSettings/default')).body.properties.resource.throughput, expected);
  }
  assert.equal((await call('DELETE', table, undefined, v)).status, 204);
  assert.equal((await read(table)).status, 404);
  assert.equal((await configure('EnableGremlin')).status, 200);
  assert.equal((await configure('EnableTable')).status, 200);
  assert.equal((await put({ autoscaleSettings })).status, 200);
  assert.deepEqual((await read(setting)).body.properties.resource.autoscaleSettings, autoscaleSettings);
  assert.equal((await call('DELETE', account, undefined, v)).status, 204);
  assert.equal((await update({ throughput: 400, autoscaleSettings })).status, 404);
  assert.equal((await read(setting)).status, 404);
});
