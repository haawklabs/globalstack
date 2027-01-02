import { evaluateValue } from '../../azure-data-plane/src/data-factory-expressions.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { Readable } from 'node:stream';
import { createArmRequestHandler, createArmServer } from '../../azure-control-plane/src/server.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { armResponseReplacer, withStoredWriteOnly, writeOnlyProperties } from '../../azure-control-plane/src/arm-response.mjs';
import { armRequestAction } from '../../azure-control-plane/src/arm-authorization.mjs';
import { parseConnectionString } from '../../azure-data-plane/src/iot-hub-routing.mjs';
import { portalResource } from '../../azure-data-plane/src/portal-router.mjs';
import { randomUUID } from 'node:crypto';
import { restoreState, serializeState } from '../../core/src/state-format.mjs';

function compareValues(actual, expected, context = 'Stored or returned value differs') {
  if (!isDeepStrictEqual(actual, expected)) assert.fail(context);
}

test('PostgreSQL write-only credential stays internal across resource writes, reads and inventory', async () => {
  const store = new ResourceStore(), internal = [];
  const server = createArmServer({ store, onResourcePut: ({ resource }) => internal.push(resource.properties.administratorLoginPassword) });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  const origin = `http://127.0.0.1:${server.address().port}`, group = '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/gs-write-only';
  const id = `${group}/providers/Microsoft.DBforPostgreSQL/flexibleServers/gs-write-only`;
  const original = 'Synthetic-Original-4827!', replacement = 'Synthetic-Replacement-4827!';
  async function request(method, path, body) {
    const response = await fetch(origin + path, { method, headers: { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}) });
    const text = await response.text();
    assert.ok(!text.includes(original) && !text.includes(replacement));
    return { status: response.status, headers: response.headers, body: text ? JSON.parse(text) : null };
  }
  try {
    assert.equal((await request('PUT', group + '?api-version=2022-09-01', { location: 'westus2' })).status, 201);
    const created = await request('PUT', id + '?api-version=2024-08-01', { location: 'westus2', sku: { name: 'Standard_B1ms', tier: 'Burstable' },
      properties: { administratorLogin: 'pilot', administratorLoginPassword: original, version: '16' } });
    assert.equal(created.status, 202);
    assert.equal(created.headers.get('location'), origin + id + '?api-version=2024-08-01');
    assert.equal(created.headers.get('retry-after'), '0');
    const poll = new URL(created.headers.get('azure-asyncoperation'));
    assert.equal((await request('GET', poll.pathname + poll.search)).body.status, 'Succeeded');
    assert.equal(created.body.properties.administratorLogin, 'pilot');
    compareValues(Object.hasOwn(created.body.properties, 'administratorLoginPassword'), false);
    compareValues(internal[0], original);
    assert.equal((await request('GET', id + '?api-version=2024-08-01')).status, 200);
    assert.equal((await request('GET', group + '/providers/Microsoft.DBforPostgreSQL/flexibleServers?api-version=2024-08-01')).status, 200);
    const patched = await request('PUT', id + '?api-version=2024-08-01', { location: 'westus2', sku: { name: 'Standard_B1ms', tier: 'Burstable' }, properties: { administratorLogin: 'pilot', administratorLoginPassword: replacement, version: '16' } });
    assert.equal(patched.status, 200);
    compareValues(store.resources.get(id.toLowerCase()).properties.administratorLoginPassword, replacement);
    assert.equal((await request('GET', id + '?api-version=2024-08-01')).status, 200);
    const database = id + '/databases/orders?api-version=2024-08-01';
    const db = await request('PUT', database, { properties: { charset: 'UTF8', collation: 'en_US.utf8' } });
    assert.equal(db.status, 202);
    assert.equal(db.headers.get('location'), origin + database);
    assert.ok(db.headers.get('azure-asyncoperation'));
    const before = await request('GET', database);
    assert.equal((await request('PUT', database, { properties: { charset: '', collation: 'en_US.utf8' } })).status, 400);
    compareValues((await request('GET', database)).body, before.body);
    for (const path of [database, id + '?api-version=2024-08-01']) {
      const deleted = await request('DELETE', path);
      assert.equal(deleted.status, 202);
      assert.equal(deleted.body, null);
    }
  } finally { server.closeAllConnections(); await new Promise(done => server.close(done)); }
});

test('write-only response filtering does not mutate stored state or unrelated action results', () => {
  const resource = { id: '/subscriptions/test/providers/Microsoft.DBforPostgreSQL/flexibleServers/db', type: 'Microsoft.DBforPostgreSQL/flexibleServers',
    properties: { administratorLoginPassword: 'synthetic-private-value', administratorLogin: 'pilot' } };
  const body = { value: [resource], actionResult: { accessToken: 'synthetic-action-result' }, ordinary: { properties: { value: 'keep' } } };
  const encoded = JSON.stringify(body, armResponseReplacer);
  assert.ok(!encoded.includes('synthetic-private-value')); assert.ok(encoded.includes('synthetic-action-result'));
  compareValues(resource.properties.administratorLoginPassword, 'synthetic-private-value');
});

