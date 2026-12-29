import { createReplayTransport } from './arm-replay-transport.mjs';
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
