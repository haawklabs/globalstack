import { createReplayTransport } from './arm-replay-transport.mjs';
import { exportPolicyState } from '../../azure-control-plane/src/azure-policy.mjs';
import { graderResources } from '../../../apps/emulator/grader.mjs';
import { restoreState } from '../../core/src/state-format.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { ResourceStore, listActionResultForResourceId } from '../../core/src/resource-store.mjs';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { evaluateArmExpression, localIdentity } from '../../azure-control-plane/src/server-support.mjs';

const subscription = localIdentity.subscriptionId;
const schema = { $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#', contentVersion: '1.0.0.0' };

async function fixture(t, groupName) {
  const arm = createArmServer({ store: new ResourceStore() });
  await new Promise(done => arm.listen(0, '127.0.0.1', done));
  t.after(() => new Promise(done => arm.close(done)));
  const base = `http://127.0.0.1:${arm.address().port}`, group = `/subscriptions/${subscription}/resourceGroups/${groupName}`;
  const call = async (method, path, body) => { const r = await fetch(`${base}${path}`, { method, body: body && JSON.stringify(body),
    headers: { authorization: `Bearer ${localIdentity.accessToken}`, 'content-type': 'application/json' } }); return { status: r.status, body: await r.json().catch(() => null) }; };
  await call('PUT', `${group}?api-version=2021-04-01`, { location: 'westus2' });
  const deploy = (name, template) => call('PUT', `${group}/providers/Microsoft.Resources/deployments/${name}?api-version=2022-09-01`, { properties: { mode: 'Incremental', template } });
  return { call, group, deploy };
}

const cosmosAccount = (name, kind) => ({ type: 'Microsoft.DocumentDB/databaseAccounts', apiVersion: '2024-11-15', name, location: 'westus2', kind,
  properties: { databaseAccountOfferType: 'Standard', locations: [{ locationName: 'westus2', failoverPriority: 0 }] } });
const registry = (name, adminUserEnabled) => ({ type: 'Microsoft.ContainerRegistry/registries', apiVersion: '2023-07-01', name, location: 'westus2',
  sku: { name: 'Basic' }, properties: { adminUserEnabled } });
const output = value => ({ type: 'string', value: `[${value}]` });

test('listCredentials and listConnectionStrings return Azure result shapes from the resource ID', () => {
  const id = '/subscriptions/s/resourceGroups/g/providers/Microsoft.ContainerRegistry/registries/crshapes01';
  const evaluate = expression => evaluateArmExpression(expression, { __subscriptionId: 's', __resourceGroupName: 'g' });
  const credentials = evaluate(`listCredentials('${id}', '2023-07-01')`);
  assert.equal(credentials.username, 'crshapes01');
  assert.deepEqual(credentials.passwords.map(item => item.name), ['password', 'password2']);
  assert.match(credentials.passwords[0].value, /^[A-Za-z0-9]{84}$/);
  assert.notEqual(credentials.passwords[0].value, credentials.passwords[1].value);
  assert.equal(evaluate("listCredentials(resourceId('Microsoft.ContainerRegistry/registries', 'crshapes01'), '2023-07-01').passwords[1].value"), credentials.passwords[1].value);

  const account = '/subscriptions/s/resourceGroups/g/providers/Microsoft.DocumentDB/databaseAccounts/cosmos-shapes';
  const keys = evaluate(`listKeys('${account}', '2024-11-15')`);
  assert.deepEqual(Object.keys(keys), ['primaryMasterKey', 'secondaryMasterKey', 'primaryReadonlyMasterKey', 'secondaryReadonlyMasterKey']);
  for (const key of Object.values(keys)) assert.equal(Buffer.from(key, 'base64').length, 64);
  assert.equal(new Set(Object.values(keys)).size, 4);
  const sql = evaluate(`listConnectionStrings('${account}', '2024-11-15').connectionStrings`);
  assert.deepEqual(sql.map(item => [item.description, item.keyKind, item.type]), [
    ['Primary SQL Connection String', 'Primary', 'Sql'], ['Secondary SQL Connection String', 'Secondary', 'Sql'],
    ['Primary Read-Only SQL Connection String', 'PrimaryReadonly', 'Sql'], ['Secondary Read-Only SQL Connection String', 'SecondaryReadonly', 'Sql']]);
  assert.equal(sql[0].connectionString, `AccountEndpoint=https://cosmos-shapes.documents.azure.com:443/;AccountKey=${keys.primaryMasterKey};`);
  assert.equal(sql[3].connectionString.includes(keys.secondaryReadonlyMasterKey), true);

  const mongo = listActionResultForResourceId(account, 'listConnectionStrings', { kind: 'MongoDB' }).connectionStrings;
  assert.equal(mongo[0].connectionString,
    `mongodb://cosmos-shapes:${keys.primaryMasterKey}@cosmos-shapes.mongo.cosmos.azure.com:10255/?ssl=true&replicaSet=globaldb&retrywrites=false&maxIdleTimeMS=120000&appName=@cosmos-shapes@`);
  assert.deepEqual(mongo.map(item => item.description), ['Primary MongoDB Connection String', 'Secondary MongoDB Connection String',
    'Primary Read-Only MongoDB Connection String', 'Secondary Read-Only MongoDB Connection String']);
  assert.equal(mongo.every(item => item.type === 'MongoDB'), true);

  assert.throws(() => evaluate("listCredentials(resourceId('Microsoft.Storage/storageAccounts', 'st1'), '2023-05-01')"), { code: 'InvalidTemplate' });
});

test('workspace listKeys supplies the shared key to a managed environment', async () => {
  const store = new ResourceStore(), call = createReplayTransport({ store });
  const group = `/subscriptions/${subscription}/resourceGroups/logs`, location = 'westus2';
  await call('PUT', group + '?api-version=2021-04-01', { location });
  const workspace = { type: 'Microsoft.OperationalInsights/workspaces', name: 'logs01', apiVersion: '2022-10-01', location, properties: {} };
  const id = "resourceId('Microsoft.OperationalInsights/workspaces', 'logs01')";
  const environment = { type: 'Microsoft.App/managedEnvironments', name: 'env', apiVersion: '2025-01-01', location,
    dependsOn: [`[${id}]`], properties: { appLogsConfiguration: { destination: 'log-analytics',
      logAnalyticsConfiguration: { sharedKey: `[listKeys(${id}, '2022-10-01').primarySharedKey]` } } } };
  const deployment = await call('PUT', `${group}/providers/Microsoft.Resources/deployments/logs?api-version=2022-09-01`,
    { properties: { mode: 'Incremental', template: { ...schema, resources: [workspace, environment] } } });
  assert.equal(deployment.body.properties.provisioningState, 'Succeeded');
  const keys = await call('POST', `${group}/providers/${workspace.type}/logs01/sharedKeys?api-version=2022-10-01`);
  const env = store.resources.get(`${group}/providers/${environment.type}/env`.toLowerCase());
  assert.ok(keys.body.primarySharedKey && env.properties.appLogsConfiguration.logAnalyticsConfiguration.sharedKey === keys.body.primarySharedKey);
  assert.ok(!JSON.stringify(deployment.body).includes(keys.body.primarySharedKey));
  const workspaceId = `${group}/providers/${workspace.type}/logs01`;
  const result = evaluateArmExpression(`listKeys('${workspaceId}', '2022-10-01')`, {});
  const key = slot => createHash('sha256').update(`globalstack-listkeys:${workspaceId.toLowerCase()}:${slot}`).digest('base64');
  assert.deepEqual(result, { ...keys.body, primaryKey: key(1), secondaryKey: key(2), key1: key(1), key2: key(2) });
});

test('template list functions agree with the POST routes of the resources the template creates', async t => {
  const f = await fixture(t, 'list-actions');
  const registryId = "resourceId('Microsoft.ContainerRegistry/registries', 'crlistactions01')";
  const accountId = name => `resourceId('Microsoft.DocumentDB/databaseAccounts', '${name}')`;
  const deployed = await f.deploy('list-actions', { ...schema,
    resources: [registry('crlistactions01', true), cosmosAccount('cosmos-list-sql', 'GlobalDocumentDB'), cosmosAccount("[toLower('COSMOS-LIST-MONGO')]", 'MongoDB')],
    outputs: {
      username: output(`listCredentials(${registryId}, '2023-07-01').username`),
      password: output(`listCredentials(${registryId}, '2023-07-01').passwords[0].value`),
      sql: output(`listConnectionStrings(${accountId('cosmos-list-sql')}, '2024-12-01-preview').connectionStrings[0].connectionString`),
      mongo: output(`listConnectionStrings(${accountId('cosmos-list-mongo')}, '2024-12-01-preview').connectionStrings[0].connectionString`),
      key: output(`listKeys(${accountId('cosmos-list-sql')}, '2024-11-15').primaryMasterKey`),
    } });
  assert.equal(deployed.body?.properties?.provisioningState, 'Succeeded', JSON.stringify(deployed.body));
  const outputs = deployed.body.properties.outputs, providers = `${f.group}/providers`;

  const credentials = await f.call('POST', `${providers}/Microsoft.ContainerRegistry/registries/crlistactions01/listCredentials?api-version=2023-07-01`);
  assert.equal(credentials.status, 200);
  assert.deepEqual(Object.keys(credentials.body), ['username', 'passwords']);
  assert.equal(outputs.username.value, 'crlistactions01');
  assert.equal(outputs.username.value, credentials.body.username);
  assert.equal(outputs.password.value, credentials.body.passwords[0].value);

  const sql = `${providers}/Microsoft.DocumentDB/databaseAccounts/cosmos-list-sql`, mongo = `${providers}/Microsoft.DocumentDB/databaseAccounts/cosmos-list-mongo`;
  const sqlStrings = await f.call('POST', `${sql}/listConnectionStrings?api-version=2024-11-15`);
  assert.equal(sqlStrings.status, 200);
  assert.equal(sqlStrings.body.connectionStrings.length, 4);
  assert.equal(outputs.sql.value, sqlStrings.body.connectionStrings[0].connectionString);
  const mongoStrings = await f.call('POST', `${mongo}/listConnectionStrings?api-version=2024-11-15`);
  assert.equal(outputs.mongo.value, mongoStrings.body.connectionStrings[0].connectionString);
  assert.match(outputs.mongo.value, /^mongodb:\/\/cosmos-list-mongo:/);

  const keys = await f.call('POST', `${sql}/listKeys?api-version=2024-11-15`);
  assert.equal(outputs.key.value, keys.body.primaryMasterKey);
  assert.equal(outputs.sql.value, `AccountEndpoint=https://cosmos-list-sql.documents.azure.com:443/;AccountKey=${keys.body.primaryMasterKey};`);
  for (const method of ['POST', 'GET']) {
    const readonly = await f.call(method, `${sql}/readonlykeys?api-version=2024-11-15`);
    assert.deepEqual(readonly.body, { primaryReadonlyMasterKey: keys.body.primaryReadonlyMasterKey, secondaryReadonlyMasterKey: keys.body.secondaryReadonlyMasterKey });
  }

  assert.equal((await f.call('POST', `${providers}/Microsoft.DocumentDB/databaseAccounts/missing/listKeys?api-version=2024-11-15`)).status, 404);
  assert.equal((await f.call('POST', `${providers}/Microsoft.ContainerRegistry/registries/missing/listCredentials?api-version=2023-07-01`)).status, 404);
});

test('listCredentials is refused while the registry admin user is disabled', async t => {
  const f = await fixture(t, 'list-actions-admin');
  const path = `${f.group}/providers/Microsoft.ContainerRegistry/registries/crnoadmin01`;
  const { type: _type, name: _name, apiVersion: _apiVersion, ...body } = registry('crnoadmin01', false);
  assert.equal((await f.call('PUT', `${path}?api-version=2023-07-01`, body)).status < 300, true);
  const refused = await f.call('POST', `${path}/listCredentials?api-version=2023-07-01`);
  assert.equal(refused.status, 400);
  assert.equal(refused.body.error.code, 'UnAuthorizedForCredentialOperations');
});

test('Premium registry retention survives refused updates', async () => {
  const call = createReplayTransport(), group = `/subscriptions/${subscription}/resourceGroups/build`;
  const path = group + '/providers/Microsoft.ContainerRegistry/registries/crbuild1234?api-version=2023-07-01';
  const location = 'northeurope', sku = { name: 'Premium' };
  const properties = (days, status = 'enabled') => ({ policies: { retentionPolicy: { days, status } } });
  await call('PUT', group + '?api-version=2022-09-01', { location });
  const basic = path.replace('crbuild1234', 'crbasic1234');
  const policies = { azureADAuthenticationAsArmPolicy: { status: 'enabled' }, exportPolicy: { status: 'enabled' },
    quarantinePolicy: { status: 'disabled' }, retentionPolicy: {}, trustPolicy: {} };
  const request = { location, sku: { name: 'Basic' }, properties: { policies } };
  const standard = path.replace('crbuild1234', 'crstandard1234');
  assert.ok((await call('PUT', standard, { ...request, sku: { name: 'Standard' } })).status < 300);
  assert.equal((await call('PATCH', standard, { properties: { policies: { retentionPolicy: {} } } })).status, 200);
  assert.equal((await call('PATCH', standard, { properties: properties(14) })).status, 400);
  assert.deepEqual((await call('GET', standard)).body.properties.policies, policies);
  assert.ok((await call('PUT', basic, request)).status < 300);
  assert.equal((await call('PUT', basic, { ...request, properties: properties(14) })).status, 400);
  assert.deepEqual((await call('GET', basic)).body.properties.policies, policies);
  assert.equal((await call('PUT', basic, { location, sku, properties: {} })).status, 200);
  const upgraded = (await call('GET', basic)).body;
  assert.equal(upgraded.sku.name, 'Premium');
  assert.deepEqual(upgraded.properties.policies, policies);
  assert.equal((await call('PUT', basic, { ...request, sku })).status, 200);
  assert.deepEqual((await call('GET', basic)).body.properties.policies, policies);
  const initial = properties(0, 'disabled');
  initial.policies.retentionPolicy.type = 'UntaggedManifests';
  const created = await call('PUT', path, { location, sku, properties: initial });
  assert.deepEqual(created.body.properties.policies, initial.policies);
  assert.equal((await call('PATCH', path, { properties: properties(14) })).status, 200);
  const saved = (await call('GET', path)).body;
  assert.deepEqual(saved.properties.policies, properties(14).policies);
  assert.equal((await call('PATCH', path, { sku: request.sku })).status, 400);
  assert.equal((await call('PATCH', path, { properties: properties(366) })).status, 400);
  assert.equal((await call('PUT', path, { location, sku: { name: 'Basic' }, properties: properties(14) })).status, 400);
  assert.deepEqual((await call('GET', path)).body, saved);
  const clear = { policies: { retentionPolicy: {} } };
  assert.equal((await call('PATCH', path, { sku: request.sku, properties: clear })).status, 200);
  assert.deepEqual((await call('GET', path)).body.properties.policies, clear.policies);
  const replacement = { trustPolicy: {}, retentionPolicy: {} };
  assert.equal((await call('PUT', path, { ...request, properties: { policies: replacement } })).status, 200);
  assert.deepEqual((await call('GET', path)).body.properties.policies, replacement);
});

test('registry scope maps store actions and keep their creation date', async () => {
  const call = createReplayTransport(), group = `/subscriptions/${subscription}/resourceGroups/build`;
  const acr = registry('crbuild1234', false), base = `${group}/providers/${acr.type}/${acr.name}`;
  const maps = base + '/scopeMaps', version = '?api-version=' + acr.apiVersion, item = maps + '/read_1' + version;
  const properties = { description: 'release', actions: ['repositories/releases/content/read', 'repositories/team/api/metadata/delete'] };
  await call('PUT', group + version, { location: acr.location });
  assert.equal((await call('PUT', item, { properties })).status, 404);
  await call('PUT', base + version, acr);
  assert.equal((await call('PUT', maps + '/bad' + version, { properties })).status, 400);
  assert.deepEqual((await call('GET', maps + version)).body.value, []);
  const created = await call('PUT', item, { properties });
  assert.equal(created.status, 201);
  const { creationDate } = created.body.properties;
  assert.ok(Date.parse(creationDate));
  assert.deepEqual(created.body.properties, { ...properties, creationDate, type: 'UserDefined', provisioningState: 'Succeeded' });
  const update = { description: 'gateway', actions: ['gateway/edge/config/read', 'gateway/edge/message/write'] };
  const patched = await call('PATCH', item, { properties: update });
  assert.deepEqual(patched.body.properties, { ...created.body.properties, ...update });
  for (const actions of [[], [1], ['gateway/edge/config/delete'], ['repositories/a/data/read']]) {
    assert.equal((await call('PATCH', item, { properties: { description: 'bad', actions } })).status, 400);
  }
  assert.deepEqual((await call('GET', item)).body, patched.body);
  assert.deepEqual((await call('GET', maps + version)).body.value, [patched.body]);
  assert.equal((await call('DELETE', item)).status, 200);
  assert.equal((await call('GET', item)).status, 404);
  const map = { type: acr.type + '/scopeMaps', name: acr.name + '/read_1', apiVersion: acr.apiVersion, properties };
  await call('PUT', group + '/providers/Microsoft.Resources/deployments/maps?api-version=2022-09-01',
    { properties: { mode: 'Incremental', template: { ...schema, resources: [map] } } });
  assert.deepEqual((await call('GET', item)).body.properties.actions, properties.actions);
});

const childVersion = '?api-version=2023-07-01';
async function registryWith(name, sku) {
  const store = new ResourceStore({ maxRecordBytes: 300000 }), call = createReplayTransport({ store });
  const group = `/subscriptions/${subscription}/resourceGroups/${name}`, base = `${group}/providers/Microsoft.ContainerRegistry/registries/${name}`;
  await call('PUT', group + childVersion, { location: 'westus2' });
  assert.equal((await call('PUT', base + childVersion, { location: 'westus2', sku: { name: sku } })).status, 201);
  return { store, call, group, base, send: (method, path, body) => call(method, base + path + childVersion, body) };
}
const webhookBody = () => ({ location: 'westus2', properties: { serviceUri: `https://example.com/${crypto.randomUUID()}`,
  customHeaders: { 'X-Test': crypto.randomUUID() }, actions: ['push'] } });

test('registry webhooks keep their address and headers for getCallbackConfig alone', async () => {
  const { store, call, base, send } = await registryWith('privatehooks', 'Basic');
  const body = webhookBody(), { serviceUri, customHeaders } = body.properties;
  assert.equal((await send('PUT', 'zz/webhooks/hook1', body)).body.error.code, 'ParentResourceNotFound');
  assert.equal((await send('GET', 'zz/webhooks')).body.error.code, 'ParentResourceNotFound');
  const created = await send('PUT', '/webhooks/hook1', { ...body, sku: 3, kind: {}, identity: 5, properties: { ...body.properties, status: 'x', scope: 5 } });
  assert.equal(created.status, 200);
  assert.equal(created.body.name, 'hook1');
  assert.deepEqual(['sku', 'kind', 'identity'].filter(key => key in created.body), []);
  assert.deepEqual(created.body.properties, { status: 'enabled', scope: '5', actions: ['push'], provisioningState: 'Succeeded' });
  assert.deepEqual((await send('GET', '/webhooks')).body.value, [created.body]);
  for (const path of ['', '/webhooks/hook1/listEvents']) assert.ok(!JSON.stringify((await send(path ? 'POST' : 'GET', path)).body).includes(serviceUri.split('/').at(-1)));

  const patched = await send('PATCH', '/webhooks/hook1', { tags: { a: '1' }, properties: { status: 'disabled', scope: null, customHeaders: null } });
  assert.deepEqual([patched.status, patched.body.tags, patched.body.properties.status, patched.body.properties.scope], [200, { a: '1' }, 'disabled', '5']);
  assert.deepEqual((await send('PATCH', '/webhooks/hook1', { properties: { status: 'x' } })).body, patched.body);
  assert.deepEqual((await send('POST', '/webhooks/hook1/getCallbackConfig')).body, { serviceUri, customHeaders });

  const pings = [];
  for (let i = 0; i < 101; i++) pings.unshift((await send('POST', '/webhooks/hook1/ping')).body.id);
  const events = (await send('POST', '/webhooks/hook1/listEvents')).body.value;
  assert.deepEqual(events.map(event => event.eventRequestMessage.content.id), pings.slice(0, 100));
  assert.ok(!JSON.stringify(events).includes(serviceUri));

  const restored = new ResourceStore(), again = createReplayTransport({ store: restored });
  const state = (await call('GET', '/_globalstack/state')).body;
  assert.throws(() => restoreState(restored, { ...state, registryWebhookEvents: [{ key: base.toLowerCase(), value: {} }] }), { code: 'InvalidStateFile' });
  assert.equal((await again('PUT', '/_globalstack/state', state)).status, 200);
  assert.deepEqual((await again('POST', `${base}/webhooks/hook1/getCallbackConfig${childVersion}`)).body, { serviceUri, customHeaders });
  assert.deepEqual((await again('POST', `${base}/webhooks/hook1/listEvents${childVersion}`)).body.value, events);

  assert.equal((await send('PUT', '/webhooks/hook2', body)).status, 200);
  assert.equal((await send('PUT', '/webhooks/hook3', body)).body.error.code, 'QuotaExceeded');
  assert.equal((await send('PUT', '/webhooks/hook1', body)).status, 200);
  const used = store.records.used, large = { ...body.properties, customHeaders: { 'X-Test': 'x'.repeat(300000) } };
  assert.equal((await send('PUT', '/webhooks/hook2', { ...body, properties: large })).status, 413);
  assert.equal(store.records.used, used);
  assert.equal((await send('DELETE', '/webhooks/hook1')).status, 200);
  for (const action of ['ping', 'getCallbackConfig', 'listEvents']) assert.equal((await send('POST', `/webhooks/hook1/${action}`)).status, 404);
  await send('DELETE', '');
  assert.deepEqual([store.registryWebhooks.size, store.registryWebhookEvents.size], [0, 0]);
});

test('registry webhooks refuse invalid definitions without a change', async () => {
  const { send } = await registryWith('badhooks', 'Standard');
  const body = webhookBody();
  const { body: before } = await send('PUT', '/webhooks/hook1', body);
  for (const [properties, code] of [[{ serviceUri: 'x' }, 'InvalidServiceUri'], ...['ftp://example.com', 'http:example.com', 'https:///example.com', 'https://exam\nple.com', 'https://example.com\0', 'https://example.com\\path'].map(serviceUri => [{ serviceUri }, 'InvalidServiceUri']), [{ serviceUri: {} }],
    [{ actions: [] }, 'MissingRequiredParameter'], [{ actions: 'push' }], [{ actions: ['x'] }, 'InvalidEnumPropertyValue'], [{ actions: [null] }, 'InvalidEnumPropertyValue'],
    [{ customHeaders: 'x' }], [{ customHeaders: { a: 1 } }], [{ customHeaders: { globalstack: 'x' } }], [{ scope: [] }], [{ scope: true }], [{ status: {} }], [{ status: 3 }]]) {
    for (const [method, sent] of [['PUT', { ...body, properties: { ...body.properties, ...properties } }], ['PATCH', { properties }]]) {
      const answer = await send(method, '/webhooks/hook1', sent);
      assert.equal(answer.status, 400, JSON.stringify(properties));
      assert.equal(answer.body.error?.code, code);
    }
  }
  assert.deepEqual((await send('GET', '/webhooks/hook1')).body, before);
  const { location, properties } = body, { serviceUri, actions } = properties;
  for (const [path, sent, status, code] of [['hook2', { location }, 400, 'MissingRequiredParameter'], ['hook2', { properties }, 400, 'LocationRequired'], ['hook2', [], 400, 'InvalidResource'],
    ['hook2', { ...body, tags: 'x' }, 400, 'InvalidResource'], ['hook2', { ...body, properties: 'x' }, 400, 'InvalidResource'],
    ['bad-name', body, 400, 'ResourceNameInvalid'], ['hook2', { ...body, location: 'eastus' }, 404, 'RegistryResourceNotFoundInSpecifiedRegion'],
    ['hook1', { ...body, location: 'eastus' }, 409, 'InvalidResourceLocation'], ['', body, 405, 'MethodNotAllowed']]) {
    const answer = await send('PUT', `/webhooks${path && `/${path}`}`, sent);
    assert.deepEqual([answer.status, answer.body.error?.code], [status, code], path);
  }
  for (const [given, field] of [[{ actions }, 'ServiceUri'], [{ serviceUri }, 'Actions']]) {
    const answer = await send('PUT', '/webhooks/hook2', { location, properties: given });
    assert.deepEqual([answer.status, answer.body.errors], [400, { [`Properties.${field}`]: [`The ${field} field is required.`] }]);
  }
  assert.equal((await send('PATCH', '/webhooks/none1', {})).status, 404);
  assert.equal((await send('GET', '/webhooks')).body.value.length, 1);
});

test('policies judge the callback values of a webhook without showing them', async () => {
  const { store, call, group, send } = await registryWith('hookpolicies', 'Basic');
  const type = 'Microsoft.ContainerRegistry/registries/webhooks', body = webhookBody(), { serviceUri, customHeaders } = body.properties;
  const policyDefinitionId = `/subscriptions/${subscription}/providers/Microsoft.Authorization/policyDefinitions/hooks`, policyVersion = '?api-version=2023-04-01';
  const rule = (conditions, then) => call('PUT', policyDefinitionId + policyVersion, { properties: { mode: 'All',
    policyRule: { if: { allOf: [{ field: 'type', equals: type }, ...conditions] }, then } } });
  const secrets = [serviceUri, customHeaders['X-Test']];
  const deployment = `${group}/providers/Microsoft.Resources/deployments/hooks?api-version=2022-09-01`;
  const deploy = () => call('PUT', deployment, { properties: { mode: 'Incremental', template: { ...schema,
    resources: [{ type, name: 'hookpolicies/hook1', apiVersion: '2023-07-01', ...body }] } } });
  const hides = value => { for (const secret of secrets) assert.ok(!JSON.stringify(value).includes(secret)); };
  await rule([{ field: `${type}/serviceUri`, exists: false }], { effect: 'deny' });
  await call('PUT', `${group}/providers/Microsoft.Authorization/policyAssignments/hooks${policyVersion}`, { properties: { policyDefinitionId } });
  assert.equal((await send('PUT', '/webhooks/hook1', body)).status, 200);
  assert.equal((await send('PATCH', '/webhooks/hook1', { tags: { a: '1' } })).status, 200);
  const { body: before } = await send('GET', '/webhooks/hook1');
  for (const field of ['serviceUri', 'customHeaders', 'customHeaders.X-Test', '.', '*']) {
    await rule([{ value: `[field('${type}/${field}')]`, notEquals: 'other' }, { field: `${type}/${field}`, notEquals: 'other' }], { effect: 'deny' });
    for (const [method, sent] of [['PUT', body], ['PATCH', { tags: { a: '2' } }]]) {
      const denied = await send(method, '/webhooks/hook1', sent);
      assert.equal(denied.status, 403, field);
      hides(denied.body);
    }
    hides((await deploy()).body.error);
  }
  // Defaults count as if they were sent.
  await rule([{ field: `${type}/status`, equals: 'enabled' }, { field: `${type}/scope`, equals: '' }], { effect: 'deny' });
  assert.equal((await send('PUT', '/webhooks/hook1', body)).status, 403);
  await rule([{ field: `${type}/status`, exists: false }], { effect: 'deny' });
  assert.equal((await deploy()).body.properties?.provisioningState, 'Succeeded');
  const modify = (value, operation = { operation: 'addOrReplace', field: 'tags.copy', value }) => rule([], { effect: 'modify', details: { roleDefinitionIds: [`/subscriptions/${subscription}/providers/Microsoft.Authorization/roleDefinitions/b24988ac-6180-42a0-ab88-20f7382dd24c`],
    operations: [operation] } });
  for (const value of [`[field('${type}/serviceUri')]`, `[substring(field('${type}/customHeaders.X-Test'), 1)]`]) {
    await modify(value);
    for (const [method, sent] of [['PUT', { ...body, tags: { a: '1' } }], ['PATCH', {}]]) {
      assert.equal((await send(method, '/webhooks/hook1', sent)).body.error.code, 'GlobalStackPolicyEffectNotSupported');
    }
  }
  assert.deepEqual((await send('GET', '/webhooks/hook1')).body, before);
  // A second policy must not show what the first one copied.
  await modify(`[field('${type}/serviceUri')]`);
  const second = policyDefinitionId + '2', assignment = `${group}/providers/Microsoft.Authorization/policyAssignments/copies${policyVersion}`;
  await call('PUT', second + policyVersion, { properties: { mode: 'All', policyRule: { if: { field: 'tags.copy', exists: true }, then: { effect: 'deny' } } } });
  await call('PUT', assignment, { properties: { policyDefinitionId: second } });
  for (const answer of [await send('PATCH', '/webhooks/hook1', { tags: { a: '2' } }), await deploy()]) {
    assert.match(JSON.stringify(answer.body.error), /RequestDisallowedByPolicy/);
    hides(answer.body.error);
  }
  await modify(null, { operation: 'remove', field: `${type}/status` });
  await call('DELETE', assignment);
  assert.equal((await send('PUT', '/webhooks/hook1', body)).body.error.code, 'GlobalStackPolicyEffectNotSupported');
  await call('PUT', second + policyVersion, { properties: { mode: 'All', policyRule: { if: { field: `${type}/serviceUri`, exists: false }, then: { effect: 'deny' } } } });
  await call('PUT', assignment, { properties: { policyDefinitionId: second } });
  await modify('fixed');
  assert.deepEqual((await send('PATCH', '/webhooks/hook1', {})).body.tags, { a: '1', copy: 'fixed' });
  assert.deepEqual((await send('POST', '/webhooks/hook1/getCallbackConfig')).body, { serviceUri, customHeaders });
  hides(exportPolicyState(store));
  hides([...store.resources.values()]);
});

test('registry replications need Premium and show the home region', async () => {
  const { call, group, base, send } = await registryWith('geocopies', 'Basic');
  const location = 'eastus', body = { location, properties: null };
  assert.equal((await send('PUT', '/replications/eastus', body)).body.error.code, 'ResourceTypeNotSupportedForRegistry');
  assert.equal((await send('DELETE', '/replications/eastus')).status, 204);
  await send('PATCH', '', { sku: { name: 'Premium' } });
  for (const [name, sent, code] of [['eastus', {}, 'LocationRequired'], ['eastus', { location: 'nowhere' }, 'LocationNotAvailableForResourceType'],
    ['home1', { location: 'westus2' }, 'MultipleReplicationsPerRegionNotSupported'], ['westus2', { location: 'westus2' }, 'MultipleReplicationsPerRegionNotSupported'], ['east-us', { location }, 'ResourceNameInvalid'],
    ['eastus', { location, properties: { zoneRedundancy: 'x' } }, 'InvalidZoneRedundancyValue'], ['eastus', { location, properties: { regionEndpointEnabled: 'x' } }]]) {
    const answer = await send('PUT', `/replications/${name}`, sent);
    assert.deepEqual([answer.status, answer.body.error?.code], [400, code]);
  }
  assert.deepEqual((await send('GET', '/replications')).body.value, []);

  const type = 'Microsoft.ContainerRegistry/registries/replications', policyVersion = '?api-version=2023-04-01';
  const policyDefinitionId = `/subscriptions/${subscription}/providers/Microsoft.Authorization/policyDefinitions/home`;
  const assignment = `${group}/providers/Microsoft.Authorization/policyAssignments/home${policyVersion}`;
  for (const condition of [{ field: 'location', equals: 'westus2' }, { field: `${type}/regionEndpointEnabled`, equals: true }]) {
    await call('PUT', policyDefinitionId + policyVersion, { properties: { mode: 'All', policyRule: { if: { allOf: [{ field: 'type', equals: type }, condition] }, then: { effect: 'deny' } } } });
    await call('PUT', assignment, { properties: { policyDefinitionId } });
    assert.equal((await send('PUT', '/replications/eastus', body)).status, 403);
    assert.deepEqual((await send('GET', '/replications')).body.value, []);
  }
  await call('DELETE', assignment);

  const created = await send('PUT', '/replications/eastus', body);
  assert.equal(created.status, 201);
  assert.equal(created.body.properties.status.displayStatus, 'Ready');
  const again = await send('PUT', '/replications/eastus', { ...body, sku: 3, kind: {}, identity: 5 });
  assert.deepEqual([again.status, again.body], [200, created.body]);
  assert.deepEqual((await send('GET', '/replications')).body.value.map(item => item.name), ['eastus', 'westus2']);
  assert.equal((await send('PUT', '/replications/eastus9', body)).body.error.code, 'MultipleReplicationsPerRegionNotSupported');
  assert.equal((await send('PUT', '/replications/westeurope', { location: 'northeurope' })).status, 201);
  const patched = await send('PATCH', '/replications/eastus', { tags: { a: '1' }, properties: { regionEndpointEnabled: false } });
  assert.deepEqual([patched.status, patched.body.tags, patched.body.properties.regionEndpointEnabled], [201, { a: '1' }, false]);
  assert.equal((await send('PATCH', '/replications/eastus', { properties: { status: 'x' } })).status, 501);
  assert.equal((await send('PUT', '/replications/westus2', { location: 'westus2' })).status, 200);

  const hook = { ...webhookBody(), location };
  assert.equal((await send('PUT', '/webhooks/hook1', hook)).status, 200);
  assert.equal((await send('DELETE', '/replications/westus2')).body.error.code, 'HomeReplicationCannotBeDeleted_MultipleReplications');
  assert.equal((await send('PUT', '', { location: 'uksouth', sku: { name: 'Premium' } })).status, 409);
  assert.equal((await send('PATCH', '', { sku: { name: 'Standard' } })).body.error.code, 'Conflict');
  for (const name of ['eastus', 'westeurope']) assert.equal((await send('DELETE', `/replications/${name}`)).status, 202);
  assert.equal((await send('PATCH', '/webhooks/hook1', { properties: { status: 'disabled' } })).body.properties.status, 'disabled');
  const lock = `${base}/replications/westus2/providers/Microsoft.Authorization/locks/keep?api-version=2016-09-01`;
  await call('PUT', lock, { properties: { level: 'CanNotDelete' } });
  assert.equal((await send('PATCH', '', { sku: { name: 'Standard' } })).status, 409);
  await call('DELETE', lock);
  assert.equal((await send('PATCH', '', { sku: { name: 'Standard' } })).status, 200);
  assert.deepEqual((await send('GET', '/replications')).body.value, []);
  for (const name of ['hook2', 'hook3']) await send('PUT', `/webhooks/${name}`, webhookBody());
  assert.equal((await send('PATCH', '', { sku: { name: 'Basic' } })).status, 409);
});

test('a replication may carry the name of the home region', async () => {
  const { send } = await registryWith('homename', 'Premium');
  assert.equal((await send('PUT', '/replications/westus2', { location: 'eastus' })).status, 201);
  assert.equal((await send('PUT', '/replications/other', { location: 'uksouth' })).status, 201);
  assert.deepEqual((await send('GET', '/replications')).body.value.map(item => item.location), ['eastus', 'uksouth']);
  assert.equal((await send('DELETE', '/replications/westus2')).status, 202);
  assert.equal((await send('PATCH', '/replications/other', { tags: { a: '1' } })).status, 201);
  assert.deepEqual((await send('GET', '/replications')).body.value.map(item => item.name), ['other']);
});

test('registry templates deploy webhooks and replications and check them first', async () => {
  const store = new ResourceStore(), call = createReplayTransport({ store, recordDeploymentBodies: true }), group = `/subscriptions/${subscription}/resourceGroups/templates`, apiVersion = '2023-07-01', location = 'westus2';
  const type = 'Microsoft.ContainerRegistry/registries', deployment = `${group}/providers/Microsoft.Resources/deployments/children`;
  const { properties } = webhookBody();
  const resources = [{ type, name: 'templates', apiVersion, location, sku: { name: 'Premium' } },
    { type: `${type}/replications`, name: 'templates/eastus', apiVersion, location: 'eastus', dependsOn: [`[resourceId('${type}', 'templates')]`] },
    { type: `${type}/webhooks`, name: 'templates/hook1', apiVersion, location: 'eastus', properties: { ...properties, scope: 'https://example.com/other' }, dependsOn: [`[resourceId('${type}/replications', 'templates', 'eastus')]`] },
    { type: `${type}/webhooks`, name: 'templates/hook2', apiVersion, location, dependsOn: [`[resourceId('${type}/webhooks', 'templates', 'hook1')]`],
      properties: { ...properties, scope: `[reference(resourceId('${type}/webhooks', 'templates', 'hook1')).status]`,
        serviceUri: `[reference(resourceId('${type}/webhooks', 'templates', 'hook1')).scope]` } }];
  const request = changed => ({ properties: { mode: 'Incremental', template: { ...schema, resources: changed ?? resources } } });
  await call('PUT', group + childVersion, { location });
  const accepted = await call('POST', `${deployment}/whatIf?api-version=2022-09-01`, request());
  assert.equal(accepted.status, 202);
  const poll = new URL(accepted.headers.location);
  const preview = (await call('GET', poll.pathname + poll.search)).body;
  assert.equal(preview.status, 'Succeeded', JSON.stringify(preview.error));
  const registryId = `${group}/providers/${type}/templates`, homeId = `${registryId}/replications/${location}`;
  assert.deepEqual(preview.properties.changes.map(change => [change.resourceId, change.changeType]).sort(), [
    registryId, `${registryId}/replications/eastus`, homeId, `${registryId}/webhooks/hook1`, `${registryId}/webhooks/hook2`,
  ].sort().map(id => [id, 'Create']));
  assert.equal((await call('GET', homeId + childVersion)).status, 404);
  const validate = changed => call('POST', `${deployment}/validate?api-version=2022-09-01`, request(changed));
  for (const [change, code] of [[{ properties: { ...properties, serviceUri: 'x' } }, 'InvalidServiceUri'], [{ properties: { ...properties, scope: {} } }, 'InvalidRequestContent'],
    [{ properties: { ...properties, serviceUri: "[json('\"[bad]\"')]" } }, 'InvalidServiceUri'], [{ name: 'templates/bad-name' }, 'ResourceNameInvalid']]) {
    assert.equal((await validate(resources.slice(0, 3).with(2, { ...resources[2], ...change }))).body.error.details[0].code, code);
  }
  const valid = await validate();
  assert.equal(valid.status, 200, JSON.stringify(valid.body));
  const deployed = await call('PUT', `${deployment}?api-version=2022-09-01`, request());
  assert.equal(deployed.body.properties.provisioningState, 'Succeeded', JSON.stringify(deployed.body));
  const home = await call('GET', homeId + childVersion);
  assert.equal(home.status, 200);
  assert.equal(preview.properties.changes.find(change => change.resourceId === homeId).after.location, home.body.location);
  const { globalstackDeploymentSteps: steps } = graderResources(store, {}).find(item => item.name === 'children').properties;
  assert.equal(steps.find(step => step.id.endsWith('/hook1')).body.properties.actions[0], 'push');
  assert.ok(!JSON.stringify(steps).includes(properties.serviceUri) && !JSON.stringify(steps).includes(properties.customHeaders['X-Test']));
  const hook = `${group}/providers/${type}/templates/webhooks/hook2`;
  assert.equal((await call('GET', hook + childVersion)).body.properties.scope, 'enabled');
  assert.equal((await call('POST', `${hook}/getCallbackConfig${childVersion}`)).body.serviceUri, 'https://example.com/other');
  assert.deepEqual((await call('POST', `${deployment}/exportTemplate?api-version=2022-09-01`)).body.template, request().properties.template);
  await call('PUT', `${group}/providers/${type}/templates/providers/Microsoft.Authorization/locks/keep?api-version=2016-09-01`, { properties: { level: 'ReadOnly' } });
  assert.equal((await call('POST', `${hook}/ping${childVersion}`)).status, 409);
  assert.equal((await call('DELETE', hook + childVersion)).status, 409);
});