test('MySQL flexible server password is omitted from ARM writes, reads and provider inventory', async () => {
  const store = new ResourceStore();
  const server = createArmServer({ store });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const group = '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/gs-write-only';
  const id = `${group}/providers/Microsoft.DBforMySQL/flexibleServers/gs-write-only`;
  const password = 'Synthetic-MySQL-4827!';
  async function request(method, path, body) {
    const response = await fetch(origin + path, {
      method,
      headers: { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const text = await response.text();
    assert.ok(!text.includes(password));
    return { status: response.status, body: text ? JSON.parse(text) : null };
  }
  try {
    assert.equal((await request('PUT', group + '?api-version=2022-09-01', { location: 'westus2' })).status, 201);
    const created = await request('PUT', id + '?api-version=2023-12-30', {
      location: 'westus2', sku: { name: 'Standard_B1ms', tier: 'Burstable' },
      properties: { administratorLogin: 'pilot', administratorLoginPassword: password, version: '8.0.21' },
    });
    assert.equal(created.status, 201);
    compareValues(Object.hasOwn(created.body.properties, 'administratorLoginPassword'), false);
    compareValues(store.resources.get(id.toLowerCase()).properties.administratorLoginPassword, password);
    assert.equal((await request('GET', id + '?api-version=2023-12-30')).status, 200);
    const listed = await request('GET', group + '/providers/Microsoft.DBforMySQL/flexibleServers?api-version=2023-12-30');
    assert.equal(listed.status, 200);
    assert.equal(listed.body.value.length, 1);
  } finally { server.closeAllConnections(); await new Promise(done => server.close(done)); }
});

test('Key Vault ARM secret values remain write-only while authorized data-plane bodies are preserved', async () => {
  const store = new ResourceStore();
  const server = createArmServer({ store });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const group = '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/gs-write-only';
  const vault = `${group}/providers/Microsoft.KeyVault/vaults/gs-write-only`;
  const id = `${vault}/secrets/probe`;
  const values = ['generated-pilot-initial-not-a-credential', 'generated-pilot-rotated-not-a-credential'];
  async function request(method, path, body) {
    const response = await fetch(origin + path, { method,
      headers: { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}) });
    const text = await response.text();
    assert.ok(values.every(value => !text.includes(value)), 'ARM response disclosed a write-only secret value');
    return { status: response.status, body: text ? JSON.parse(text) : null };
  }
  try {
    assert.equal((await request('PUT', `${group}?api-version=2022-09-01`, { location: 'westus2' })).status, 201);
    assert.equal((await request('PUT', `${vault}?api-version=2023-07-01`, { location: 'westus2', properties: {
      tenantId: '00000000-0000-0000-0000-000000000000', sku: { family: 'A', name: 'standard' }, enableRbacAuthorization: true,
    } })).status, 200);
    const created = await request('PUT', `${id}?api-version=2023-07-01`, { properties: { value: values[0], contentType: 'text/plain' } });
    assert.equal(created.status, 200); assert.equal(created.body.properties.contentType, 'text/plain');
    assert.equal(Object.hasOwn(created.body.properties, 'value'), false);
    compareValues(store.resources.get(id.toLowerCase()).properties.value, values[0]);
    assert.equal((await request('GET', `${id}?api-version=2023-07-01`)).status, 200);
    assert.equal((await request('GET', `${vault}/secrets?api-version=2023-07-01`)).status, 200);
    assert.equal((await request('GET', `${group}/resources?api-version=2021-04-01`)).status, 200);
    assert.equal((await request('PUT', `${id}?api-version=2023-07-01`, { properties: { value: values[1] } })).status, 200);
    compareValues(store.resources.get(id.toLowerCase()).properties.value, values[1]);
    const dataPlane = { id: 'https://gs-write-only.vault.azure.net/secrets/probe/version', value: values[1] };
    compareValues(JSON.parse(JSON.stringify(dataPlane, armResponseReplacer)).value, values[1]);
  } finally { server.closeAllConnections(); await new Promise(done => server.close(done)); }
});

// One row for each type whose caller-supplied values Azure does not return: how to write it and which values to look for.
const location = 'westus2', loc = { location };
const subscription = '/subscriptions/00000000-0000-0000-0000-000000000000', group = `${subscription}/resourceGroups/gs-write-only`;
const provider = (namespace, path) => `${group}/providers/${namespace}/${path}`;
const workflowSchema = 'https://schema.management.azure.com/providers/Microsoft.Logic/schemas/2016-06-01/workflowdefinition.json#';

function rows(secret) {
  const password = () => `Aa1!${secret()}`;
  const destination = () => ({ endpointType: 'WebHook', properties: { endpointUrl: `https://hooks.example.com/api?code=${secret()}`,
    deliveryAttributeMappings: [{ name: 'key', type: 'Static', properties: { value: secret(), isSecret: true } },
      { name: 'plain', type: 'Static', properties: { value: 'shown', isSecret: false } }] } });
  const connection = () => `Endpoint=sb://bus.example.com/;SharedAccessKeyName=send;SharedAccessKey=${secret()};EntityPath=hub`;
  return [
    ['Microsoft.Synapse/workspaces', 'ws-write-only', '2021-06-01', { ...loc, identity: { type: 'SystemAssigned' }, properties: {
      defaultDataLakeStorage: { accountUrl: 'https://lake.dfs.core.windows.net', filesystem: 'data' },
      sqlAdministratorLogin: 'pilot', sqlAdministratorLoginPassword: password() } }],
    ['Microsoft.Sql/servers', 'sql-write-only', '2023-08-01', { ...loc, properties: { administratorLogin: 'pilot', administratorLoginPassword: password() } }],
    ['Microsoft.KeyVault/vaults', 'kv-write-only-rows', '2023-07-01', { ...loc, properties: {
      tenantId: '00000000-0000-0000-0000-000000000000', sku: { family: 'A', name: 'standard' }, enableRbacAuthorization: true } }],
    ['Microsoft.KeyVault/vaults/secrets', 'kv-write-only-rows/probe', '2023-07-01', { properties: { value: secret() } }],
    ['Microsoft.App/managedEnvironments', 'env-write-only', '2024-03-01', { ...loc, properties: {
      appLogsConfiguration: { destination: 'log-analytics', logAnalyticsConfiguration: { customerId: 'workspace', sharedKey: secret() } },
      daprAIInstrumentationKey: secret(), daprAIConnectionString: secret(),
      customDomainConfiguration: { dnsSuffix: 'apps.example.com', certificateValue: secret(), certificatePassword: secret() } } }],
    ['Microsoft.Cache/redis', 'redis-write-only', '2024-11-01', { ...loc, properties: { sku: { name: 'Premium', family: 'P', capacity: 1 },
      redisConfiguration: { 'rdb-storage-connection-string': secret(), 'aof-storage-connection-string-0': secret() } } }],
    ['Microsoft.Devices/IotHubs', 'hub-write-only', '2023-06-30', { ...loc, sku: { name: 'S1', capacity: 1 }, properties: {
      routing: { endpoints: { eventHubs: [{ name: 'events', connectionString: connection() }] } },
      storageEndpoints: { $default: { connectionString: `AccountName=files;AccountKey=${secret()}`, containerName: 'files' } } } }],
    ['Microsoft.ServiceBus/namespaces', 'bus-write-only', '2022-10-01-preview', { ...loc, sku: { name: 'Standard' }, properties: {} }],
    ['Microsoft.ServiceBus/namespaces/AuthorizationRules', 'bus-write-only/listen', '2022-10-01-preview',
      { properties: { rights: ['Listen'], primaryKey: secret(), secondaryKey: secret() } }],
    ['Microsoft.EventHub/namespaces', 'hubs-write-only', '2024-01-01', { ...loc, sku: { name: 'Standard' }, properties: {} }],
    ['Microsoft.EventHub/namespaces/authorizationRules', 'hubs-write-only/listen', '2024-01-01',
      { properties: { rights: ['Listen'], primaryKey: secret(), secondaryKey: secret() } }],
    ['Microsoft.EventGrid/topics', 'topic-write-only', '2022-06-15', { ...loc, properties: {} }],
    ['Microsoft.EventGrid/eventSubscriptions', 'hook', '2022-06-15', { properties: { destination: destination() } },
      provider('Microsoft.EventGrid', 'topics/topic-write-only/providers/Microsoft.EventGrid/eventSubscriptions/hook')],
    ['Microsoft.Logic/workflows', 'flow-write-only', '2019-05-01', { ...loc, properties: {
      definition: { $schema: workflowSchema, contentVersion: '1.0.0.0', triggers: {}, actions: {},
        parameters: { password: { type: 'SecureString' }, settings: { type: 'secureObject' }, region: { type: 'String' } } },
      parameters: { password: { value: secret() }, settings: { value: { key: secret() } }, region: { value: 'shown' } } } }],
    ['Microsoft.ApiManagement/service', 'apim-write-only', '2022-08-01', { ...loc, sku: { name: 'Developer', capacity: 1 },
      properties: { publisherName: 'pilot', publisherEmail: 'pilot@example.com' } }],
    ['Microsoft.ApiManagement/service/subscriptions', 'apim-write-only/client', '2022-08-01',
      { properties: { scope: '/apis', displayName: 'client', primaryKey: secret(), secondaryKey: secret() } }],
    ['Microsoft.ApiManagement/service/loggers', 'apim-write-only/insights', '2022-08-01',
      { properties: { loggerType: 'applicationInsights', credentials: { instrumentationKey: secret() } } }],
    ['Microsoft.ApiManagement/service/loggers', 'apim-write-only/events', '2022-08-01',
      { properties: { loggerType: 'azureEventHub', credentials: { name: 'hub', connectionString: connection() } } }],
    ['Microsoft.ApiManagement/service/caches', 'apim-write-only/default', '2022-08-01',
      { properties: { connectionString: secret(), useFromLocation: 'default' } }],
    ['Microsoft.DataFactory/factories', 'adf-write-only', '2018-06-01', { ...loc, properties: {} }],
    ['Microsoft.DataFactory/factories/linkedservices', 'adf-write-only/web', '2018-06-01', { properties: { type: 'HttpServer', typeProperties: {
      url: 'https://files.example.com', authenticationType: 'Basic', userName: 'pilot', password: { type: 'SecureString', value: secret() } } } }],
    ['Microsoft.Web/serverfarms', 'plan-write-only', '2023-12-01', { ...loc, sku: { name: 'B1' }, properties: {} }],
    ['Microsoft.Web/sites', 'site-write-only', '2023-12-01', { ...loc, properties: {
      serverFarmId: provider('Microsoft.Web', 'serverfarms/plan-write-only'), siteConfig: {
        appSettings: [{ name: 'KEY', value: secret() }], connectionStrings: [{ name: 'db', type: 'Custom', connectionString: secret() }],
        azureStorageAccounts: { files: { type: 'AzureFiles', accountName: 'files', shareName: 'files', mountPath: '/files', accessKey: secret() } } } } }],
  ];
}

const resourceId = (type, name, given) => {
  if (given) return given;
  const [namespace, ...types] = type.split('/'), names = name.split('/');
  return provider(namespace, types.map((part, index) => `${part}/${names[index]}`).join('/'));
};

// Where a row's body holds the values that it supplies.
const supplied = (value, path = []) => typeof value === 'string' ? (/gs-[0-9a-f]{8}-/.test(value) ? [[path, value]] : [])
  : Object.entries(value ?? {}).flatMap(([key, item]) => supplied(item, [...path, key]));
const at = (value, path) => path.reduce((node, key) => node?.[key], value);

test('caller-supplied secrets are left out of reads, references and deployments and stay stored', async t => {
  const secrets = [], secret = () => { const value = `gs-${randomUUID()}`; secrets.push(value); return value; };
  const store = new ResourceStore(), server = createArmServer({ store }), activity = new Date(Date.now() - 60_000).toISOString();
  const logged = [];
  for (const method of ['log', 'info', 'warn', 'error']) t.mock.method(console, method, (...args) => logged.push(args.join(' ')));
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const hidden = (text, where) => {
    const index = secrets.findIndex(value => text.includes(value));
    assert.equal(index, -1, `${where} disclosed value ${index}`);
  };
  async function call(method, path, body, where = `${method} ${path}`) {
    const response = await fetch(origin + path, { method, headers: { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}) });
    const text = await response.text();
    hidden(text + JSON.stringify([...response.headers]), where);
    assert.ok(response.status < 300, `${where}: ${response.status}`);
    return text ? JSON.parse(text) : null;
  }
  let checked = 0;
  try {
    await call('PUT', `${group}?api-version=2022-09-01`, loc);
    for (const [index, [type, name, api, body, given]] of rows(secret).entries()) {
      const id = resourceId(type, name, given), path = `${id}?api-version=${api}`, own = supplied(body.properties);
      await call('PUT', path, body);
      const read = await call('GET', path);
      const collection = id.slice(0, id.lastIndexOf('/'));
      // A subscription of a topic has no list of its own locally.
      if (!given) await call('GET', `${collection}?api-version=${api}`);
      if (type.split('/').length === 2) await call('GET', `${subscription}/providers/${type}?api-version=${api}`);
      await call('GET', `${group}/resources?api-version=2021-04-01`);

      const deployment = `${group}/providers/Microsoft.Resources/deployments/row${index}`;
      const reference = mode => ({ type: 'object', value: `[reference('${id}', '${api}'${mode})]` });
      const template = { $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#', contentVersion: '1.0.0.0',
        resources: [], outputs: { properties: reference(''), full: reference(", 'Full'") } };
      await call('PUT', `${deployment}?api-version=2022-09-01`, { properties: { mode: 'Incremental', template } });
      await call('GET', `${deployment}?api-version=2022-09-01`);
      await call('GET', `${deployment}/operations?api-version=2022-09-01`);

      // A write of what was read keeps what the read left out.
      await call('PUT', path, read, `write back of ${type}`);
      await call('GET', path);
      const kept = store.resources.get(id.toLowerCase()).properties;
      for (const [where, value] of own) compareValues(at(kept, where), value, `${type} lost ${where.join('.')} after a write of its read`);
      checked += own.length;
    }
    assert.equal(checked, secrets.length, 'a supplied value was not looked for after its write');
    await call('GET', `${subscription}/providers/Microsoft.Insights/eventtypes/management/values?api-version=2015-04-01&$filter=${encodeURIComponent(`eventTimestamp ge '${activity}'`)}`);
    // The portal needs no token.
    for (const resource of store.resources.values()) hidden(JSON.stringify(portalResource({ store, id: resource.id }).resource), `portal ${resource.type}`);
    hidden(logged.join('\n'), 'terminal log');
  } finally { server.closeAllConnections(); await new Promise(done => server.close(done)); }
});

test('Synapse management keeps passwords internal and supports workspace firewall rules', async () => {
  const password = `Aa1!${randomUUID()}`;
  const deployment = `${group}/providers/Microsoft.Resources/deployments/synapse`;
  const [type, name, apiVersion, body] = rows(() => password)[0];
  return serve(async ({ store, call: request }) => {
    async function call(method, path, sent, status) {
      const response = await request(method, path, sent);
      assert.ok(!response.text.includes(password), `${method} ${path}`);
      assert.equal(response.status, status, `${method} ${path}`);
      return response.body;
    }
    const properties = { mode: 'Incremental', template: { $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#',
      contentVersion: '1.0.0.0', parameters: { password: { type: 'securestring' } },
      resources: [{ type, apiVersion, name, ...body, properties: { ...body.properties, sqlAdministratorLoginPassword: "[parameters('password')]" } }] },
    parameters: { password: { value: password } } };
    await call('POST', `${deployment}/validate?api-version=2022-09-01`, { properties }, 200);
    await call('PUT', `${deployment}?api-version=2022-09-01`, { properties }, 201);
    await call('GET', `${deployment}?api-version=2022-09-01`, undefined, 200);
    await call('GET', `${deployment}/operations?api-version=2022-09-01`, undefined, 200);
    const workspace = provider('Microsoft.Synapse', `workspaces/${name}`);
    const rules = workspace + '/firewallRules', rule = rules + '/local';
    await call('GET', `${workspace}?api-version=${apiVersion}`, undefined, 200);
    await call('GET', `${provider('Microsoft.Synapse', 'workspaces')}?api-version=${apiVersion}`, undefined, 200);
    await call('GET', '/_globalstack/state', undefined, 200);
    await call('PUT', `${rule}?api-version=${apiVersion}`, { properties: {
      startIpAddress: '127.0.0.2', endIpAddress: '127.0.0.1' } }, 400);
    await call('GET', `${workspace}/unknown/child?api-version=${apiVersion}`, undefined, 501);
    const firewall = { startIpAddress: '127.0.0.1', endIpAddress: '127.0.0.1' };
    const firewallDeployment = { mode: 'Incremental', template: { ...properties.template, parameters: {},
      resources: [{ type: type + '/firewallRules', apiVersion, name: name + '/local', properties: firewall }] } };
    const deployed = await call('PUT', `${deployment}-firewall?api-version=2022-09-01`, { properties: firewallDeployment }, 201);
    assert.equal(deployed.properties.provisioningState, 'Succeeded');
    const read = await call('GET', `${rule}?api-version=${apiVersion}`, undefined, 200);
    assert.equal(read.properties.startIpAddress, firewall.startIpAddress);
    assert.equal(read.properties.endIpAddress, firewall.endIpAddress);
    const listed = await call('GET', `${rules}?api-version=${apiVersion}`, undefined, 200);
    assert.deepEqual(listed.value.map(item => item.id), [read.id]);
    await call('DELETE', `${rule}?api-version=${apiVersion}`, undefined, 200);
    assert.deepEqual((await call('GET', `${rules}?api-version=${apiVersion}`, undefined, 200)).value, []);
    compareValues(store.resources.get(provider('Microsoft.Synapse', `workspaces/${name}`).toLowerCase()).properties.sqlAdministratorLoginPassword, password);
    await call('PUT', `${workspace}?api-version=${apiVersion}`, body, 200);
    await call('PUT', `${workspace}?api-version=${apiVersion}`,
      { ...body, properties: { ...body.properties, publicNetworkAccess: 'Sometimes' } }, 400);
  });
});

test('a new value replaces one that a read left out, and a removed one stays removed', () => {
  const type = 'Microsoft.Logic/workflows';
  const workflow = values => ({ properties: { parameters: Object.fromEntries(Object.entries(values).map(([name, value]) => [name, { type: 'SecureObject', value }])) } });
  const stored = workflow({ list: ['old'], object: { old: 1 }, dropped: { old: 1 } }).properties;
  const sent = workflow({ list: ['new'], object: { new: 2 } });
  compareValues(withStoredWriteOnly(type, sent, { properties: stored }), { body: sent });
  const hook = 'Microsoft.EventGrid/eventSubscriptions', address = endpoint => ({ destination: { endpointType: 'WebHook', properties: endpoint } });
  const held = { properties: address({ endpointUrl: 'https://one.example.com/api?code=held' }) };
  const moved = { properties: address({ endpointBaseUrl: 'https://two.example.com/api' }) };
  compareValues(withStoredWriteOnly(hook, moved, held), { refused: 'properties.destination.properties.endpointUrl' });
});

// For each secret: what a write may change so that it no longer belongs where it was, and an object that holds it.
function targetCases() {
  const value = () => `gs-${randomUUID()}`, connection = key => `Endpoint=sb://one.example.com/;SharedAccessKey=${key};EntityPath=hub`;
  const hook = name => ({ [name]: { endpointType: 'WebHook', properties: { endpointUrl: `https://one.example.com/api?code=${value()}`,
    deliveryAttributeMappings: [{ name: 'key', type: 'Static', properties: { value: value(), isSecret: true } }] } } });
  const move = (path, next = 'moved') => properties => { at(properties, path.slice(0, -1))[path.at(-1)] = next; };
  const plain = (types, ...names) => ({ types, properties: Object.fromEntries(names.map(name => [name, value()])), secrets: names.map(name => [name]) });
  const sql = ['servers', 'servers/databases'].flatMap(parent => ['auditingsettings', 'extendedauditingsettings'].map(name => `microsoft.sql/${parent}/${name}`));
  const rules = ['servicebus/namespaces', 'servicebus/namespaces/queues', 'servicebus/namespaces/topics', 'eventhub/namespaces', 'eventhub/namespaces/eventhubs']
    .map(parent => `microsoft.${parent}/authorizationrules`);
  const endpoint = (kind, item, secrets, target) => ({ types: ['microsoft.devices/iothubs'], properties: { routing: { endpoints: { [kind]: [{ name: 'one', ...item }] } } },
    secrets: secrets.map(name => ['routing', 'endpoints', kind, '0', name]), moves: [move(['routing', 'endpoints', kind, '0', target])], holder: ['routing', 'endpoints', kind, '0'] });
  const env = (secretPath, beside) => {
    const properties = {};
    for (const [path, item] of [[secretPath, value()], ...(beside ? [[beside, 'first']] : [])]) {
      path.slice(0, -1).reduce((node, key) => node[key] ??= {}, properties)[path.at(-1)] = item;
    }
    return { types: ['microsoft.app/managedenvironments'], properties, secrets: [secretPath], moves: beside ? [move(beside)] : [],
      holder: secretPath.length > 1 ? secretPath.slice(0, -1) : null };
  };
  const logger = (name, item) => ({ types: ['microsoft.apimanagement/service/loggers'], properties: { loggerType: 'azureEventHub', resourceId: '/one',
    credentials: { name: 'hub', [name]: item } }, secrets: [['credentials', name]], moves: [move(['resourceId']), move(['credentials', 'endpointAddress'])], holder: ['credentials'] });
  const webhook = name => {
    const base = name === 'destination' ? [name] : [name, 'destination'];
    const elsewhere = properties => { const target = at(properties, [...base, 'properties']); delete target.endpointUrl; target.endpointBaseUrl = 'https://two.example.com/api'; };
    return { types: ['microsoft.eventgrid/eventsubscriptions', 'microsoft.eventgrid/systemtopics/eventsubscriptions'],
      properties: name === 'destination' ? hook(name) : { [name]: hook('destination') },
      secrets: [[...base, 'properties', 'endpointUrl'], [...base, 'properties', 'deliveryAttributeMappings', '0', 'properties', 'value']],
      moves: [elsewhere], holder: base, required: `properties.${base.join('.')}.properties.endpointUrl` };
  };
  return [
    plain(['microsoft.dbforpostgresql/flexibleservers', 'microsoft.dbformysql/flexibleservers', 'microsoft.sql/servers'], 'administratorLoginPassword'),
    plain(['microsoft.synapse/workspaces'], 'sqlAdministratorLoginPassword'),
    plain(['microsoft.keyvault/vaults/secrets'], 'value'),
    plain(['microsoft.cache/redis'], 'accessKeys'),
    { types: ['microsoft.cache/redis'], properties: { redisConfiguration: { 'storage-subscription-id': 'one',
      'rdb-storage-connection-string': value(), 'aof-storage-connection-string-0': value() } },
    secrets: [['redisConfiguration', 'rdb-storage-connection-string'], ['redisConfiguration', 'aof-storage-connection-string-0']],
    moves: [move(['redisConfiguration', 'storage-subscription-id'])], holder: ['redisConfiguration'] },
    plain(['microsoft.apimanagement/service/subscriptions', ...rules], 'primaryKey', 'secondaryKey'),
    ...['storageEndpoint', 'storageAccountSubscriptionId'].map(target => ({ types: sql, properties: { [target]: 'first', storageAccountAccessKey: value() },
      secrets: [['storageAccountAccessKey']], moves: [move([target])] })),
    env(['appLogsConfiguration', 'logAnalyticsConfiguration', 'sharedKey'], ['appLogsConfiguration', 'logAnalyticsConfiguration', 'customerId']),
    env(['appInsightsConfiguration', 'connectionString']), env(['daprAIInstrumentationKey']), env(['daprAIConnectionString']),
    env(['customDomainConfiguration', 'certificateValue'], ['customDomainConfiguration', 'dnsSuffix']),
    env(['customDomainConfiguration', 'certificatePassword'], ['customDomainConfiguration', 'dnsSuffix']),
    env(['openTelemetryConfiguration', 'destinationsConfiguration', 'dataDogConfiguration', 'key'],
      ['openTelemetryConfiguration', 'destinationsConfiguration', 'dataDogConfiguration', 'site']),
    logger('instrumentationKey', value()), logger('connectionString', connection(value())),
    { types: ['microsoft.apimanagement/service/caches'], properties: { connectionString: value(), useFromLocation: 'default' },
      secrets: [['connectionString']], moves: [move(['useFromLocation']), move(['resourceId'])] },
    { types: ['microsoft.devices/iothubs'], properties: { storageEndpoints: { $default: { containerName: 'one', connectionString: `AccountName=one;AccountKey=${value()}` } } },
      secrets: [['storageEndpoints', '$default', 'connectionString']], moves: [move(['storageEndpoints', '$default', 'containerName'])], holder: ['storageEndpoints', '$default'] },
    ...['serviceBusQueues', 'serviceBusTopics', 'eventHubs'].map(kind => endpoint(kind, { connectionString: connection(value()), primaryKey: value(), secondaryKey: value(),
      entityPath: 'hub' }, ['connectionString', 'primaryKey', 'secondaryKey'], 'entityPath')),
    ...['storageContainers', 'cosmosDBSqlContainers', 'cosmosDBSqlCollections'].map(kind => endpoint(kind, { connectionString: connection(value()), primaryKey: value(),
      secondaryKey: value(), endpointUri: 'https://one.example.com' }, ['connectionString', 'primaryKey', 'secondaryKey'], 'endpointUri')),
    webhook('destination'), webhook('deliveryWithResourceIdentity'),
    ...[['SecureString', value()], ['SecureObject', { secret: value() }]].map(([type, credential]) => ({
      types: ['microsoft.logic/workflows'], properties: { definition: { parameters: { key: { type } }, actions: {} }, parameters: { key: { value: credential } } },
      secrets: [['parameters', 'key', 'value']], moves: [move(['definition', 'actions'], { send: {} })], holder: ['parameters', 'key'],
      required: 'properties.parameters.key.value',
    })),
    { types: ['microsoft.datafactory/factories/linkedservices'], properties: { type: 'HttpServer', typeProperties: { url: 'https://one.example.com',
      password: { type: 'SecureString', value: value() } } }, secrets: [['typeProperties', 'password', 'value']],
    moves: [move(['typeProperties', 'url']), move(['type'])], holder: ['typeProperties', 'password'] },
    { types: ['microsoft.datafactory/factories/linkedservices'], properties: { type: 'HttpServer',
      connectVia: { referenceName: 'runtime', parameters: { password: { type: 'SecureString', value: value() } } } },
      secrets: [['connectVia', 'parameters', 'password', 'value']], moves: [move(['connectVia', 'referenceName'])],
      holder: ['connectVia', 'parameters', 'password'] },
    { types: ['microsoft.web/sites', 'microsoft.web/sites/slots'], properties: { siteConfig: { azureStorageAccounts: {
      files: { type: 'AzureFiles', accountName: 'one', shareName: 'files', accessKey: value() } } } }, secrets: [['siteConfig', 'azureStorageAccounts', 'files', 'accessKey']],
    moves: ['accountName', 'shareName', 'type'].map(name => move(['siteConfig', 'azureStorageAccounts', 'files', name])),
    holder: ['siteConfig', 'azureStorageAccounts', 'files'] },
  ];
}

test('a stored secret is kept only while what it belongs to stays the same', () => {
  const covered = new Set();
  for (const { types, properties, secrets, moves = [], holder, required } of targetCases()) {
    for (const type of types) {
      const stored = { id: '/subscriptions/test/providers/x/y/z', type, properties };
      const read = JSON.parse(JSON.stringify(stored, armResponseReplacer)).properties;
      const write = change => {
        const sent = structuredClone(read);
        change?.(sent);
        const result = withStoredWriteOnly(type, { properties: sent }, stored);
        // The store keeps a top level name that a write leaves out.
        return { refused: result.refused, merged: { ...properties, ...result.body?.properties } };
      };
      for (const path of secrets) {
        const original = at(properties, path), shown = at(read, path), where = `${type} ${path.join('.')}`;
        const drop = (sent, which = path) => { const parent = at(sent, which.slice(0, -1)); if (parent) delete parent[which.at(-1)]; };
        const dropAll = sent => { for (const which of secrets) drop(sent, which); };
        const fieldName = path.filter(part => !/^\d+$/.test(part)).join('.');
        covered.add(`${type} ${fieldName}`);
        compareValues(at(write().merged, path), original, `${where}: a write of the read`);
        const structured = typeof original === 'object';
        const replacement = structured ? { rotated: true } : 'replacement';
        for (const [label, value] of Object.entries({ absent: undefined, null: null, mask: shown,
          boolean: false, number: 0, array: [], object: {}, empty: '', replacement })) {
          for (const change of [undefined, ...moves]) {
            const result = write(sent => {
              change?.(sent);
              for (const sibling of secrets.filter(which => which !== path)) {
                const parent = at(sent, sibling.slice(0, -1)), field = sibling.at(-1);
                parent[field] = change && field === 'endpointUrl' ? parent.endpointBaseUrl : at(properties, sibling);
              }
              const parent = at(sent, path.slice(0, -1));
              if (value === undefined) drop(sent);
              else parent[path.at(-1)] = value;
            });
            const omitted = value == null || label === 'mask';
            const context = `${where}: ${label}, ${change ? 'changed' : 'same'} destination`;
            const valid = structured ? value !== null && typeof value === 'object' : typeof value === 'string';
            if (omitted ? change : !valid) {
              assert.equal(result.refused, `properties.${fieldName}`, context);
              compareValues(result.merged, properties, context);
            } else {
              assert.equal(result.refused, undefined, context);
              compareValues(at(result.merged, path), omitted ? original : value, context);
            }
          }
        }
        for (const change of moves) {
          const moved = write(sent => { change(sent); dropAll(sent); });
          assert.ok(moved.refused?.startsWith('properties.'), `${where}: moved without a secret`);
          if (required) assert.equal(moved.refused, required, where);
          compareValues(moved.merged, properties, `${where}: refused move leaves storage unchanged`);
        }
        const field = path.at(-1);
        if (type === 'microsoft.devices/iothubs' && path[0] === 'routing' && field === 'connectionString') {
          const rotated = shown.replace('SharedAccessKey=****', 'SharedAccessKey=replacement');
          const { merged } = write(sent => { at(sent, path.slice(0, -1))[field] = rotated; });
          compareValues(at(merged, path), rotated, `${where}: a new value`);
          for (const sibling of secrets.filter(which => which !== path)) {
            compareValues(at(merged, sibling), at(properties, sibling), `${where}: sibling key retained`);
          }
        }
        if (holder) {
          const removed = write(sent => {
            const parent = at(sent, holder.slice(0, -1)), key = holder.at(-1);
            if (holder.length === 1 || type === 'microsoft.datafactory/factories/linkedservices') parent[key] = null;
            else delete parent[key];
            if (type === 'microsoft.logic/workflows') delete sent.definition.parameters[key];
          });
          assert.equal(removed.refused, undefined, `${where}: removal refused`);
          assert.ok(!(typeof original === 'object' ? JSON.stringify(removed.merged).includes(JSON.stringify(original)) : JSON.stringify(removed.merged).includes(original)), `${where}: kept after its object was removed`);
        }
      }
    }
  }
  for (const [type, entries] of writeOnlyProperties) {
    for (const entry of entries) {
      const properties = sampleOf([entry]);
      const read = probe(type, properties);
      const hidden = differences(properties, read);
      assert.ok(hidden.length, `${type} ${entry.path}: no projected fields`);
      for (const path of hidden) {
        const field = path.filter(part => !/^\d+$/.test(part)).join('.');
        assert.ok(covered.has(`${type} ${field}`), `${type} ${field}: no write cases`);
      }
    }
  }
});

test('names of a long list are read once, and a name that two entries share keeps nothing', () => {
  const type = 'Microsoft.Devices/IotHubs';
  let reads = 0;
  const list = names => names.map(name => ({ get name() { reads += 1; return name; }, primaryKey: `key-${name}` }));
  const names = Array.from({ length: 2000 }, (_, index) => `hub${index}`);
  const stored = { properties: { routing: { endpoints: { eventHubs: list(names) } } } };
  const sent = { properties: { routing: { endpoints: { eventHubs: names.toReversed().map(name => ({ name })) } } } };
  const written = withStoredWriteOnly(type, sent, stored).body.properties.routing.endpoints.eventHubs;
  compareValues(written.map(item => item.primaryKey), names.toReversed().map(name => `key-${name}`));
  assert.ok(reads <= names.length * 10, `${reads} name reads`);
  const twice = { properties: { routing: { endpoints: { eventHubs: list(['same', 'same']) } } } };
  const again = { properties: { routing: { endpoints: { eventHubs: [{ name: 'same' }] } } } };
  compareValues(withStoredWriteOnly(type, again, twice).body, again);
});

async function serve(run) {
  const store = new ResourceStore(), handle = createArmRequestHandler({ store });
  const call = async (method, path, body) => {
    const req = Object.assign(Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []), {
      method, url: path, headers: { host: 'localhost', authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' },
    });
    const result = {};
    await handle(req, { req, setHeader() {}, writeHead(status) { result.status = status; },
      end(text) { Object.assign(result, { text: text ?? '', body: text ? JSON.parse(text) : null }); } });
    return result;
  };
  assert.equal((await call('PUT', `${group}?api-version=2022-09-01`, loc)).status, 201);
  await run({ store, call, properties: id => store.resources.get(id.toLowerCase())?.properties });
}

test('a mask is never stored by a request or a template', () => serve(async ({ call, properties }) => {
  const key = `gs-${randomUUID()}`, hub = provider('Microsoft.Devices', 'IotHubs/masked'), path = `${hub}?api-version=2023-06-30`;
  const connectionString = `Endpoint=sb://bus.example.com/;SharedAccessKeyName=send;SharedAccessKey=${key};EntityPath=hub`;
  const body = { ...loc, sku: { name: 'S1', capacity: 1 }, properties: { routing: { endpoints: { eventHubs: [{ name: 'events', connectionString }] } } } };
  assert.equal((await call('PUT', path, body)).status < 300, true);
  const read = (await call('GET', path)).body, [endpoint] = read.properties.routing.endpoints.eventHubs;
  endpoint.connectionString = endpoint.connectionString.replace('EntityPath=hub', 'EntityPath=other');
  const deployment = `${group}/providers/Microsoft.Resources/deployments/masked?api-version=2022-09-01`;
  const template = resource => ({ properties: { mode: 'Incremental', template: { contentVersion: '1.0.0.0', resources: [resource],
    $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#' } } });
  const resource = (name, sent) => ({ type: 'Microsoft.Devices/IotHubs', apiVersion: '2023-06-30', name, ...loc, sku: body.sku, properties: sent.properties });
  for (const [where, method, url, sent] of [['a changed target', 'PUT', path, read], ['a new resource', 'PUT', path.replace('/masked?', '/fresh?'), read],
    ['a template', 'PUT', deployment, template(resource('masked', read))]]) {
    let refused = await call(method, url, sent);
    // A deployment reports its failure when it is read.
    if (url === deployment) refused = await call('GET', url);
    else assert.equal(refused.status, 400, `${where}: ${refused.status}`);
    assert.ok(refused.text.includes('properties.routing.endpoints.eventHubs.connectionString') && !refused.text.includes(key), `${where}`);
  }
  compareValues(properties(hub).routing.endpoints.eventHubs[0].connectionString, connectionString);
  assert.equal(properties(hub.replace('/masked', '/fresh')), undefined);

  const factory = provider('Microsoft.DataFactory', 'factories/masked-adf'), service = `${factory}/linkedservices/web`;
  await call('PUT', `${factory}?api-version=2018-06-01`, { ...loc, properties: {} });
  const secure = await call('PUT', `${service}?api-version=2018-06-01`, { properties: { type: 'HttpServer',
    typeProperties: { url: 'https://files.example.com', password: { type: 'SecureString', value: '**********' } } } });
  assert.equal(secure.status, 400);
  assert.equal(properties(service), undefined);
}));

test('IoT route key rotation keeps sibling keys for the same connection destination', () => serve(async ({ call, properties }) => {
  const hub = provider('Microsoft.Devices', 'IotHubs/route-rotation'), path = hub + '?api-version=2023-06-30';
  const endpoint = body => body.routing.endpoints.eventHubs[0];
  const read = async () => (await call('GET', path)).body;
  const item = { name: 'events', primaryKey: 'fixture-primary', secondaryKey: 'fixture-secondary',
    connectionString: 'Endpoint=sb://bus.example.com/;SharedAccessKeyName=send;SharedAccessKey=fixture-first;EntityPath=hub' };
  const body = { ...loc, sku: { name: 'S1', capacity: 1 }, properties: { routing: { endpoints: { eventHubs: [item] } } } };
  assert.ok((await call('PUT', path, body)).status < 300);
  const rotated = await read();
  endpoint(rotated.properties).connectionString = endpoint(rotated.properties).connectionString.replace('****', 'fixture-second');
  const answer = await call('PUT', path, rotated);
  assert.equal(answer.status, 200);
  for (const key of ['primaryKey', 'secondaryKey']) {
    compareValues(endpoint(properties(hub))[key], item[key]);
    assert.equal(Object.hasOwn(endpoint(answer.body.properties), key), false);
  }
  assert.ok(!answer.text.includes('fixture-second'));
  for (const [from, to] of [['bus.example.com', 'other.example.com'], ['EntityPath=hub', 'EntityPath=other'], ['KeyName=send', 'KeyName=other']]) {
    const before = structuredClone(properties(hub));
    const moved = await read(), sent = endpoint(moved.properties);
    sent.connectionString = sent.connectionString.replace(from, to).replace('****', 'fixture-moved');
    assert.equal((await call('PUT', path, moved)).status, 400);
    compareValues(properties(hub), before);
    Object.assign(sent, { primaryKey: 'fixture-new-primary', secondaryKey: 'fixture-new-secondary' });
    const replaced = await call('PUT', path, moved);
    assert.equal(replaced.status, 200);
    compareValues(endpoint(properties(hub)), sent);
  }
}));

test('a site and its storage mount list show the same mounts', () => serve(async ({ call, properties }) => {
  const key = `gs-${randomUUID()}`, plan = provider('Microsoft.Web', 'serverfarms/mounts'), site = provider('Microsoft.Web', 'sites/mounts');
  const version = 'api-version=2023-12-01', mount = { type: 'AzureFiles', accountName: 'files', shareName: 'files', mountPath: '/files', accessKey: key };
  await call('PUT', `${plan}?${version}`, { ...loc, sku: { name: 'S1' }, properties: {} });
  for (const target of [site, `${site}/slots/next`]) {
    await call('PUT', `${target}?${version}`, { ...loc, properties: { serverFarmId: plan, siteConfig: { azureStorageAccounts: { files: mount } } } });
    const config = `${target}/config/azurestorageaccounts`, list = async () => (await call('POST', `${config}/list?${version}`)).body.properties;
    const stored = () => properties(target).siteConfig.azureStorageAccounts;
    compareValues(await list(), { files: mount }, `${target}: inline mounts`);
    const { accessKey: _key, ...without } = mount;
    const kept = await call('PUT', `${config}?${version}`, { properties: { files: without, more: { ...without, mountPath: '/more' } } });
    assert.equal(kept.status, 200);
    assert.ok(!kept.text.includes(key), `${target}: the answer adds a key`);
    compareValues([stored().files.accessKey, stored().more.accessKey], [key, undefined], `${target}: same target keeps`);
    compareValues(await list(), stored());
    for (const [url, wrap] of [
      [target, files => ({ serverFarmId: plan, siteConfig: { azureStorageAccounts: { files } } })],
      [config, files => ({ files })],
      [`${target}/config/web`, files => ({ azureStorageAccounts: { files } })],
    ]) {
      const before = structuredClone(await list());
      for (const field of ['accountName', 'shareName']) {
        const refused = await call('PUT', `${url}?${version}`, { ...loc, properties: wrap({ ...without, [field]: 'other' }) });
        assert.equal(refused.status, 400, url);
        assert.ok(refused.body.error.message.includes('properties.siteConfig.azureStorageAccounts.files.accessKey'));
        assert.ok(!refused.text.includes(key));
        compareValues(await list(), before);
      }
      const files = { ...mount, shareName: 'other', accessKey: key + 'rotated' };
      const replaced = await call('PUT', `${url}?${version}`, { ...loc, properties: wrap(files) });
      assert.equal(replaced.status, 200, url);
      assert.ok(!replaced.text.includes(key));
      assert.ok(!(await call('GET', `${url}?${version}`)).text.includes(key));
      compareValues((await list()).files, files);
      assert.equal((await call('PUT', `${config}?${version}`, { properties: { files: mount } })).status, 200);
    }
    const removed = await call('PUT', `${config}?${version}`, { properties: {} });
    assert.equal(removed.status, 200);
    compareValues(await list(), {});
  }
  const deployment = `${group}/providers/Microsoft.Resources/deployments/mounts?api-version=2022-09-01`;
  const deployed = await call('PUT', deployment, { properties: { mode: 'Incremental', template: { contentVersion: '1.0.0.0',
    $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#',
    resources: [{ type: 'Microsoft.Web/sites/config', apiVersion: '2023-12-01', name: 'mounts/azurestorageaccounts', properties: { files: mount } }] } } });
  assert.ok(deployed.status < 300 && !deployed.text.includes(key));
  compareValues(properties(site).siteConfig.azureStorageAccounts, { files: mount });
}));

const deploymentOf = (call, name, resource) => {
  const id = `${group}/providers/Microsoft.Resources/deployments/${name}?api-version=2022-09-01`;
  return async () => {
    await call('PUT', id, { properties: { mode: 'Incremental', template: { contentVersion: '1.0.0.0', resources: [resource],
      $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#' } } });
    assert.equal((await call('GET', id)).body.properties.provisioningState, 'Succeeded', name);
  };
};

test('deployment policy checks retained mount keys on sites and slots at the write', () => serve(async ({ call, properties }) => {
  const plan = provider('Microsoft.Web', 'serverfarms/policy-mounts'), site = provider('Microsoft.Web', 'sites/policy-mounts');
  const apiVersion = '2023-12-01', api = '?api-version=' + apiVersion;
  const key = 'fixture-site-key', slotKey = 'fixture-slot-key';
  const mount = { type: 'AzureFiles', accountName: 'files', shareName: 'files' };
  const config = files => ({ azureStorageAccounts: { files } });
  const siteBody = files => ({ ...loc, properties: { serverFarmId: plan, siteConfig: config(files) } });
  const slot = site + '/slots/staging', unmounted = provider('Microsoft.Web', 'sites/unmounted');
  assert.ok((await call('PUT', plan + api, { ...loc, sku: { name: 'S1', tier: 'Standard' }, properties: {} })).status < 300);
  assert.ok((await call('PUT', site + api, siteBody({ ...mount, accessKey: key }))).status < 300);
  assert.ok((await call('PUT', slot + api, siteBody({ ...mount, accessKey: slotKey }))).status < 300);
  assert.ok((await call('PUT', unmounted + api, { ...loc, properties: { serverFarmId: plan } })).status < 300);
  const auth = subscription + '/providers/Microsoft.Authorization/', policyApi = '?api-version=2023-04-01';
  const definition = auth + 'policyDefinitions/mount-key', type = 'Microsoft.Web/sites/config';
  const policyRule = { if: { allOf: [{ field: 'type', equals: type },
    { field: type + '/azureStorageAccounts.files.accessKey', exists: false }] }, then: { effect: 'deny' } };
  assert.equal((await call('PUT', definition + policyApi, { properties: { mode: 'All', policyRule } })).status, 201);
  assert.equal((await call('PUT', auth + 'policyAssignments/mount-key' + policyApi,
    { properties: { policyDefinitionId: definition } })).status, 201);

  const deploy = (name, resources) => call('PUT', group + '/providers/Microsoft.Resources/deployments/' + name + '?api-version=2022-09-01',
    { properties: { mode: 'Incremental', template: { contentVersion: '1.0.0.0',
      $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#', resources } } });
  const resource = (name, files, slot = false) => ({ type: slot ? 'Microsoft.Web/sites/slots/config' : type,
    apiVersion, name: name + '/web', properties: config(files) });
  const saved = target => properties(target).siteConfig.azureStorageAccounts.files;
  const checkHidden = response => assert.ok(!response.text.includes(key) && !response.text.includes(slotKey), 'A response contains a mount key.');
  for (const [target, name, accessKey] of [[site, 'policy-mounts', key], [slot, 'policy-mounts/staging', slotKey]]) {
    const direct = { ...mount, mountPath: '/direct' }, template = { ...mount, mountPath: '/template' };
    const updated = await call('PUT', target + '/config/web' + api, { properties: config(direct) });
    assert.equal(updated.status, 200);
    checkHidden(updated);
    compareValues(saved(target), { ...direct, accessKey });
    const deployed = await deploy(target === site ? 'site' : 'slot', [resource(name, template, target === slot)]);
    assert.equal(deployed.status, 201);
    assert.equal(deployed.body.properties.provisioningState, 'Succeeded');
    checkHidden(deployed);
    checkHidden(await call('GET', target + '/config/web' + api));
    compareValues(saved(target), { ...template, accessKey });
  }

  const marker = provider('Microsoft.Web', 'serverfarms/denied-mounts');
  const before = structuredClone(properties(site)), empty = structuredClone(properties(unmounted));
  const denied = await deploy('missing-key', [{ type: 'Microsoft.Web/serverfarms', apiVersion, name: 'denied-mounts',
    ...loc, sku: { name: 'S1', tier: 'Standard' }, properties: {} }, { ...resource('unmounted', mount), dependsOn: [marker] }]);
  assert.equal(denied.status, 201);
  const deploymentStatus = name => call('GET', group + '/providers/Microsoft.Resources/deployments/' + name + '?api-version=2022-09-01');
  const deniedStatus = await deploymentStatus('missing-key');
  assert.equal(deniedStatus.body.properties.provisioningState, 'Failed');
  assert.ok(deniedStatus.text.includes('RequestDisallowedByPolicy'));
  checkHidden(deniedStatus);
  // The missing key is denied at the resource write, after its dependency succeeds.
  assert.ok(properties(marker));
  compareValues(properties(unmounted), empty);
  const moved = await deploy('moved-mount', [resource('policy-mounts', { ...mount, shareName: 'other' })]);
  assert.equal(moved.status, 201);
  const movedStatus = await deploymentStatus('moved-mount');
  assert.equal(movedStatus.body.properties.provisioningState, 'Failed');
  assert.ok(movedStatus.text.includes('properties.siteConfig.azureStorageAccounts'));
  checkHidden(movedStatus);
  compareValues(properties(site), before);
}));

test('mount policy checks submitted names and preserves inherited credentials', async t => {
  const type = 'Microsoft.Web/sites/config', collection = type + '/azureStorageAccounts';
  const mountField = collection + '.files', keyField = mountField + '.accessKey', shareField = mountField + '.shareName';
  const key = 'fixture-original', replacement = 'fixture-replacement', policyKey = 'fixture-policy';
  const mount = { type: 'AzureFiles', accountName: 'files', shareName: 'first', mountPath: '/first' };
  const updated = { ...mount, mountPath: '/updated' };
  const set = (field, value) => ({ operation: 'addOrReplace', field, value });
  const remove = field => ({ operation: 'remove', field });
  const kept = { ...updated, accessKey: key }, inherited = { ...mount, accessKey: key };
  const supplied = { ...updated, accessKey: replacement };
  const refused = 'refused', early = 'early deny', atWrite = 'write deny';
  // Expected results for an omitted key, a supplied key, and an omitted or masked collection.
  const rows = [
    ['set key', set(keyField, policyKey), refused, { ...updated, accessKey: policyKey }, refused],
    ['remove key', remove(keyField), refused, updated, refused],
    ['change share', set(shareField, 'second'), refused, { ...supplied, shareName: 'second' }, refused],
    ['remove share', remove(shareField), refused, { type: mount.type, accountName: mount.accountName, mountPath: updated.mountPath, accessKey: replacement }, refused],
    ['same share', set(shareField, 'first'), kept, supplied, inherited],
    ['replace mount', set(mountField, updated), refused, updated, refused],
    ['remove mount', remove(mountField), refused, {}, refused],
    ['replace collection', set(collection, {}), refused, {}, refused],
    ['remove collection', remove(collection), refused, 'removed collection', refused],
    ['read key', { field: keyField, equals: key }, atWrite, supplied, atWrite],
    ['read destination', { field: shareField, equals: 'first' }, early, early, early],
    ['read mount key membership', { field: mountField, containsKey: 'accessKey' }, atWrite, early, atWrite],
    ['read inverse mount key membership', { field: mountField, notContainsKey: 'accessKey' }, kept, supplied, inherited],
    ['read submitted mount', { field: collection, containsKey: 'files' }, early, early, atWrite],
    ['read absent mount', { field: collection, notContainsKey: 'other' }, early, early, atWrite],
    ['read missing submitted mount', { field: collection, containsKey: 'other' }, kept, supplied, inherited],
    ['no policy', null, kept, supplied, inherited],
  ].flatMap(([name, policy, omitted, supplied, inherited]) => [
    [name, 'omitted key', policy, omitted],
    [name, 'supplied key', policy, supplied],
    [name, 'omitted collection', policy, inherited],
    [name, 'masked collection', policy, inherited],
  ]);
  rows.push(['caller removes mount', 'empty collection', null, {}]);
  const rotated = { ...mount, shareName: 'second', accessKey: replacement };
  const dependent = { ...updated, shareName: 'second' };
  const rotationRows = [
    ['no policy', null, { ...dependent, accessKey: replacement }],
    ['unrelated deny', { field: 'type', equals: 'Microsoft.Compute/virtualMachines' }, { ...dependent, accessKey: replacement }],
    ['matching deny', {}, 'early deny'],
    ['independent deny', { anyOf: [{ field: keyField, exists: false }, { field: mountField + '.mountPath', equals: '/updated' }] }, 'early deny'],
    ['invalid move', { field: 'type', equals: 'Microsoft.Compute/virtualMachines' }, 'refused'],
    ['key required', { field: keyField, exists: false }, { ...dependent, accessKey: replacement }],
    ['retired key denied', { field: keyField, equals: key }, { ...updated, accessKey: replacement }],
    ['replacement key denied', { field: keyField, equals: replacement }, 'write deny'],
    ['submitted name denied', { field: collection, containsKey: 'files' }, 'early deny'],
    ['absent name denied', { field: collection, notContainsKey: 'other' }, 'early deny'],
    ['absent name allowed', { field: collection, containsKey: 'other' }, { ...dependent, accessKey: replacement }],
    ['present name allowed', { field: collection, notContainsKey: 'files' }, { ...dependent, accessKey: replacement }],
    ['replacement mount key membership denied', { field: mountField, containsKey: 'accessKey' }, 'write deny'],
  ];
  const cases = [
    ...rows.flatMap(row => ['site', 'slot'].flatMap(target => ['direct', 'template'].map(write => [row, target, write]))),
    ...rotationRows.map(([name, policy, expected]) => [[name, 'omitted key', policy, expected], 'site', 'rotation']),
  ];
  for (const [[scenario, input, policy, expected], targetKind, write] of cases) {
    await t.test(`${targetKind}, ${write}, ${input}, ${scenario}`, () => serve(async ({ call, properties }) => {
      const name = 'policy-mount', site = provider('Microsoft.Web', 'sites/' + name);
      const plan = provider('Microsoft.Web', 'serverfarms/' + name);
      const slotted = targetKind === 'slot', target = slotted ? site + '/slots/staging' : site;
      const apiVersion = '2023-12-01', api = '?api-version=' + apiVersion, web = target + '/config/web' + api;
      const siteBody = files => ({ ...loc, properties: { serverFarmId: plan, siteConfig: { azureStorageAccounts: { files } } } });
      assert.ok((await call('PUT', plan + api, { ...loc, sku: { name: 'S1' }, properties: {} })).status < 300);
      for (const id of new Set([site, target])) {
        assert.ok((await call('PUT', id + api, siteBody({ ...mount, accessKey: key }))).status < 300);
      }
      const saved = () => properties(target).siteConfig.azureStorageAccounts;
      const original = structuredClone(saved());
      if (policy) {
        const auth = subscription + '/providers/Microsoft.Authorization/', policyApi = '?api-version=2023-04-01';
        const definition = auth + 'policyDefinitions/policy-mount', checkType = { field: 'type', equals: type };
        const modify = Boolean(policy.operation);
        const condition = modify || !Object.keys(policy).length ? checkType : { allOf: [checkType, policy] };
        const contributor = '/providers/Microsoft.Authorization/roleDefinitions/b24988ac-6180-42a0-ab88-20f7382dd24c';
        const then = modify ? { effect: 'modify', details: { roleDefinitionIds: [contributor], operations: [policy] } } : { effect: 'deny' };
        assert.equal((await call('PUT', definition + policyApi,
          { properties: { mode: 'All', policyRule: { if: condition, then } } })).status, 201);
        const identity = modify ? { ...loc, identity: { type: 'SystemAssigned' } } : {};
        assert.equal((await call('PUT', auth + 'policyAssignments/policy-mount' + policyApi,
          { ...identity, properties: { policyDefinitionId: definition } })).status, 201);
      }
      const rotating = write === 'rotation';
      const rotation = scenario === 'retired key denied' ? { ...rotated, shareName: 'first' } : rotated;
      const files = rotating ? { ...dependent, shareName: scenario === 'invalid move' ? 'third' : rotation.shareName } : updated;
      const sent = {
        'omitted key': { azureStorageAccounts: { files } },
        'supplied key': { azureStorageAccounts: { files: { ...files, accessKey: replacement } } },
        'omitted collection': { alwaysOn: true },
        'empty collection': { azureStorageAccounts: {} },
      }[input];
      const read = await call('GET', web);
      assert.equal(read.status, 200);
      assert.equal(read.body.properties.azureStorageAccounts, null);
      const body = sent ?? { azureStorageAccounts: read.body.properties.azureStorageAccounts };
      const deployment = group + '/providers/Microsoft.Resources/deployments/policy-mount?api-version=2022-09-01';
      const resources = [{ type: slotted ? 'Microsoft.Web/sites/slots/config' : type, apiVersion,
        name: name + (slotted ? '/staging' : '') + '/web', properties: body, ...(rotating && { dependsOn: [site] }) }];
      if (rotating) resources.unshift({ type: 'Microsoft.Web/sites', apiVersion, name, ...siteBody(rotation) });
      const result = write === 'direct' ? await call('PUT', web, { properties: body })
        : await call('PUT', deployment, { properties: { mode: 'Incremental', template: { contentVersion: '1.0.0.0',
          $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#', resources } } });
      const allowed = typeof expected === 'object' || expected === 'removed collection';
      const denied = expected === 'early deny' || expected === 'write deny';
      if (write === 'direct') assert.equal(result.status, allowed ? 200 : denied ? 403 : 400);
      else if (expected === 'early deny') assert.equal(result.status, 400);
      else assert.equal(result.status, 201);
      const outcome = write !== 'direct' && result.status === 201 ? await call('GET', deployment) : result;
      if (write !== 'direct' && result.status === 201) {
        assert.equal(outcome.body.properties.provisioningState, allowed ? 'Succeeded' : 'Failed');
      }
      if (!allowed) {
        assert.ok(outcome.text.includes(denied ? 'RequestDisallowedByPolicy' : 'properties.siteConfig.azureStorageAccounts'));
        if (rotating && expected !== 'early deny') compareValues(saved(), { files: rotation });
        else compareValues(saved(), original);
      } else {
        compareValues(saved(), expected === 'removed collection' ? undefined : expected.type ? { files: expected } : expected);
      }
      for (const response of [read, result, outcome, await call('GET', web), await call('GET', '/_globalstack/policy/events'),
        await call('GET', '/_globalstack/policy/report')]) {
        assert.ok([key, replacement, policyKey].every(value => !response.text.includes(value)), 'A response contains a mount key.');
      }
    }));
  }
});

// The types in the table that take PATCH, and the storage mounts, which config/web takes. No masked type does.
test('PATCH keeps, drops and replaces a secret as PUT does', () => serve(async ({ call, properties }) => {
  const made = () => `Aa1!gs-${randomUUID()}`;
  const patch = async (path, sent, status = 200) => {
    const answer = await call('PATCH', path, { properties: sent });
    assert.ok(answer.status === status || status === 200 && answer.status === 202, `${path}: ${answer.status}`);
    return answer;
  };
  const ready = async path => { for (let read = 0; read < 10 && (await call('GET', path)).body.properties?.provisioningState === 'Creating'; read += 1); };
  for (const [type, api, sku, extra] of [['Microsoft.DBforPostgreSQL/flexibleServers', '2024-08-01', { name: 'Standard_B1ms', tier: 'Burstable' }, { version: '16' }],
    ['Microsoft.DBforMySQL/flexibleServers', '2023-12-30', { name: 'Standard_B1ms', tier: 'Burstable' }, { version: '8.0.21' }]]) {
    const id = provider(type.split('/')[0], 'flexibleServers/gs-patched'), path = `${id}?api-version=${api}`, first = made(), next = made();
    await call('PUT', path, { ...loc, sku, properties: { administratorLogin: 'pilot', administratorLoginPassword: first, ...extra } });
    await ready(path);
    await patch(path, {});
    compareValues(properties(id).administratorLoginPassword, first, `${type}: left out`);
    await ready(path);
    assert.ok(!(await patch(path, { administratorLoginPassword: next })).text.includes(next));
    compareValues(properties(id).administratorLoginPassword, next, `${type}: replaced`);
  }

  const cache = provider('Microsoft.Cache', 'redis/gs-patched'), path = `${cache}?api-version=2024-11-01`, connection = `gs-${randomUUID()}`;
  const config = () => properties(cache).redisConfiguration;
  await call('PUT', path, { ...loc, properties: { sku: { name: 'Premium', family: 'P', capacity: 1 },
    redisConfiguration: { 'rdb-storage-connection-string': connection, 'storage-subscription-id': 'first' } } });
  await ready(path);
  await patch(path, { redisConfiguration: { 'storage-subscription-id': 'first', 'rdb-storage-connection-string': null } });
  compareValues(config()['rdb-storage-connection-string'], connection, 'null is left out for a cache');
  await patch(path, { enableNonSslPort: true });
  compareValues(config()['rdb-storage-connection-string'], connection, 'left out');
  const before = structuredClone(properties(cache));
  const refused = await patch(path, { redisConfiguration: { 'storage-subscription-id': 'moved' } }, 400);
  assert.ok(!refused.text.includes(connection));
  compareValues(properties(cache), before);
  const other = `gs-${randomUUID()}`;
  await patch(path, { redisConfiguration: { 'rdb-storage-connection-string': other } });
  compareValues(config()['rdb-storage-connection-string'], other, 'replaced');

  const plan = provider('Microsoft.Web', 'serverfarms/patched'), site = provider('Microsoft.Web', 'sites/patched'), version = 'api-version=2023-12-01';
  const key = `gs-${randomUUID()}`, mount = { type: 'AzureFiles', accountName: 'files', shareName: 'files', accessKey: key };
  const { accessKey: _key, ...without } = mount;
  await call('PUT', `${plan}?${version}`, { ...loc, sku: { name: 'S1' }, properties: {} });
  await call('PUT', `${site}?${version}`, { ...loc, properties: { serverFarmId: plan, siteConfig: { azureStorageAccounts: { files: mount } } } });
  const web = `${site}/config/web?${version}`, mounts = () => properties(site).siteConfig.azureStorageAccounts;
  for (const sent of [{}, { azureStorageAccounts: null }, { azureStorageAccounts: { files: without } }]) {
    await patch(web, sent);
    compareValues(mounts().files.accessKey, key);
  }
  await patch(web, { azureStorageAccounts: { files: { ...without, accountName: 'moved' } } }, 400);
  compareValues(mounts().files, mount, 'refused account change');
  await patch(web, { azureStorageAccounts: { files: mount } });
  compareValues(mounts().files.accessKey, key, 'replaced');
  await patch(web, { azureStorageAccounts: {} });
  compareValues(mounts(), {}, 'removed');
}));

test('a template deployed twice changes nothing, with secrets given or left as read', () => serve(async ({ call, properties }) => {
  const key = `gs-${randomUUID()}`, connectionString = `Endpoint=sb://bus.example.com/;SharedAccessKeyName=send;SharedAccessKey=${key};EntityPath=hub`;
  const hub = provider('Microsoft.Devices', 'IotHubs/twice'), path = `${hub}?api-version=2023-06-30`;
  const resource = properties => ({ type: 'Microsoft.Devices/IotHubs', apiVersion: '2023-06-30', name: 'twice', ...loc, sku: { name: 'S1', capacity: 1 }, properties });
  const endpoints = () => properties(hub).routing.endpoints.eventHubs;
  await deploymentOf(call, 'given', resource({ routing: { endpoints: { eventHubs: [{ name: 'events', connectionString }] } } }))();
  const read = (await call('GET', path)).body.properties, stored = structuredClone(endpoints());
  // Azure answers a Service Bus address with its port, which the Terraform provider expects when it compares.
  compareValues(read.routing.endpoints.eventHubs[0].connectionString,
    connectionString.replace('.com/;', '.com:5671/;').replace(key, '****'));
  for (const name of ['masked', 'again']) {
    await deploymentOf(call, name, resource(read))();
    compareValues(endpoints(), stored, name);
    compareValues((await call('GET', path)).body.properties, read, name);
  }
}));

test('certificate passwords and environment storage keys follow the same rule through their own handling', () => serve(async ({ call, properties }) => {
  const key = `gs-${randomUUID()}`, environment = provider('Microsoft.App', 'managedEnvironments/own'), storage = `${environment}/storages/files`;
  const version = 'api-version=2024-03-01', azureFile = { accountName: 'files', accountKey: key, shareName: 'files', accessMode: 'ReadOnly' };
  const envPath = `${environment}?${version}`;
  assert.ok((await call('PUT', envPath, { ...loc, properties: { daprAIInstrumentationKey: key } })).status < 300);
  const envRead = await call('GET', envPath);
  assert.ok(!envRead.text.includes(key));
  const updated = await call('PUT', envPath, { ...envRead.body, properties: { ...envRead.body.properties, daprAIInstrumentationKey: null } });
  assert.equal(updated.status, 200);
  assert.ok(!updated.text.includes(key));
  compareValues(properties(environment).daprAIInstrumentationKey, key);
  assert.ok(!(await call('PUT', `${storage}?${version}`, { properties: { azureFile } })).text.includes(key));
  for (const where of [`${storage}?${version}`, `${environment}/storages?${version}`]) assert.ok(!(await call('GET', where)).text.includes(key));
  // The key is required on every write, so none is ever carried over.
  const { accountKey: _key, ...without } = azureFile;
  assert.equal((await call('PUT', `${storage}?${version}`, { properties: { azureFile: { ...without, accountName: 'moved' } } })).status, 400);
  assert.equal(properties(storage).azureFile.accountName, 'files');

  const service = provider('Microsoft.ApiManagement', 'service/gs-own-rule'), path = `${service}?api-version=2022-08-01`;
  const password = `gs-${randomUUID()}`, certificate = `gs-${randomUUID()}`;
  const host = { type: 'Proxy', hostName: 'one.example.com', encodedCertificate: certificate, certificatePassword: password };
  const body = hostnameConfigurations => ({ ...loc, sku: { name: 'Developer', capacity: 1 },
    properties: { publisherName: 'pilot', publisherEmail: 'pilot@example.com', hostnameConfigurations } });
  const created = await call('PUT', path, body([host]));
  assert.ok(created.status < 300);
  for (let read = 0; read < 10; read += 1) await call('GET', path);
  const shown = await call('GET', path);
  assert.ok(!shown.text.includes(password) && !shown.text.includes(certificate));
  const held = () => properties(service).hostnameConfigurations[0];
  assert.equal((await call('PUT', path, body(shown.body.properties.hostnameConfigurations))).status < 300, true);
  compareValues(held().certificatePassword, password, 'same host');
  const { encodedCertificate: _data, certificatePassword: _secret, ...bare } = host;
  await call('PATCH', path, { properties: { hostnameConfigurations: [{ ...bare, hostName: 'two.example.com' }] } });
  assert.ok(!JSON.stringify(properties(service)).includes(password), 'another host');
}));

// The requests of the Terraform Event Grid subscription resource: a read before the create, the create, then a read of the
// subscription and of its full address. A second plan reads both again.
test('getFullUrl supports webhook subscriptions across ARM scopes', () => serve(async ({ call, store }) => {
  const version = 'api-version=2022-06-15', account = provider('Microsoft.Storage', 'storageAccounts/fullurlaccount');
  const topic = provider('Microsoft.EventGrid', 'topics/full-url'), systemTopic = provider('Microsoft.EventGrid', 'systemTopics/full-url-system');
  await call('PUT', `${topic}?${version}`, { ...loc, properties: {} });
  await call('PUT', `${account}?api-version=2023-01-01`, { ...loc, kind: 'StorageV2', sku: { name: 'Standard_LRS' }, properties: {} });
  const createQueue = () => call('PUT', `${account}/queueServices/default/queues/events?api-version=2023-01-01`, {});
  const pending = await createQueue();
  assert.equal(pending.status, 409);
  assert.equal(pending.body.error.code, 'StorageAccountIsNotProvisioned');
  let state;
  for (let read = 0; read < 10 && state !== 'Succeeded'; read += 1) {
    state = (await call('GET', `${account}?api-version=2023-01-01`)).body.properties.provisioningState;
  }
  assert.equal(state, 'Succeeded');
  assert.equal((await createQueue()).status, 200);
  await call('PUT', `${systemTopic}?${version}`, { ...loc, identity: { type: 'SystemAssigned' }, properties: { source: account, topicType: 'Microsoft.Storage.StorageAccounts' } });
  const scoped = [group, topic, account, subscription].map(scope => `${scope}/providers/Microsoft.EventGrid/eventSubscriptions/full`);
  for (const id of scoped) {
    const endpointUrl = `https://hooks.example.com/api?code=gs-${randomUUID()}`, path = `${id}?${version}`;
    const destination = { endpointType: 'WebHook', properties: { endpointUrl, deliveryAttributeMappings: [
      { name: 'key', type: 'Static', properties: { value: `gs-${randomUUID()}`, isSecret: true } }] } };
    const read = async () => {
      const got = await call('GET', path), full = await call('POST', `${id}/getFullUrl?${version}`);
      compareValues([got.status, full.status], [200, 200]);
      const { endpointType, properties } = got.body.properties.destination;
      return { endpointType, url: full.body.endpointUrl, baseUrl: properties.endpointBaseUrl,
        delivery: properties.deliveryAttributeMappings.map(({ name, type, properties: item }) => ({ name, type, secret: item.isSecret })) };
    };
    assert.equal((await call('GET', path)).status, 404, id);
    const created = await call('PUT', path, { properties: { destination } });
    assert.ok(created.status < 300);
    const state = await read();
    compareValues(state, { endpointType: 'WebHook', url: endpointUrl, baseUrl: 'https://hooks.example.com/api', delivery: [{ name: 'key', type: 'Static', secret: true }] }, id);
    const readBack = await call('GET', path);
    assert.equal((await call('PUT', path, readBack.body)).status, 200, id);
    assert.ok((await read()).url === endpointUrl, id);
    for (const query of ['', '?api-version=invalid-version']) {
      assert.equal((await call('POST', `${id}/getFullUrl${query}`)).status, 400, id);
    }
    const unchanged = structuredClone(store.resources.get(id.toLowerCase()));
    for (const isSecret of [false, 'true', undefined]) {
      const submitted = structuredClone(readBack.body);
      submitted.properties.destination.properties.deliveryAttributeMappings[0].properties.isSecret = isSecret;
      assert.equal((await call('PUT', path, submitted)).status, 400, id);
      compareValues(store.resources.get(id.toLowerCase()), unchanged, 'refused webhook update leaves storage unchanged');
    }
    assert.ok((await read()).url === endpointUrl, id);
    const action = armRequestAction('POST', `${id}/getFullUrl`);
    assert.equal(action.action, 'Microsoft.EventGrid/eventSubscriptions/getFullUrl/action');
    assert.equal(action.scope.toLowerCase(), id.toLowerCase());
    const lock = `${id}/providers/Microsoft.Authorization/locks/held?api-version=2016-09-01`;
    assert.ok((await call('PUT', lock, { properties: { level: 'ReadOnly' } })).status < 300, id);
    assert.equal((await call('POST', `${id}/getFullUrl?${version}`)).status, 409, id);
    assert.ok((await call('DELETE', lock)).status < 300, id);
    assert.equal((await call('DELETE', path)).status, 200, id);
    assert.equal((await call('POST', `${id}/getFullUrl?${version}`)).status, 404, id);
  }
  const queue = `${topic}/providers/Microsoft.EventGrid/eventSubscriptions/queue`;
  await call('PUT', `${queue}?${version}`, { properties: { destination: { endpointType: 'StorageQueue', properties: { resourceId: account, queueName: 'events' } } } });
  // A system topic delivers to Storage queues only here, so it has no full address either.
  const system = `${systemTopic}/eventSubscriptions/queue`;
  const { principalId } = (await call('GET', `${systemTopic}?${version}`)).body.identity;
  await call('PUT', `${account}/providers/Microsoft.Authorization/roleAssignments/${randomUUID()}?api-version=2022-04-01`, { properties: { principalId,
    principalType: 'ServicePrincipal', roleDefinitionId: `${subscription}/providers/Microsoft.Authorization/roleDefinitions/c6a89b2d-59bc-44d0-9896-0f6e12d7b80a` } });
  const subscribed = await call('PUT', `${system}?${version}`, { properties: { deliveryWithResourceIdentity: { identity: { type: 'SystemAssigned' },
    destination: { endpointType: 'StorageQueue', properties: { resourceId: account, queueName: 'events' } } } } });
  assert.ok(subscribed.status < 300);
  assert.equal(armRequestAction('POST', `${system}/getFullUrl`).action, 'Microsoft.EventGrid/systemTopics/eventSubscriptions/getFullUrl/action');
  for (const id of [queue, system]) {
    const answer = await call('POST', `${id}/getFullUrl?${version}`);
    compareValues([answer.status, answer.body.error.code], [400, 'InvalidRequest']);
  }
  assert.equal((await call('POST', `${topic}/providers/Microsoft.EventGrid/eventSubscriptions/missing/getFullUrl?${version}`)).status, 404);
  const misplaced = await call('PUT', `${topic}/providers/Microsoft.EventGrid/eventSubscriptions/misplaced?${version}`,
    { properties: { destination: { endpointType: 'WebHook', endpointUrl: 'http://127.0.0.1:1/hook' } } });
  assert.equal(misplaced.status, 400, 'an address outside destination.properties is not one that Azure reads');
}));

// A sample of what a row of the table hides, built from its path. The few rows whose `show` reads a shape give one here.
function sampleOf(entries) {
  const key = () => `gs-${randomUUID()}`, connection = () => `Endpoint=sb://one.example.com/;SharedAccessKey=${key()};EntityPath=hub`;
  const destination = () => ({ endpointType: 'WebHook', properties: { endpointUrl: `https://one.example.com/api?code=${key()}`,
    deliveryAttributeMappings: [{ name: 'key', type: 'Static', properties: { value: key(), isSecret: true } }] } });
  const shaped = { destination, 'deliveryWithResourceIdentity.destination': destination,
    parameters: () => ({ key: { type: 'SecureString', value: key() } }),
    redisConfiguration: () => ({ 'rdb-storage-connection-string': key(), 'aof-storage-connection-string-0': key() }) };
  const properties = {};
  for (const { path } of entries) {
    if (path === '*') {
      const credential = () => ({ type: 'SecureString', value: key() });
      Object.assign(properties, { typeProperties: { password: credential() }, connectVia: { parameters: { password: credential() } } });
      continue;
    }
    const parts = path.split('.').map(part => part === '*' ? 'files' : part);
    parts.slice(0, -1).reduce((node, part) => (node[part] ??= {}), properties)[parts.at(-1)] = (shaped[path] ?? connection)();
  }
  return properties;
}

// Where what is stored and what is read differ.
const differences = (stored, read, path = []) => stored === read ? []
  : stored && typeof stored === 'object' && read && typeof read === 'object'
    ? Object.keys(stored).flatMap(key => differences(stored[key], read[key], [...path, key])) : [path];

test('every row of the table keeps what is stored and never stores a mask', () => {
  for (const [type, entries] of writeOnlyProperties) {
    const properties = sampleOf(entries), stored = { id: '/subscriptions/test/providers/x/y/z', type, properties };
    const read = JSON.parse(JSON.stringify(stored, armResponseReplacer)).properties, hidden = differences(properties, read);
    assert.ok(hidden.length, `${type}: the sample holds nothing that a read hides`);
    const write = (sent, over = stored) => {
      const result = withStoredWriteOnly(type, { properties: structuredClone(sent) }, over);
      // The store keeps a top level name that a write leaves out.
      return { refused: result.refused, kept: JSON.parse(JSON.stringify({ ...over?.properties, ...result.body?.properties })) };
    };
    compareValues(write(read), { refused: undefined, kept: properties }, `${type}: a read written back`);
    compareValues(write(properties), { refused: undefined, kept: properties }, `${type}: the original sent again`);
    const created = write(read, null);
    if (!created.refused) {
      for (const path of hidden) compareValues(at(created.kept, path), undefined, `${type}: ${path.join('.')} stored from a read`);
    }
    for (const left of hidden) {
      const sent = structuredClone(read);
      for (const path of hidden) {
        const holder = at(sent, path.slice(0, -1));
        if (path === left) delete holder?.[path.at(-1)]; else if (holder) holder[path.at(-1)] = at(properties, path);
      }
      compareValues(write(sent), { refused: undefined, kept: properties }, `${type}: only ${left.join('.')} left out`);
    }
  }
});

// Every property of a value, with the lists and objects on the way.
const fields = (value, path = []) => value && typeof value === 'object'
  ? Object.entries(value).flatMap(([key, item]) => [[...path, key], ...fields(item, [...path, key])]) : [];

test('a stored secret that a write leaves out is never shown by a later read, whatever else the write changes', () => {
  for (const [type, entries] of writeOnlyProperties) {
    const properties = sampleOf(entries), stored = { id: '/subscriptions/test/providers/x/y/z', type, properties };
    const read = JSON.parse(JSON.stringify(stored, armResponseReplacer)).properties;
    const secrets = JSON.stringify(properties).match(/gs-[0-9a-f-]{36}/g).filter(item => !JSON.stringify(read).includes(item));
    assert.ok(secrets.length, type);
    for (const path of fields(read)) {
      // Removed, and each other thing that a show may take for a reason to answer with the value.
      for (const other of [undefined, null, false, 'true', 'String', 'https://two.example.com']) {
        const sent = structuredClone(read), holder = at(sent, path.slice(0, -1));
        if (other === undefined) delete holder[path.at(-1)]; else holder[path.at(-1)] = other;
        const result = withStoredWriteOnly(type, { properties: sent }, stored);
        if (result.refused) continue;
        const merged = { ...properties, ...result.body.properties };
        const shown = JSON.stringify({ ...stored, properties: merged }, armResponseReplacer);
        for (const secret of secrets) assert.ok(!shown.includes(secret), `${type}: shown after ${path.join('.')} became ${other}`);
      }
    }
  }
});

test('a changed version keeps a workflow parameter, and a changed definition asks for it', () => serve(async ({ call, properties }) => {
  const path = `${provider('Microsoft.Logic', 'workflows/versioned')}?api-version=2019-05-01`, value = `gs-${randomUUID()}`;
  const definition = { $schema: workflowSchema, contentVersion: '1.0.0.0', parameters: { key: { type: 'SecureString' } }, triggers: {}, actions: {}, outputs: {} };
  assert.ok((await call('PUT', path, { ...loc, properties: { definition, parameters: { key: { value } } } })).status < 300);
  const read = (await call('GET', path)).body;
  const stored = () => properties(path.split('?')[0]);
  assert.equal((await call('PUT', path, { ...read, properties: { ...read.properties, parameters: undefined } })).status, 200);
  compareValues(stored().parameters.key.value, value);
  read.properties.definition.contentVersion = '1.0.0.1';
  assert.ok((await call('PUT', path, read)).status < 300);
  compareValues(properties(path.split('?')[0]).parameters.key.value, value);
  read.properties.definition.outputs = { out: { type: 'String', value: 'changed' } };
  for (const parameters of [read.properties.parameters, undefined]) {
    const refused = await call('PUT', path, { ...read, properties: { ...read.properties, parameters } });
    assert.equal(refused.status, 400);
    assert.ok(/properties\.parameters\.key\.value/.test(refused.body.error.message), 'Logic parameter refusal path');
  }
  delete read.properties.definition.parameters.key;
  const omitted = await call('PUT', path, { ...read, properties: { ...read.properties, parameters: undefined } });
  assert.equal(omitted.status, 400);
  assert.match(omitted.body.error.message, /properties\.parameters\.key\.value/);
  compareValues(properties(path.split('?')[0]).parameters.key.value, value);
  const ambiguous = await call('PUT', path, read);
  assert.equal(ambiguous.status, 400);
  assert.ok(/properties\.parameters\.key\.value/.test(ambiguous.body.error.message));
  compareValues(properties(path.split('?')[0]).parameters.key.value, value);
  assert.ok((await call('PUT', path, { ...read, properties: { ...read.properties, parameters: {} } })).status < 300, 'no longer declared');
  assert.equal(Object.hasOwn(properties(path.split('?')[0]).parameters, 'key'), false);
}));

test('invalid Logic parameter maps cannot erase declared credentials', () => serve(async ({ call, properties }) => {
  for (const [type, value] of [['SecureString', 'fixture-logic-secret'], ['SecureObject', { token: 'fixture-logic-secret' }]]) {
    const id = provider('Microsoft.Logic', 'workflows/invalid-map-' + type), path = id + '?api-version=2019-05-01';
    const defaultValue = type === 'SecureString' ? '' : {};
    const definition = { $schema: workflowSchema, contentVersion: '1.0.0.0', parameters: { key: { type, defaultValue } }, triggers: {}, actions: {}, outputs: {} };
    const created = await call('PUT', path, { ...loc, properties: { definition, parameters: { key: { value } } } });
    const read = await call('GET', path);
    for (const response of [created, read]) {
      assert.ok(response.status < 300);
      assert.ok(!response.text.includes('fixture-logic-secret'));
    }
    const before = structuredClone(properties(id));
    for (const parameters of [null, [], 'invalid', false, 0]) {
      const refused = await call('PUT', path, { ...read.body, properties: { ...read.body.properties, parameters } });
      assert.equal(refused.status, 400);
      assert.match(refused.body.error.message, /properties[.]parameters[.]key[.]value/);
      assert.ok(!refused.text.includes('fixture-logic-secret'));
      compareValues(properties(id), before);
    }
    const removed = await call('PUT', path, { ...read.body, properties: { ...read.body.properties, parameters: {} } });
    assert.equal(removed.status, 200);
    assert.ok(!removed.text.includes('fixture-logic-secret'));
    compareValues(properties(id).parameters, {});
    compareValues(properties(id).definition.parameters.key.defaultValue, defaultValue);
  }
}));

test('Event Grid keeps secret headers across case and order changes and refuses ambiguous names', () => serve(async ({ call, properties }) => {
  const version = '?api-version=2022-06-15', topic = provider('Microsoft.EventGrid', 'topics/header-names');
  const value = 'fixture-header-value', rotated = 'fixture-rotated-value';
  await call('PUT', topic + version, { ...loc, properties: {} });
  for (const identity of [false, true]) {
    const id = `${topic}/providers/Microsoft.EventGrid/eventSubscriptions/headers-${identity}`;
    const path = id + version;
    const mappings = body => (identity ? body.deliveryWithResourceIdentity.destination : body.destination).properties.deliveryAttributeMappings;
    const secret = { name: 'Authorization', type: 'Static', properties: { isSecret: true, value } };
    const destination = { endpointType: 'WebHook', properties: { endpointUrl: 'https://hooks.example.com/api',
      deliveryAttributeMappings: [secret, { name: 'Another', type: 'Static', properties: { isSecret: false, value: 'public' } }] } };
    const submitted = identity ? { deliveryWithResourceIdentity: { identity: { type: 'SystemAssigned' }, destination } } : { destination };
    assert.ok((await call('PUT', path, { properties: submitted })).status < 300);
    const read = (await call('GET', path)).body;
    const headers = mappings(read.properties);
    headers[0].name = 'authorization';
    headers.reverse();
    const kept = await call('PUT', path, read);
    assert.equal(kept.status, 200);
    compareValues(mappings(properties(id))[1].properties.value, value);
    assert.equal(Object.hasOwn(mappings(kept.body.properties)[1].properties, 'value'), false);
    const before = structuredClone(properties(id));
    headers[1].properties.value = false;
    const invalid = await call('PUT', path, read);
    assert.equal(invalid.status, 400);
    assert.match(invalid.body.error.message, /deliveryAttributeMappings[.]properties[.]value/);
    assert.ok(!invalid.text.includes(value));
    compareValues(properties(id), before);
    delete headers[1].properties.value;
    for (const isSecret of [false, 'true', undefined]) {
      const changed = structuredClone(read);
      mappings(changed.properties)[1].properties.isSecret = isSecret;
      assert.equal((await call('PUT', path, changed)).status, 400);
      compareValues(properties(id), before);
    }
    headers.push({ ...headers[1], name: 'AUTHORIZATION' });
    assert.equal((await call('PUT', path, read)).status, 400);
    compareValues(properties(id), before);
    headers.pop();
    headers[1].properties.value = rotated;
    assert.equal((await call('PUT', path, read)).status, 200);
    compareValues(mappings(properties(id))[1].properties.value, rotated);
    assert.equal(Object.hasOwn(mappings((await call('GET', path)).body.properties)[1].properties, 'value'), false);

    for (const [index, replacement] of ['', '  ', rotated].entries()) {
      const duplicateId = id.replace('headers-', `duplicate-${index}-`);
      const duplicatePath = duplicateId + version;
      mappings(submitted).push({ ...secret, name: 'authorization' });
      assert.ok((await call('PUT', duplicatePath, { properties: submitted })).status < 300);
      mappings(submitted).pop();
      const duplicate = structuredClone(properties(duplicateId));
      const repair = (await call('GET', duplicatePath)).body;
      const repairHeaders = mappings(repair.properties);
      repairHeaders.splice(1);
      for (const submittedProperties of [{ isSecret: true }, undefined]) {
        repairHeaders[0].properties = submittedProperties;
        assert.equal((await call('PUT', duplicatePath, repair)).status, 400);
        compareValues(properties(duplicateId), duplicate);
      }
      repairHeaders[0].properties = { isSecret: true };
      repairHeaders[0].properties.value = rotated;
      repairHeaders.push({ ...repairHeaders[0], name: 'authorization' });
      assert.equal((await call('PUT', duplicatePath, repair)).status, 400);
      compareValues(properties(duplicateId), duplicate);
      repairHeaders.pop();

      repairHeaders[0].properties.value = replacement;
      const repaired = await call('PUT', duplicatePath, repair);
      assert.equal(repaired.status, 200);
      compareValues(mappings(properties(duplicateId)), [{ ...secret, properties: { isSecret: true, value: replacement } }]);
      for (const answer of [repaired, await call('GET', duplicatePath)]) {
        assert.equal(Object.hasOwn(mappings(answer.body.properties)[0].properties, 'value'), false);
      }
    }
    const current = structuredClone(properties(id));
    const moved = (await call('GET', path)).body;
    const movedDestination = identity ? moved.properties.deliveryWithResourceIdentity.destination : moved.properties.destination;
    movedDestination.properties.endpointUrl = 'https://other.example.com/api';
    assert.equal((await call('PUT', path, moved)).status, 400);
    compareValues(properties(id), current);
    mappings(moved.properties)[1].properties.value = rotated;
    const movedWithReplacement = await call('PUT', path, moved);
    assert.equal(movedWithReplacement.status, 200);
    assert.ok(!movedWithReplacement.text.includes(rotated));
    compareValues(mappings(properties(id))[1].properties.value, rotated);
  }
}));

test('Event Grid keeps headers only for the stored full webhook URL', () => serve(async ({ call, properties }) => {
  const api = '?api-version=2022-06-15', topic = provider('Microsoft.EventGrid', 'topics/header-destination');
  await call('PUT', topic + api, { ...loc, properties: {} });
  for (const identity of [false, true]) {
    const id = `${topic}/providers/Microsoft.EventGrid/eventSubscriptions/query-${identity}`;
    const path = id + api;
    const settings = body => (identity ? body.deliveryWithResourceIdentity.destination : body.destination).properties;
    const header = body => settings(body).deliveryAttributeMappings[0].properties;
    const endpointUrl = 'https://hooks.example.com/api?tenant=one';
    const destination = { endpointType: 'WebHook', properties: { endpointUrl,
      deliveryAttributeMappings: [{ name: 'Optional', type: 'Static', properties: { isSecret: true, value: 'fixture-one' } }] } };
    const submitted = identity ? { deliveryWithResourceIdentity: { identity: { type: 'SystemAssigned' }, destination } } : { destination };
    assert.ok((await call('PUT', path, { properties: submitted })).status < 300);
    const response = await call('GET', path);
    const read = response.body;
    assert.equal(Object.hasOwn(header(read.properties), 'value'), false);
    assert.ok(!response.text.includes('fixture-one'));
    for (const value of [undefined, null]) {
      header(read.properties).value = value;
      const kept = await call('PUT', path, read);
      assert.equal(kept.status, 200);
      assert.ok(!kept.text.includes('fixture-one'));
      compareValues(header(properties(id)).value, 'fixture-one');
    }
    const before = structuredClone(properties(id));
    compareValues(settings(before).endpointUrl, endpointUrl);
    compareValues(header(before).value, 'fixture-one');
    settings(read.properties).endpointUrl = 'https://hooks.example.com/api?tenant=two';
    for (const value of [undefined, null]) {
      header(read.properties).value = value;
      const refused = await call('PUT', path, read);
      assert.equal(refused.status, 400);
      assert.ok(!refused.text.includes('fixture-one'));
      compareValues(properties(id), before);
    }
    header(read.properties).value = 'fixture-two';
    const replaced = await call('PUT', path, read);
    assert.equal(replaced.status, 200);
    assert.equal(Object.hasOwn(header(replaced.body.properties), 'value'), false);
    assert.equal(Object.hasOwn(settings(replaced.body.properties), 'endpointUrl'), false);
    compareValues(header(properties(id)).value, 'fixture-two');
  }
}));

test('a webhook address that an earlier version saved next to properties is moved into them on load', () => serve(async ({ store, call }) => {
  const topic = provider('Microsoft.EventGrid', 'topics/older'), hook = `${topic}/providers/Microsoft.EventGrid/eventSubscriptions/hook`;
  const api = 'api-version=2022-06-15', endpointUrl = `https://one.example.com/api?code=gs-${randomUUID()}`;
  await call('PUT', `${topic}?${api}`, { ...loc, properties: {} });
  await call('PUT', `${hook}?${api}`, { properties: { destination: { endpointType: 'WebHook', properties: { endpointUrl } } } });
  const document = JSON.parse(JSON.stringify(serializeState(store)));
  const saved = document.resources.find(({ key }) => key === hook.toLowerCase()).value.properties;
  saved.destination = { endpointType: 'WebHook', endpointUrl, properties: { endpointUrl: 'https://two.example.com/api' } };
  saved.deliveryWithResourceIdentity = { destination: { endpointType: 'WebHook', properties: { endpointBaseUrl: 'https://three.example.com/api' } } };
  restoreState(store, document);
  restoreState(store, serializeState(store));
  compareValues(store.resources.get(hook.toLowerCase()).properties.deliveryWithResourceIdentity.destination,
    { endpointType: 'WebHook', properties: { endpointUrl: 'https://three.example.com/api' } });
  const read = (await call('GET', `${hook}?${api}`)).text;
  assert.ok(!read.includes(endpointUrl), "The historical address was returned.");
  compareValues(store.resources.get(hook.toLowerCase()).properties.destination, { endpointType: 'WebHook', properties: { endpointUrl } });
  compareValues((await call('POST', `${hook}/getFullUrl?${api}`)).body, { endpointUrl });
}));

test('a placeholder that a read made is not a new credential, and a webhook address has to be given when it cannot be kept', () => serve(async ({ call, properties }) => {
  const service = provider('Microsoft.ApiManagement', 'service/gs-placeholders'), version = 'api-version=2022-08-01';
  await call('PUT', `${service}?${version}`, { ...loc, sku: { name: 'Developer', capacity: 1 }, properties: { publisherName: 'pilot', publisherEmail: 'pilot@example.com' } });
  for (const [kind, body] of [['caches', { connectionString: `gs-${randomUUID()}`, useFromLocation: 'default' }],
    ['loggers', { loggerType: 'applicationInsights', credentials: { instrumentationKey: `gs-${randomUUID()}` } }]]) {
    const path = `${service}/${kind}/first?${version}`;
    assert.ok((await call('PUT', path, { properties: body })).status < 300);
    const read = (await call('GET', path)).body.properties;
    assert.ok((await call('PUT', path, { properties: read })).status < 300, `${kind}: written back`);
    const copy = await call('PUT', `${service}/${kind}/second?${version}`, { properties: read });
    compareValues([copy.status, copy.body.error?.code], [400, 'InvalidRequestContent']);
    assert.equal(properties(`${service}/${kind}/second`), undefined);
    const arbitrary = kind === 'caches' ? { ...read, connectionString: '{{arbitrary}}' }
      : { ...read, credentials: { ...read.credentials, instrumentationKey: '{{arbitrary}}' } };
    for (const target of [path, `${service}/${kind}/second?${version}`]) {
      assert.equal((await call('PUT', target, { properties: arbitrary })).status, 400, kind);
    }
    const rotated = `gs-${randomUUID()}`, replacement = kind === 'caches' ? { ...read, connectionString: rotated }
      : { ...read, credentials: { ...read.credentials, instrumentationKey: rotated } };
    const answer = await call('PUT', path, { properties: replacement });
    assert.equal(answer.status, 200, kind);
    assert.ok(!answer.text.includes(rotated), kind);

  }

  const topic = provider('Microsoft.EventGrid', 'topics/placeholders'), hook = `${topic}/providers/Microsoft.EventGrid/eventSubscriptions/hook`;
  const api = 'api-version=2022-06-15', endpointUrl = `https://one.example.com/api?code=gs-${randomUUID()}`;
  await call('PUT', `${topic}?${api}`, { ...loc, properties: {} });
  await call('PUT', `${hook}?${api}`, { properties: { destination: { endpointType: 'WebHook', properties: { endpointUrl } } } });
  const read = (await call('GET', `${hook}?${api}`)).body.properties;
  assert.ok((await call('PUT', `${hook}?${api}`, { properties: read })).status < 300);
  read.destination.properties.endpointBaseUrl = 'https://two.example.com/api';
  for (const id of [hook, `${hook}-new`]) {
    const refused = await call('PUT', `${id}?${api}`, { properties: read });
    assert.equal(refused.status, 400);
    assert.ok(/properties\.destination\.properties\.endpointUrl/.test(refused.body.error.message), 'Webhook address refusal path');
  }
  compareValues((await call('POST', `${hook}/getFullUrl?${api}`)).body, { endpointUrl });
}));

function probe(type, properties) {
  const resource = { id: `${group}/providers/${type}/probe`, type, properties };
  return JSON.parse(JSON.stringify(resource, armResponseReplacer)).properties;
}

test('IoT connection string masks every accepted credential field', () => {
  const type = 'Microsoft.Devices/IotHubs';
  const connectionString = 'Endpoint=sb://example.test/; SharedAccessKey = first=key ;sHaReDaCcEsSkEy= second=key';
  const properties = { routing: { endpoints: { eventHubs: [{ name: 'route', connectionString }] } } };
  const read = probe(type, properties);
  assert.ok(read.routing.endpoints.eventHubs[0].connectionString ===
    'Endpoint=sb://example.test:5671/; SharedAccessKey = **** ;sHaReDaCcEsSkEy= ****');
  const written = withStoredWriteOnly(type, { properties: read }, { properties });
  const kept = written.body?.properties.routing.endpoints.eventHubs[0].connectionString;
  assert.ok(kept === connectionString);
  assert.ok(parseConnectionString(kept).sharedaccesskey === 'second=key', 'routing uses the original connection string');
  assert.ok(withStoredWriteOnly(type, { properties: read }).refused);
});

test('Data Factory masks runtime parameters and keeps credentials during unrelated edits', () => {
  const type = 'Microsoft.DataFactory/factories/linkedServices';
  const password = { type: 'SecureString', value: 'fixture-credential' };
  const properties = { type: 'HttpServer', connectVia: { referenceName: 'runtime', parameters: { nested: [password] } },
    typeProperties: { url: 'https://example.test/', authenticationType: 'Basic', userName: 'example', password,
      enableServerCertificateValidation: false } };
  const read = probe(type, properties);
  assert.ok(!JSON.stringify(read).includes(password.value), 'linked service projection');
  read.typeProperties.enableServerCertificateValidation = true;
  assert.ok(withStoredWriteOnly(type, { properties: read }, { properties }).body?.properties.typeProperties.password.value === password.value);
  const reference = { type: 'AzureKeyVaultSecret', secretName: 'key', store: { type: 'LinkedServiceReference', referenceName: 'vault' } };
  const replaced = { ...read, typeProperties: { ...read.typeProperties, password: reference } };
  compareValues(withStoredWriteOnly(type, { properties: replaced }, { properties }).body?.properties.typeProperties.password,
    reference, 'The reference replaces the inline credential.');
  read.typeProperties.url = 'https://other.example.test/';
  assert.ok(withStoredWriteOnly(type, { properties: read }, { properties }).refused);
});

test('Data Factory keeps a credential only for the same connection address', () => {
  const type = 'Microsoft.DataFactory/factories/linkedServices';
  const secured = value => ({ type: 'SecureString', value });
  const connection = 'Server=example.test;Failover Partner=backup.example.test;Password=fixture';
  const properties = { type: 'AzureSqlDatabase', typeProperties: {
    connectionString: secured(connection), password: secured('fixture-password'),
  } };
  const read = probe(type, properties);
  const update = value => withStoredWriteOnly(type, { properties: { ...read, typeProperties: {
    ...read.typeProperties, connectionString: secured(value),
  } } }, { properties });
  assert.ok(update(connection.replace('Password=fixture', 'Password=replacement')).body);
  assert.ok(update(connection.replace('backup.example.test', 'other.example.test')).refused);
});

test('Logic secure parameters can switch between inline values and references', () => {
  const type = 'Microsoft.Logic/workflows';
  const properties = { definition: { parameters: { Key: { type: 'SecureString' } } }, parameters: { key: { value: 'fixture-credential' } } };
  const reference = { keyVault: { id: `${group}/providers/Microsoft.KeyVault/vaults/test` }, secretName: 'key' };
  assert.ok(!Object.hasOwn(probe(type, properties).parameters.key, 'value'));
  const write = (item, definition = properties.definition, stored = properties) =>
    withStoredWriteOnly(type, { properties: { definition, parameters: { key: item } } }, { properties: stored });
  const replaced = write({ reference }).body?.properties.parameters.key;
  assert.ok(replaced?.reference === reference && !Object.hasOwn(replaced, 'value'));
  assert.ok(write({ value: 'replacement' }, properties.definition, { ...properties, parameters: { key: replaced } }).body?.properties.parameters.key.reference === undefined);
});

test('null Logic parameter fields preserve the credential or require a replacement', async t => {
  for (const [type, value, replacement] of [
    ['SecureString', 'fixture-original', 'fixture-new'],
    ['SecureObject', { key: 'fixture-original' }, { key: 'fixture-new' }],
  ]) {
    for (const field of ['value', 'reference']) {
      await t.test(`${type} ${field}`, () => {
        const resource = 'Microsoft.Logic/workflows';
        const definition = { parameters: { key: { type } }, actions: {} };
        const properties = { definition, parameters: { key: { value } } };
        const write = (item, actions) => withStoredWriteOnly(resource, {
          properties: { definition: { ...definition, actions }, parameters: { key: item } },
        }, { properties });
        compareValues(write({ [field]: null }, {}).body?.properties.parameters.key.value, value);
        const refused = write({ [field]: null }, { changed: {} });
        assert.equal(refused.refused, 'properties.parameters.key.value');
        assert.equal(refused.body, undefined);
        compareValues(write({ value: replacement }, { changed: {} }).body?.properties.parameters.key.value, replacement);
        compareValues(properties.parameters.key.value, value);
      });
    }
  }
});

test('a workflow parameter can change type with a new value', () => {
  const type = 'Microsoft.Logic/workflows';
  const stored = { properties: { definition: { parameters: { key: { type: 'SecureString' } } },
    parameters: { key: { value: 'fixture-credential' } } } };
  const definition = { parameters: { key: { type: 'Int' } } };
  const body = { properties: { definition, parameters: { key: { value: 12 } } } };
  assert.deepEqual(withStoredWriteOnly(type, body, stored).body, body);
  const typed = { properties: { definition: {}, parameters: { key: { type: 'SecureString', value: 'fixture-credential' } } } };
  const next = { properties: { definition: {}, parameters: { key: { type: 'Int', value: 12 } } } };
  compareValues(withStoredWriteOnly(type, next, typed).body, next, 'The explicitly typed replacement survives.');
  const normalized = { properties: { definition: { contentVersion: '2', parameters: {} }, parameters: { key: { type: 'SecureString' } } } };
  compareValues(withStoredWriteOnly(type, normalized, typed).body?.properties.parameters, typed.properties.parameters,
    'An empty declaration map preserves the credential.');
  for (const changed of [definition, { parameters: {} }]) {
    assert.match(withStoredWriteOnly(type, { properties: { definition: changed } }, stored).refused ?? '',
      /^properties\.parameters\.key\.value$/);
  }
  const explicit = { properties: { definition: {}, parameters: { key: { type: 'Int' } } } };
  assert.match(withStoredWriteOnly(type, explicit, typed).refused ?? '', /^properties\.parameters\.key\.value$/);
  const removed = { properties: { definition: { outputs: {} }, parameters: {} } };
  compareValues(withStoredWriteOnly(type, removed, typed).body, removed);
});

test('Logic declaration enumeration scales with the number of parameters', () => {
  const measure = count => {
    let reads = 0;
    const parameters = Object.fromEntries(Array.from({ length: count }, (_, i) => [`p${i}`, { value: 'fixture-credential' }]));
    const declarations = Object.fromEntries(Object.keys(parameters).map(name => [name, { type: 'SecureString' }]));
    const proxy = new Proxy(declarations, { ownKeys(target) { reads += count; return Reflect.ownKeys(target); } });
    const result = withStoredWriteOnly('Microsoft.Logic/workflows',
      { properties: { definition: { parameters: proxy, outputs: {} }, parameters } },
      { properties: { definition: { parameters: declarations }, parameters } });
    assert.ok(result.body);
    return reads;
  };
  const small = measure(200), large = measure(400);
  assert.ok(large <= small * 2.2 && large < 8000, `declaration keys enumerated: ${small}, ${large}`);
});

test('webhook projection keeps the path and refuses outer addresses in writes', () => serve(async ({ call }) => {
  const path = `${provider('Microsoft.EventGrid', 'eventSubscriptions/shapes')}?api-version=2022-06-15`;
  const endpointUrl = 'https://user:fixture@example.test/api//alias@phase/%2F?token=fixture#fragment';
  const destination = { endpointType: 'WebHook', properties: { endpointUrl } };
  const created = await call('PUT', path, { properties: { destination } });
  assert.equal(created.status, 201);
  assert.ok(created.body.properties.destination.properties.endpointBaseUrl === 'https://example.test/api//alias@phase/%2F');
  assert.equal((await call('PUT', path, { properties: { destination: { ...destination, endpointUrl } } })).status, 400);
}));

test('unmodelled API Management named values cannot establish credentials', () => {
  for (const [type, properties] of [
    ['caches', { connectionString: '{{arbitrary}}' }],
    ['loggers', { credentials: { instrumentationKey: '{{arbitrary}}' } }],
  ]) {
    assert.ok(withStoredWriteOnly(`Microsoft.ApiManagement/service/${type}`, { properties }).refused, type);
  }
});

test('Redis tags PATCH preserves legacy backup settings', () => serve(async ({ call, store }) => {
  const id = provider('Microsoft.Cache', 'redis/legacy-backup');
  const path = id + '?api-version=2023-08-01', key = 'rdb-storage-connection-string';
  const properties = { sku: { name: 'Premium', family: 'P', capacity: 1 }, redisConfiguration: {} };
  assert.equal((await call('PUT', path, { ...loc, properties })).status, 201);
  const config = { 'rdb-backup-enabled': 'yes', [key]: '', 'storage-subscription-id': 'fixture' };
  const state = serializeState(store);
  const saved = state.resources.find(({ key }) => key === id.toLowerCase()).value;
  Object.assign(saved.properties, { redisConfiguration: config, provisioningState: 'Succeeded' });
  delete saved.globalstack.lifecycleState;
  restoreState(store, state);
  for (const patch of [{ tags: { updated: 'true' } }, { properties: { redisConfiguration: { 'maxmemory-policy': 'allkeys-lru' } } }]) {
    const result = await call('PATCH', path, patch);
    assert.equal(result.status, 200);
    const stored = store.resources.get(id.toLowerCase()).properties.redisConfiguration;
    for (const [name, expected] of Object.entries(config)) compareValues(stored[name], expected);
  }
}));

test('Redis PUT and PATCH can rebind when only empty connection strings are stored', () => serve(async ({ call, properties }) => {
  const id = provider('Microsoft.Cache', 'redis/empty-backup'), path = id + '?api-version=2023-08-01';
  const binding = 'storage-subscription-id', key = 'rdb-storage-connection-string';
  const sku = { name: 'Premium', family: 'P', capacity: 1 };
  for (const [method, value] of [['PUT', undefined], ['PATCH', null]]) {
    const setup = { [binding]: 'first', [key]: '', 'rdb-backup-enabled': 'no' };
    assert.ok((await call('PUT', path, { ...loc, properties: { sku, redisConfiguration: setup } })).status < 300);
    const redisConfiguration = { [binding]: 'second', [key]: value };
    const result = await call(method, path, { ...(method === 'PUT' ? loc : {}), properties: { ...(method === 'PUT' ? { sku } : {}), redisConfiguration } });
    assert.equal(result.status, 200, method);
    assert.equal(properties(id).redisConfiguration[binding], 'second');
    assert.ok(!properties(id).redisConfiguration[key]);
  }
}));

test('Redis partial PUT preserves the backup subscription and credential', () => serve(async ({ call, properties }) => {
  const id = provider('Microsoft.Cache', 'redis/backup-binding'), path = `${id}?api-version=2023-08-01`;
  const key = 'rdb-storage-connection-string', binding = 'storage-subscription-id', value = 'fixture-credential';
  const body = { ...loc, properties: { sku: { name: 'Premium', family: 'P', capacity: 1 },
    redisConfiguration: { [binding]: subscription.split('/').at(-1), [key]: value } } };
  const created = await call('PUT', path, body);
  assert.equal(created.status, 201);
  const update = await call('PUT', path, { ...body, properties: { ...body.properties, redisConfiguration: { 'maxmemory-policy': 'allkeys-lru' } } });
  assert.equal(update.status, 200);
  assert.ok(properties(id).redisConfiguration[key] === value);
  assert.equal(properties(id).redisConfiguration[binding], body.properties.redisConfiguration[binding]);
  for (const response of [created, update, await call('GET', path)]) {
    assert.ok(!response.text.includes(value), 'Redis connection string projection');
    assert.equal(response.body.properties.redisConfiguration[binding], body.properties.redisConfiguration[binding]);
  }
  const putConfig = config => call('PUT', path, { ...body, properties: { ...body.properties, redisConfiguration: config } });
  const readConfig = () => properties(id).redisConfiguration;
  const snapshot = structuredClone(properties(id));
  assert.equal((await putConfig({ [binding]: 'other', 'rdb-backup-enabled': 'yes' })).status, 400);
  compareValues(properties(id), snapshot, 'refused Redis update leaves storage unchanged');
  assert.equal((await putConfig({ [binding]: 'other', 'rdb-backup-enabled': 'yes', [key]: 'rotated-fixture' })).status, 200);
  assert.ok(readConfig()[key] === 'rotated-fixture');
  const beforePatch = structuredClone(properties(id));
  const patch = redisConfiguration => call('PATCH', path, { properties: { redisConfiguration } });
  assert.equal((await patch({ [binding]: 'third' })).status, 400);
  compareValues(properties(id), beforePatch, 'The refused patch changed the stored cache.');
  const numbered = { 'aof-storage-connection-string-0': 'first-fixture', 'aof-storage-connection-string-1': 'second-fixture' };
  const empty = { 'aof-storage-connection-string-2': '' };
  const patched = await patch({ [binding]: 'third', 'rdb-backup-enabled': 'no', 'aof-backup-enabled': 'no', [key]: value, ...numbered, ...empty });
  assert.equal(patched.status, 200);
  assert.equal(patched.body.properties.redisConfiguration[binding], 'third');
  for (const credential of [value, ...Object.values(numbered)]) assert.ok(!patched.text.includes(credential));
  compareValues(readConfig(), { [binding]: 'third', 'rdb-backup-enabled': 'no', 'aof-backup-enabled': 'no', [key]: value, ...numbered, ...empty });
  const response = await call('GET', path), read = response.body;
  for (const credential of [value, ...Object.values(numbered)]) assert.ok(!response.text.includes(credential));
  read.properties.redisConfiguration['maxmemory-policy'] = 'allkeys-lru';
  assert.equal((await call('PUT', path, read)).status, 200);
  for (const [field, credential] of Object.entries(numbered)) compareValues(readConfig()[field], credential);
  const beforeMove = structuredClone(properties(id));
  const replacement = { [key]: 'new-rdb-fixture', 'aof-storage-connection-string-0': 'new-aof-zero-fixture',
    'aof-storage-connection-string-1': 'new-aof-one-fixture' };
  const hidden = response => assert.ok([value, 'rotated-fixture', ...Object.values(numbered), ...Object.values(replacement)]
    .every(credential => !response.text.includes(credential)), 'Redis connection string projection');
  for (const write of [putConfig, patch]) {
    for (const mode of [undefined, 'no']) {
      const modes = { 'rdb-backup-enabled': mode, 'aof-backup-enabled': mode };
      for (const config of [
        { [binding]: 'fourth', ...modes },
        { [binding]: null, ...modes },
        { [binding]: 'fourth', ...modes, [key]: replacement[key],
          'aof-storage-connection-string-0': replacement['aof-storage-connection-string-0'], 'aof-storage-connection-string-1': null },
      ]) {
        const refused = await write(config);
        assert.equal(refused.status, 400);
        hidden(refused);
        compareValues(properties(id), beforeMove);
      }
    }
  }
  for (const [write, target] of [[putConfig, 'fourth'], [patch, null]]) {
    const moved = await write({ [binding]: target, ...replacement });
    assert.equal(moved.status, 200);
    hidden(moved);
    assert.equal(readConfig()[binding], target);
    for (const [field, credential] of Object.entries(replacement)) compareValues(readConfig()[field], credential);
  }
}));

test('legacy site and slot mounts keep keys on the first update and stay removed', () => serve(async ({ call, store }) => {
  const version = '?api-version=2023-12-01', plan = provider('Microsoft.Web', 'serverfarms/legacy-mounts');
  const site = provider('Microsoft.Web', 'sites/legacy-mounts');
  const location = loc.location;
  await call('PUT', plan + version, { location, sku: { name: 'S1' }, properties: {} });
  assert.ok((await call('PUT', site + version, { location, properties: { serverFarmId: plan } })).status < 300, 'legacy site setup');
  const slot = site + '/slots/legacy';
  assert.ok((await call('PUT', slot + version, { location, properties: { serverFarmId: plan } })).status < 300, 'legacy slot setup');

  const fields = { type: 'AzureFiles', accountName: 'files', shareName: 'share', mountPath: '/first' };
  const mount = { files: { ...fields, accessKey: 'fixture-mount-key' } };
  const inline = { files: { ...fields, shareName: 'old-share', accessKey: 'fixture-inline-key' } };
  const sent = { files: { ...fields, mountPath: '/updated', accessKey: null } };
  const saved = JSON.parse(JSON.stringify(serializeState(store)));
  for (const target of [site, slot]) {
    const parent = saved.resources.find(entry => entry.key === target.toLowerCase()).value;
    parent.properties.siteConfig = { ...parent.properties.siteConfig, azureStorageAccounts: inline };
    const child = target + '/config/azurestorageaccounts';
    saved.resources.unshift({ key: child.toLowerCase(), value: { ...parent, name: 'azurestorageaccounts', id: child,
      type: parent.type + '/config', properties: { document: mount } } });
  }

  const mountNamedDocument = { ...fields, accessKey: 'fixture-document-key' };
  for (const target of [site, slot]) {
    const config = target + '/config/azurestorageaccounts';
    for (const [legacy, expected] of [
      [{ document: mountNamedDocument }, { document: mountNamedDocument }],
      [{ document: mountNamedDocument, other: mount.files }, { document: mountNamedDocument, other: mount.files }],
      [{ document: { ...mount, optional: null } }, mount],
    ]) {
      const snapshot = structuredClone(saved);
      snapshot.resources.find(entry => entry.key === config.toLowerCase()).value.properties = { ...legacy, optional: null };
      for (let load = 0; load < 2; load += 1) {
        restoreState(store, load === 0 ? snapshot : JSON.stringify(serializeState(store)));
        assert.equal(store.resources.has(config.toLowerCase()), false);
        const listed = await call('POST', config + '/list' + version);
        assert.equal(listed.status, 200);
        compareValues(listed.body.properties, expected);
        const read = await call('GET', target + version);
        assert.equal(read.status, 200);
        assert.ok(!read.text.includes(mountNamedDocument.accessKey) && !read.text.includes(mount.files.accessKey));
      }
    }
    for (const canonical of [undefined, null, {}, inline]) {
      for (const [childMounts, wrapped] of [[mount, false], [mount, true], [{}, false], [{}, true]]) {
        const snapshot = structuredClone(saved);
        const parent = snapshot.resources.find(entry => entry.key === target.toLowerCase());
        const child = snapshot.resources.find(entry => entry.key === config.toLowerCase());
        parent.value.properties.siteConfig.azureStorageAccounts = canonical;
        child.value.properties = wrapped ? { document: childMounts } : childMounts;
        restoreState(store, snapshot);
        assert.equal(store.resources.has(config.toLowerCase()), false, 'The migrated mount child remains.');
        compareValues((await call('POST', config + '/list' + version)).body.properties, childMounts);
      }
    }
    const invalid = structuredClone(saved);
    invalid.resources.find(entry => entry.key === config.toLowerCase()).value.properties = { document: [] };
    restoreState(store, invalid);
    assert.ok(store.resources.has(config.toLowerCase()), 'The invalid child was discarded.');
    const orphan = structuredClone(saved);
    orphan.resources = orphan.resources.filter(entry => entry.key !== target.toLowerCase());
    restoreState(store, orphan);
    assert.ok(store.resources.has(config.toLowerCase()), 'The mount without a parent was discarded.');
    for (const [path, body] of [
      [target, { location, properties: { serverFarmId: plan, siteConfig: { azureStorageAccounts: sent } } }],
      [target + '/config/web', { properties: { azureStorageAccounts: sent } }],
      [config, { properties: sent }],
    ]) {
      restoreState(store, saved);
      assert.equal(store.resources.has(config.toLowerCase()), false, 'legacy mount document retired');
      const updated = await call('PUT', path + version, body);
      assert.equal(updated.status, 200, path);
      assert.ok(!updated.text.includes(mount.files.accessKey), 'mount key hidden on update');
      const mounts = await call('POST', config + '/list' + version);
      assert.ok(mounts.body?.properties.files.accessKey === mount.files.accessKey, path);
      assert.equal(mounts.body.properties.files.mountPath, '/updated');
      restoreState(store, serializeState(store));
      const read = await call('GET', target + version);
      assert.equal(read.status, 200);
      assert.equal(read.body.properties.siteConfig.azureStorageAccounts, null);
      compareValues((await call('POST', config + '/list' + version)).body.properties, mounts.body.properties);
      const before = structuredClone(store.resources.get(target.toLowerCase()));
      assert.equal((await call('PUT', config + version, { properties: [] })).status, 400);
      compareValues(store.resources.get(target.toLowerCase()), before, 'The refused mount change modified the site.');
      await call('PUT', config + version, { properties: {} });
      restoreState(store, serializeState(store));
      compareValues((await call('POST', config + '/list' + version)).body.properties, {}, 'removed mount');
    }
  }
}));

test('IoT round trips enumerate the effective top level once', () => {
  const measure = count => {
    let reads = 0;
    const eventHubs = Array.from({ length: count }, (_, i) => ({ name: String(i), primaryKey: 'fixture-key' }));
    const properties = { routing: { endpoints: { eventHubs } } };
    for (let i = 0; i < count; i++) Object.defineProperty(properties, `setting${i}`, {
      enumerable: true, get() { reads += 1; return true; },
    });
    const sent = { routing: { endpoints: { eventHubs: eventHubs.map(({ name }) => ({ name })) } } };
    const result = withStoredWriteOnly('Microsoft.Devices/IotHubs', { properties: sent }, { properties });
    assert.ok(result.body?.properties.routing.endpoints.eventHubs.every(item => item.primaryKey === 'fixture-key'));
    return reads;
  };
  const small = measure(200), large = measure(400);
  assert.ok(small > 0 && large <= small * 2.2 && large <= 1200, `top level reads: ${small}, ${large}`);
});

test('Data Factory runtime credentials stay masked through ARM, reference and the portal', () => serve(async ({ call, store }) => {
  const version = '?api-version=2018-06-01', factory = provider('Microsoft.DataFactory', 'factories/runtime-masks');
  const linked = factory + '/linkedservices/web', path = linked + version, value = `gs-${randomUUID()}`;
  assert.ok((await call('PUT', factory + version, { ...loc, properties: {} })).status < 300);
  for (const name of ['runtime', 'replacement']) {
    assert.ok((await call('PUT', factory + '/integrationruntimes/' + name + version, { properties: { type: 'Managed' } })).status < 300);
  }
  const credentials = { type: 'SecureString', value };
  const properties = { type: 'HttpServer', connectVia: { type: 'IntegrationRuntimeReference', referenceName: 'runtime',
    parameters: { credentials: [{ key: credentials }] } }, typeProperties: { url: 'https://files.example.test/',
    userName: 'example', authenticationType: 'Basic', password: credentials, enableServerCertificateValidation: false } };
  const saved = await call('PUT', path, { properties });
  const read = await call('GET', path), list = await call('GET', factory + '/linkedservices' + version);
  for (const result of [saved, read, list]) {
    assert.ok(result.status < 300, `Data Factory returned ${result.status}`);
    assert.ok(!result.text.includes(value), 'Data Factory ARM projection');
  }
  const deployment = provider('Microsoft.Resources', 'deployments/runtime-masks') + '?api-version=2022-09-01';
  const reference = await call('PUT', deployment, { properties: { template: {
    resources: [], outputs: { linked: { type: 'object', value: `[reference('${linked}', '2018-06-01')]` } },
  } } });
  assert.equal(reference.body?.properties.provisioningState, 'Succeeded');
  assert.ok(!reference.text.includes(value), 'Data Factory reference projection');
  assert.ok(!JSON.stringify(portalResource({ store, id: linked }).resource).includes(value), 'Data Factory portal projection');
  read.body.properties.typeProperties.enableServerCertificateValidation = true;
  assert.equal((await call('PUT', path, read.body)).status, 200);
  const record = () => store.resources.get(linked.toLowerCase());
  assert.ok(record().properties.typeProperties.password.value === value);
  const omitted = structuredClone(read.body);
  delete omitted.properties.typeProperties.password;
  assert.equal((await call('PUT', path, omitted)).status, 200);
  assert.ok(record().properties.typeProperties.password.value === value);
  const unchanged = structuredClone(record());
  read.body.properties.connectVia.referenceName = 'replacement';
  assert.equal((await call('PUT', path, read.body)).status, 400);
  compareValues(record(), unchanged, 'refused Data Factory update leaves storage unchanged');
  read.body.properties.connectVia.parameters.credentials[0].key = credentials;
  read.body.properties.typeProperties.password = credentials;
  assert.equal((await call('PUT', path, read.body)).status, 200);
  await call('PUT', factory + '/linkedservices/vault' + version, { properties: { type: 'AzureKeyVault',
    typeProperties: { baseUrl: 'https://example.vault.azure.net' } } });
  const keyVault = { type: 'AzureKeyVaultSecret', secretName: 'password', store: { type: 'LinkedServiceReference', referenceName: 'vault' } };
  const put = password => call('PUT', path, { properties: { ...read.body.properties,
    typeProperties: { ...read.body.properties.typeProperties, password } } });
  const dynamic = { ...keyVault, secretName: { type: 'Expression', value: "@concat('pass', 'word')" },
    secretVersion: { type: 'Expression', value: "concat('ver', 'sion')" } };
  assert.equal((await put(dynamic)).status, 200);
  const expressionReference = record().properties.typeProperties.password;
  compareValues(expressionReference, dynamic);
  compareValues(evaluateValue(expressionReference.secretName, {}), 'password');
  compareValues(evaluateValue(expressionReference.secretVersion, {}), 'version');
  assert.equal((await put(credentials)).status, 200);
  const expressionPassword = { type: 'Expression', value: '@concat(' };
  assert.equal((await put(expressionPassword)).status, 200);
  compareValues(record().properties.typeProperties.password, expressionPassword);
  assert.equal((await put(credentials)).status, 200);
  assert.equal((await put(null)).status, 200);
  compareValues(record().properties.typeProperties.password, null);
  assert.equal((await put(credentials)).status, 200);
  const switched = await put(keyVault);
  assert.equal(switched.status, 200);
  compareValues(record().properties.typeProperties.password, keyVault);
  compareValues(switched.body.properties.typeProperties.password, keyVault);
  assert.equal((await put(credentials)).status, 200);
  compareValues(record().properties.typeProperties.password, credentials);
  for (const [index, nothing] of [{ type: 'SecureString' }, { type: 'SecureString', value: null }].entries()) {
    const other = `${factory}/linkedservices/nothing${index}`;
    assert.equal((await call('PUT', other + version, { properties: { ...properties, typeProperties: { ...properties.typeProperties, password: nothing } } })).status, 200);
    const shown = await call('GET', other + version);
    compareValues(shown.body.properties.typeProperties.password, nothing);
    assert.equal((await call('PUT', other + version, shown.body)).status, 200);
    compareValues(store.resources.get(other.toLowerCase()).properties.typeProperties.password, nothing);
  }
  const empty = { type: 'SecureString', value: '' };
  assert.equal((await put(empty)).status, 200);
  const emptyRead = await call('GET', path);
  assert.equal(emptyRead.status, 200);
  emptyRead.body.properties.description = 'Updated description';
  assert.equal((await call('PUT', path, emptyRead.body)).status, 200);
  compareValues(record().properties.typeProperties.password, empty);
  emptyRead.body.properties.typeProperties.url = 'https://other.example.test/';
  const beforeMove = structuredClone(record());
  const refusedMove = await call('PUT', path, emptyRead.body);
  assert.equal(refusedMove.status, 400);
  assert.match(refusedMove.body.error.message, /properties\.connectVia\.parameters/);
  assert.ok(!refusedMove.text.includes(value));
  compareValues(record(), beforeMove);
  emptyRead.body.properties.connectVia.parameters.credentials[0].key = credentials;
  assert.equal((await call('PUT', path, emptyRead.body)).status, 200);
  compareValues(record().properties.typeProperties.password, empty);
  emptyRead.body.properties.typeProperties.password = credentials;
  const rotated = await call('PUT', path, emptyRead.body);
  assert.equal(rotated.status, 200);
  assert.ok(!rotated.text.includes(value));
  compareValues(record().properties.typeProperties.password, credentials);
}));


test('Data Factory credential discovery copies only emitted paths', () => {
  const measure = depth => {
    const step = 'linkedServicePathFixture';
    let branch = { type: 'SecureString', value: 'fixture' };
    for (let i = 0; i < depth; i++) branch = { [step]: i % 2 ? [branch] : branch };
    const properties = { type: 'HttpServer', typeProperties: { url: 'https://example.test/', branch } };
    const read = probe('Microsoft.DataFactory/factories/linkedServices', properties);
    const iterator = Array.prototype[Symbol.iterator];
    let steps = 0;
    Array.prototype[Symbol.iterator] = function () {
      if (this[1] === step) steps += this.length;
      return iterator.call(this);
    };
    try {
      assert.ok(withStoredWriteOnly('Microsoft.DataFactory/factories/linkedServices', { properties: read }, { properties }).body);
    } finally {
      Array.prototype[Symbol.iterator] = iterator;
    }
    return steps;
  };
  const small = measure(32), large = measure(64);
  assert.ok(small > 0 && large <= small * 2.2, `Copied path steps at depths 32 and 64: ${small} and ${large}.`);
});
