import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { localIdentity } from '../../azure-control-plane/src/server-support.mjs';
import { createActivityLog } from '../../azure-control-plane/src/activity-log.mjs';
import { createArmAuthorizer, armRequestAction, evaluateDelegationCondition } from '../../azure-control-plane/src/arm-authorization.mjs';

const sub = localIdentity.subscriptionId, tenant = localIdentity.tenantId, issuer = 'https://login.example.test/tenant/v2.0';
const role = guid => `/subscriptions/${sub}/providers/Microsoft.Authorization/roleDefinitions/${guid}`;
const roles = { owner: '8e3af657-a8ff-443c-a75c-2fe8c4bcb635', contributor: 'b24988ac-6180-42a0-ab88-20f7382dd24c', reader: 'acdd72a7-3385-48ef-bd42-f606fba81ae7',
  rbacAdmin: 'f58310d9-a9f6-439a-9e8d-f62e7b41a168' };
const group = `/subscriptions/${sub}/resourceGroups/authz`;
// Azure's documented constrained-delegation condition: may assign or remove only the listed roles.
const onlyReader = `((!(ActionMatches{'Microsoft.Authorization/roleAssignments/write'})) OR (@Request[Microsoft.Authorization/roleAssignments:RoleDefinitionId] ForAnyOfAnyValues:GuidEquals {${roles.reader}})) AND ((!(ActionMatches{'Microsoft.Authorization/roleAssignments/delete'})) OR (@Resource[Microsoft.Authorization/roleAssignments:RoleDefinitionId] ForAnyOfAnyValues:GuidEquals {${roles.reader}}))`;

async function fixture(t, tenantId = tenant, options = {}) {
  const { publicKey, privateKey } = await generateKeyPair('RS256', { modulusLength: 2048 });
  const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
  const store = new ResourceStore();
  const arm = createArmServer({ store, ...options, authorization: { trusts: [{ issuer, tenantId, subscriptionIds: [sub], jwks: { keys: [jwk] } }] } });
  await new Promise(done => arm.listen(0, '127.0.0.1', done));
  t.after(() => new Promise(done => arm.close(done)));
  const token = (oid, claims = {}) => new SignJWT({ oid, tid: tenantId, ...claims }).setProtectedHeader({ alg: 'RS256', kid: 'k1' }).setIssuer(issuer).setAudience('https://management.azure.com/')
    .setIssuedAt(Math.floor(Date.now() / 1000) - 5).setNotBefore(Math.floor(Date.now() / 1000) - 5).setExpirationTime(claims.exp ?? '10m').sign(privateKey);
  const call = async (bearer, method, path, body, version = '2023-05-01') => { const r = await fetch(path.startsWith('http') ? path : `http://127.0.0.1:${arm.address().port}${path}${path.includes('?') ? '&' : '?'}api-version=${version}`,
    { method, body: body && JSON.stringify(body), headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' } });
    if (method === 'HEAD') return { status: r.status, length: r.headers.get('content-length') };
    return { status: r.status, headers: r.headers, body: await r.json().catch(() => null) }; };
  const admin = (method, path, body, version) => call(localIdentity.accessToken, method, path, body, version);
  const grant = (principal, roleGuid, extra = {}) => admin('PUT', `${group}/providers/Microsoft.Authorization/roleAssignments/${randomUUID()}`,
    { properties: { roleDefinitionId: role(roleGuid), principalId: principal, principalType: 'ServicePrincipal', ...extra } }, '2022-04-01');
  assert.ok((await admin('PUT', group, { location: 'westus2' }, '2021-04-01')).status < 300);
  return { call, admin, grant, token, store };
}

const account = `${group}/providers/Microsoft.Storage/storageAccounts/authzdata`;
const accountBody = { location: 'westus2', kind: 'StorageV2', sku: { name: 'Standard_LRS' }, properties: {} };

test('a group Contributor can poll link writes and interface deletion only with resource access', async t => {
  const { call, admin, grant, token } = await fixture(t);
  const principal = randomUUID(), caller = await token(principal), outsider = await token(randomUUID());
  assert.ok((await grant(principal, roles.contributor)).status < 300);
  const network = group + '/providers/Microsoft.Network';
  const zone = network + '/privateDnsZones/links.example', nic = network + '/networkInterfaces/api';
  const vnet = network + '/virtualNetworks/net', subnet = vnet + '/subnets/default';
  const version = '2023-09-01', dns = '2020-06-01';
  for (const [id, prefix] of [[vnet, '10.0.0.0/16'], [vnet + '2', '10.1.0.0/16']]) {
    assert.ok((await admin('PUT', id, { location: 'westus2', properties: { addressSpace: { addressPrefixes: [prefix] } } }, version)).status < 300);
  }
  assert.ok((await admin('PUT', zone, { location: 'global' }, dns)).status < 300);
  assert.ok((await admin('PUT', subnet, { properties: { addressPrefix: '10.0.0.0/24' } }, version)).status < 300);
  assert.ok((await admin('PUT', nic, { location: 'westus2', properties: {
    ipConfigurations: [{ name: 'ip', properties: { subnet: { id: subnet } } }] } }, version)).status < 300);
  async function poll(response, header = 'azure-asyncoperation') {
    assert.ok([200, 202].includes(response.status));
    const url = response.headers.get(header);
    assert.equal((await call(outsider, 'GET', url)).status, 403);
    return call(caller, 'GET', url);
  }
  const put = id => call(caller, 'PUT', zone + '/virtualNetworkLinks/link',
    { location: 'global', properties: { registrationEnabled: false, virtualNetwork: { id } } }, dns);
  const created = await put(vnet);
  assert.equal((await poll(created)).body.status, 'Succeeded');
  assert.deepEqual((await poll(created, 'location')).body, {});
  const change = await put(vnet + '2');
  const failed = (await poll(change)).body;
  assert.equal(failed.status, 'Failed');
  assert.equal(failed.error.code, 'BadRequest');
  assert.deepEqual((await poll(change, 'location')).body, failed);
  const deleted = await call(caller, 'DELETE', nic, undefined, version);
  assert.equal((await poll(deleted)).body.status, 'Succeeded');
  assert.equal((await poll(deleted, 'location')).status, 200);
  assert.equal((await poll(await call(caller, 'DELETE', zone + '/virtualNetworkLinks/link', undefined, dns))).body.status, 'InProgress');
});

test('request paths map to Azure RBAC actions and scopes', () => {
  const gateway = group + '/providers/Microsoft.Network/virtualNetworkGateways/edge';
  assert.deepEqual(armRequestAction('PATCH', gateway), { scope: gateway, action: 'Microsoft.Network/virtualNetworkGateways/write' });
  assert.deepEqual(armRequestAction('PUT', account), { scope: account, action: 'Microsoft.Storage/storageAccounts/write' });
  assert.deepEqual(armRequestAction('POST', `${account}/listKeys`), { scope: account, action: 'Microsoft.Storage/storageAccounts/listKeys/action' });
  const registry = group + '/providers/Microsoft.ContainerRegistry/registries/orders';
  const hook = registry + '/webhooks/hook1';
  assert.deepEqual(armRequestAction('POST', hook + '/getCallbackConfig'),
    { scope: hook, action: 'Microsoft.ContainerRegistry/registries/webhooks/getCallbackConfig/action' });
  assert.deepEqual(armRequestAction('GET', registry + '/replications'),
    { scope: registry, action: 'Microsoft.ContainerRegistry/registries/replications/read' });
  const table = group + '/providers/Microsoft.DocumentDB/databaseAccounts/acct/tables/orders';
  assert.deepEqual(armRequestAction('PUT', table), { scope: table, action: 'Microsoft.DocumentDB/databaseAccounts/tables/write' });
  assert.equal(armRequestAction('PUT', table + '/throughputSettings/default').action, 'Microsoft.DocumentDB/databaseAccounts/tables/throughputSettings/write');
  const sub = `${group}/providers/Microsoft.ServiceBus/namespaces/ordersbus/topics/orders/subscriptions/audit`;
  const type = 'Microsoft.ServiceBus/namespaces/topics/subscriptions/rules';
  assert.deepEqual(armRequestAction('GET', sub + '/rules'), { scope: sub, action: type + '/read' });
  assert.deepEqual(armRequestAction('PUT', sub + '/rules/region'), { scope: sub + '/rules/region', action: type + '/write' });
  const scope = group + '/providers/Microsoft.Insights/privateLinkScopes/monitor';
  assert.deepEqual(armRequestAction('GET', scope + '/scopedResources'), { scope, action: 'Microsoft.Insights/privateLinkScopes/scopedResources/read' });
  assert.equal(armRequestAction('DELETE', group).action, 'Microsoft.Resources/subscriptions/resourceGroups/delete');
});

for (const child of ['storedProcedures', 'userDefinedFunctions', 'triggers']) test(`${child} authorization preserves a container named providers`, () => {
  const container = `${group}/providers/Microsoft.DocumentDB/databaseAccounts/acct/sqlDatabases/app/containers/providers`;
  const collection = `${container}/${child}`, item = `${collection}/readSettings`;
  const type = `Microsoft.DocumentDB/databaseAccounts/sqlDatabases/containers/${child}`;
  assert.deepEqual(armRequestAction('GET', collection), { scope: container, action: `${type}/read` });
  assert.deepEqual(armRequestAction('PUT', item), { scope: item, action: `${type}/write` });
});

test('the delegation condition allows only the listed roles and fails closed on unsupported syntax', () => {
  const write = id => evaluateDelegationCondition(onlyReader, { action: 'Microsoft.Authorization/roleAssignments/write', requested: { roleDefinitionId: role(id) } });
  assert.equal(write(roles.reader), true);
  assert.equal(write(roles.owner), false);
  assert.equal(evaluateDelegationCondition(onlyReader, { action: 'Microsoft.Authorization/roleAssignments/delete', existing: { roleDefinitionId: role(roles.owner) } }), false);
  assert.equal(evaluateDelegationCondition("@Request[Microsoft.Storage/blobs:path] StringLike 'x*'", { action: 'x' }), false);
  // A comparison whose value the request leaves out is undecided, not true when negated.
  const guid = '99999999-9999-9999-9999-999999999999', user = "@Request[Microsoft.Authorization/roleAssignments:PrincipalType] StringEqualsIgnoreCase 'User'";
  const sent = text => evaluateDelegationCondition(text, { action: 'Microsoft.Authorization/roleAssignments/write', requested: { principalId: guid } });
  const same = `@Request[Microsoft.Authorization/roleAssignments:PrincipalId] GuidEquals ${guid}`.replace(guid, `{${guid}}`);
  for (const [text, held] of [[`${same} OR ${user}`, true], [`${user} OR ${same}`, true], [`${same} AND !(${user})`, false], [user.replace('StringEquals', 'StringNotEquals'), false],
    [`!(${user} OR !(${same}))`, false], [`!(!(${same}) OR ${user})`, false], [`!(!(${same}) AND ${user})`, true]]) assert.equal(sent(text), held, text);
});

test('action patterns match by wildcard only and fail closed past the length bound', async t => {
  const star = '*'.repeat(257);
  const condition = pattern => evaluateDelegationCondition(`ActionMatches{'${pattern}'}`, { action: 'Microsoft.Storage/storageAccounts/read' });
  assert.equal(condition('Microsoft.Storage/*/READ'), true);
  assert.equal(condition('microsoft.storage/(.*)/read'), false);
  assert.equal(condition('*'.repeat(256)), true);
  assert.equal(condition(star), false);
  const read = "ActionMatches{'*/read'}";
  for (const text of [`!(ActionMatches{'${star}'})`, `${read} OR ActionMatches{'${star}'}`, `!(${read} AND ActionMatches{'${star}'})`]) {
    assert.equal(evaluateDelegationCondition(text, { action: 'Microsoft.Storage/storageAccounts/read' }), false, text);
  }
  assert.equal(evaluateDelegationCondition("ActionMatches{'*'}", { action: 'Microsoft.Storage\n/storageAccounts/read' }), false);
  // On a regular expression this pattern does not finish.
  assert.equal(evaluateDelegationCondition(`ActionMatches{'${'*a'.repeat(120)}*b*a'}`, { action: 'a'.repeat(5000) }), false);

  // A stored custom role and its assignment, as a restored state could hold them; the management API refuses a wildcard or notActions on the canonical path.
  const f = await fixture(t), custom = randomUUID();
  const define = permissions => f.store.resources.set(role(custom).toLowerCase(), { id: role(custom), name: custom, type: 'Microsoft.Authorization/roleDefinitions', properties: { assignableScopes: [group], permissions } });
  const as = async permissions => {
    define(permissions);
    const principal = randomUUID(), id = `${group}/providers/Microsoft.Authorization/roleAssignments/${randomUUID()}`;
    f.store.resources.set(id.toLowerCase(), { id, type: 'Microsoft.Authorization/roleAssignments', properties: { scope: group, principalId: principal, roleDefinitionId: role(custom) } });
    return (await f.call(await f.token(principal), 'GET', group, undefined, '2021-04-01')).status;
  };
  assert.equal(await as([{ actions: ['*/read'], notActions: [] }]), 200);
  assert.equal(await as([{ actions: ['*/read'], notActions: ['Microsoft.Resources/*'] }]), 403);
  assert.equal(await as([{ actions: ['*/read'], notActions: [`Microsoft.Compute/${'x'.repeat(240)}`] }]), 403, 'an over-long exclusion takes access away');
  assert.equal(await as([{ actions: [star], notActions: [] }]), 403, 'an over-long action grants nothing');
});

test('a template reads only what its caller may read, and a list function needs its own action', async t => {
  const f = await fixture(t), custom = randomUUID(), principal = randomUUID(), registry = `${group}/providers/Microsoft.ContainerRegistry/registries/authzregistry`;
  assert.ok((await f.admin('PUT', registry, { location: 'westus2', sku: { name: 'Basic' }, properties: { adminUserEnabled: true } }, '2023-07-01')).status < 300);
  f.store.resources.set(role(custom).toLowerCase(), { id: role(custom), name: custom, type: 'Microsoft.Authorization/roleDefinitions', properties: { assignableScopes: [group],
    permissions: [{ actions: ['Microsoft.Resources/deployments/*', 'Microsoft.ContainerRegistry/registries/listCredentials/action'], notActions: [] }] } });
  const id = `${group}/providers/Microsoft.Authorization/roleAssignments/${randomUUID()}`;
  f.store.resources.set(id.toLowerCase(), { id, type: 'Microsoft.Authorization/roleAssignments', properties: { scope: group, principalId: principal, roleDefinitionId: role(custom) } });
  const bearer = await f.token(principal);
  const outputs = async (name, value, caller = bearer) => (await f.call(caller, 'PUT', `${group}/providers/Microsoft.Resources/deployments/${name}`, { properties: { mode: 'Incremental', template: {
    $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#', contentVersion: '1.0.0.0', resources: [], outputs: { value: { type: 'object', value } } } } }, '2021-04-01')).body.properties?.outputs;
  assert.equal((await outputs('list', `[listCredentials('${registry}', '2023-07-01')]`))?.value.value.username, 'authzregistry');
  assert.equal(await outputs('read', `[reference('${registry}', '2023-07-01')]`), undefined);

  const other = `/subscriptions/${sub}/resourceGroups/other`, earlier = `${other}/providers/Microsoft.Resources/deployments/earlier`;
  await f.admin('PUT', other, { location: 'westus2' }, '2021-04-01');
  await f.admin('PUT', earlier, { properties: { mode: 'Incremental', template: { contentVersion: '1.0.0.0', resources: [] } } }, '2021-04-01');
  for (const read of [other, `/subscriptions/${sub}/providers/Microsoft.Resources/resourceGroups/other`, earlier]) {
    assert.equal(await outputs('denied', `[reference('${read}', '2021-04-01')]`), undefined, read);
    assert.equal((await outputs('allowed', `[reference('${read}', '2021-04-01')]`, localIdentity.accessToken)).value.value.provisioningState, 'Succeeded', read);
  }
  // An ID that goes on after the deployment is not that deployment, also for a caller who may read what it names.
  for (const rest of ['operations/x', 'providers/Microsoft.Authorization/locks/x']) assert.equal(await outputs('longer', `[reference('${earlier}/${rest}', '2021-04-01', 'full')]`, localIdentity.accessToken), undefined, rest);
});

test('a custom group reader can read the group but cannot change it', async t => {
  const f = await fixture(t), principal = randomUUID(), caller = await f.token(principal);
  const guid = randomUUID(), definition = `${group}/providers/Microsoft.Authorization/roleDefinitions/${guid}`;
  assert.ok((await f.admin('PUT', definition, { properties: { roleName: 'Group reader', assignableScopes: [group],
    permissions: [{ actions: ['Microsoft.Resources/subscriptions/resourceGroups/read'] }] } }, '2022-04-01')).status < 300);
  assert.ok((await f.grant(principal, guid)).status < 300);
  for (const path of [definition, role(guid), role(roles.reader)]) {
    assert.equal((await f.call(caller, 'GET', path, undefined, '2022-04-01')).status, 403);
  }
  const request = (method, body) => f.call(caller, method, group, body, '2021-04-01');
  const before = await request('GET');
  assert.equal(before.status, 200);
  assert.equal((await request('PUT', { location: 'westus2', tags: { changed: 'yes' } })).status, 403);
  assert.deepEqual(await request('GET'), before);
  assert.equal((await f.call(caller, 'GET', account)).status, 403);
});

test('opt-in authorization keeps the local token as Owner and evaluates other callers by role assignment', async t => {
  const f = await fixture(t), principal = randomUUID(), caller = await f.token(principal);
  assert.ok((await f.admin('PUT', account, accountBody)).status < 300, 'the local token is a subscription Owner');
  const denied = await f.call(caller, 'GET', account);
  assert.equal(denied.status, 403);
  assert.equal(denied.body.error.code, 'AuthorizationFailed');
  assert.match(denied.body.error.message, /Microsoft\.Storage\/storageAccounts\/read/);
  assert.equal((await f.call('not-a-token', 'GET', account)).status, 401);

  assert.ok((await f.grant(principal, roles.reader)).status < 300);
  assert.equal((await f.call(caller, 'GET', account)).status, 200, 'Reader reads');
  const id = group + '/providers/Microsoft.Resources/deployments/example';
  const before = await f.admin('PUT', id, { properties: { template: { resources: [] } } }, '2025-04-01');
  assert.equal(before.status, 201);
  const refused = await f.call(caller, 'POST', id + '/exportTemplate', undefined, '2025-04-01');
  assert.equal(refused.status, 403);
  assert.match(refused.body.error.message, /Microsoft\.Resources\/deployments\/exportTemplate\/action/);
  assert.deepEqual((await f.admin('GET', id, undefined, '2025-04-01')).body, before.body);
  for (const path of ['Microsoft.Cache/redis/r/listKeys', 'Microsoft.AppConfiguration/configurationStores/s/listKeys', 'Microsoft.Devices/IotHubs/h/listkeys']) {
    assert.equal((await f.call(caller, 'POST', group + '/providers/' + path)).status, 403);
  }
  for (const type of ['containerApps', 'jobs']) {
    assert.equal((await f.call(caller, 'POST', `${group}/providers/Microsoft.App/${type}/worker/listSecrets`, undefined, '2025-01-01')).status, 403);
  }
  assert.equal((await f.call(caller, 'PUT', account, accountBody)).status, 403, 'Reader cannot write');

  assert.ok((await f.grant(principal, roles.contributor)).status < 300);
  assert.ok((await f.call(caller, 'PUT', account, accountBody)).status < 300, 'Contributor writes');
  const assignment = await f.call(caller, 'PUT', `${group}/providers/Microsoft.Authorization/roleAssignments/${randomUUID()}`,
    { properties: { roleDefinitionId: role(roles.reader), principalId: randomUUID(), principalType: 'ServicePrincipal' } }, '2022-04-01');
  assert.equal(assignment.status, 403, 'Contributor cannot assign roles');
});

test('a conditioned RBAC administrator can delegate only the allowed roles, including through a deployment', async t => {
  const f = await fixture(t), delegate = randomUUID(), caller = await f.token(delegate);
  assert.ok((await f.grant(delegate, roles.rbacAdmin, { condition: onlyReader, conditionVersion: '2.0' })).status < 300);
  const template = roleGuid => ({ properties: { mode: 'Incremental', template: { $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#', contentVersion: '1.0.0.0',
    resources: [{ type: 'Microsoft.Authorization/roleAssignments', apiVersion: '2022-04-01', name: randomUUID(),
      properties: { roleDefinitionId: `[subscriptionResourceId('Microsoft.Authorization/roleDefinitions', '${roleGuid}')]`, principalId: randomUUID(), principalType: 'ServicePrincipal' } }] } } });
  const allowed = await f.call(caller, 'PUT', `${group}/providers/Microsoft.Resources/deployments/grant-reader`, template(roles.reader), '2021-04-01');
  assert.equal(allowed.status, 403, 'deployments/write itself needs a role that allows it');
  assert.ok((await f.grant(delegate, roles.contributor)).status < 300);
  const reader = await f.call(caller, 'PUT', `${group}/providers/Microsoft.Resources/deployments/grant-reader`, template(roles.reader), '2021-04-01');
  assert.ok(reader.status < 300, JSON.stringify(reader.body));
  assert.equal(reader.body.properties.provisioningState, 'Succeeded');
  const owner = await f.call(caller, 'PUT', `${group}/providers/Microsoft.Resources/deployments/grant-owner`, template(roles.owner), '2021-04-01');
  assert.equal(owner.status, 400);
  assert.equal(owner.body.error.code, 'InvalidTemplateDeployment');
  assert.equal(owner.body.error.details[0].code, 'AuthorizationFailed');
  const direct = await f.call(caller, 'PUT', `${group}/providers/Microsoft.Authorization/roleAssignments/${randomUUID()}`,
    { properties: { roleDefinitionId: role(roles.owner), principalId: randomUUID(), principalType: 'ServicePrincipal' } }, '2022-04-01');
  assert.equal(direct.status, 403, 'a direct Owner assignment is refused too');
});

test('role assignments inside a module that is expanded during the deployment are authorized before they are written', async t => {
  const f = await fixture(t), delegate = randomUUID(), caller = await f.token(delegate);
  assert.ok((await f.grant(delegate, roles.rbacAdmin, { condition: onlyReader, conditionVersion: '2.0' })).status < 300);
  assert.ok((await f.grant(delegate, roles.contributor)).status < 300);
  const schema = { $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#', contentVersion: '1.0.0.0' };
  const identity = "resourceId('Microsoft.ManagedIdentity/userAssignedIdentities', 'authz-module-identity')";
  const template = roleGuid => ({ properties: { mode: 'Incremental', template: { ...schema, resources: [
    { type: 'Microsoft.ManagedIdentity/userAssignedIdentities', apiVersion: '2023-01-31', name: 'authz-module-identity', location: 'westus2' },
    { type: 'Microsoft.Resources/deployments', apiVersion: '2022-09-01', name: 'grant', dependsOn: [`[${identity}]`],
      properties: { mode: 'Incremental', expressionEvaluationOptions: { scope: 'inner' },
        parameters: { principalId: { value: `[reference(${identity}, '2023-01-31').principalId]` } },
        template: { ...schema, parameters: { principalId: { type: 'string' } },
          resources: [{ type: 'Microsoft.Authorization/roleAssignments', apiVersion: '2022-04-01', name: `[guid(resourceGroup().id, parameters('principalId'), '${roleGuid}')]`,
            properties: { roleDefinitionId: `[subscriptionResourceId('Microsoft.Authorization/roleDefinitions', '${roleGuid}')]`, principalId: "[parameters('principalId')]", principalType: 'ServicePrincipal' } }] } } },
  ] } } });
  const assignments = async () => (await f.admin('GET', `${group}/providers/Microsoft.Authorization/roleAssignments`, undefined, '2022-04-01')).body.value
    .filter(item => item.properties.roleDefinitionId.toLowerCase().endsWith(roles.owner)).length;
  const before = await assignments();
  const owner = await f.call(caller, 'PUT', `${group}/providers/Microsoft.Resources/deployments/module-owner`, template(roles.owner), '2022-09-01');
  assert.equal(owner.status, 400, JSON.stringify(owner.body));
  assert.equal(owner.body.error.code, 'InvalidTemplateDeployment');
  assert.equal(owner.body.error.details[0].code, 'AuthorizationFailed');
  assert.equal(await assignments(), before, 'no Owner assignment was written');
  const reader = await f.call(caller, 'PUT', `${group}/providers/Microsoft.Resources/deployments/module-reader`, template(roles.reader), '2022-09-01');
  assert.equal(reader.body?.properties?.provisioningState, 'Succeeded', JSON.stringify(reader.body));
});

test('resource group grants cannot cross a sibling scope and revocation applies to the same token', async t => {
  const f = await fixture(t);
  const principal = randomUUID(), caller = await f.token(principal);
  const other = group + '-sibling';
  assert.ok((await f.admin('PUT', other, { location: 'westus2' }, '2021-04-01')).status < 300);
  const sibling = other + '/providers/Microsoft.Storage/storageAccounts/siblingdata';
  const assignment = group + '/providers/Microsoft.Authorization/roleAssignments/' + randomUUID();
  assert.ok((await f.admin('PUT', assignment, { properties: {
    roleDefinitionId: role(roles.contributor), principalId: principal, principalType: 'ServicePrincipal',
  } }, '2022-04-01')).status < 300);
  assert.ok((await f.call(caller, 'PUT', account, accountBody)).status < 300);
  assert.equal((await f.call(caller, 'PUT', sibling, accountBody)).status, 403);
  assert.equal((await f.admin('GET', sibling)).status, 404);
  assert.ok((await f.admin('DELETE', assignment, undefined, '2022-04-01')).status < 300);
  for (const method of ['GET', 'DELETE']) assert.equal((await f.call(caller, method, account)).status, 403);
  assert.equal((await f.admin('GET', account)).status, 200);
});

test('a group reader cannot check Key Vault names at subscription scope', async t => {
  const f = await fixture(t), principal = randomUUID(), caller = await f.token(principal);
  assert.ok((await f.grant(principal, roles.reader)).status < 300);
  for (const action of ['checkNameAvailability', 'checkMhsmNameAvailability']) {
    const path = `/subscriptions/${sub}/providers/Microsoft.KeyVault/${action}`;
    const body = { name: 'test-vault', type: 'Microsoft.KeyVault/vaults' };
    assert.equal((await f.call(caller, 'POST', path, body, '2023-07-01')).status, 403);
    assert.equal((await f.call(caller, 'POST', '/' + encodeURIComponent(path), body, '2023-07-01')).status, 403);
    assert.equal((await f.admin('POST', path, body, '2023-07-01')).status, 200);
  }
});

test('Contributor can read locks but needs Locks Contributor to administer them', async t => {
  const { call, grant, token } = await fixture(t);
  const principal = randomUUID();
  const bearer = await token(principal);
  const path = group + '/providers/Microsoft.Authorization/locks/keep';
  const body = { properties: { level: 'CanNotDelete' } };
  await grant(principal, roles.contributor);
  assert.equal((await call(bearer, 'PUT', path, body, '2020-05-01')).status, 403);
  assert.equal((await call(bearer, 'GET', path, undefined, '2020-05-01')).status, 404);
  const assigned = await grant(principal, '28bf596f-4eb7-45ce-b5bc-6cf482fec137');
  assert.ok(assigned.status < 300, JSON.stringify(assigned));
  assert.equal((await call(bearer, 'PUT', path, body, '2020-05-01')).status, 201);
  assert.equal((await call(bearer, 'DELETE', path, undefined, '2020-05-01')).status, 200);
});

const accounts = `${group}/providers/Microsoft.Storage/storageAccounts`;
// Every way to send the slashes of a resource path encoded that still names the resource.
const spellings = path => [path, path.replace('storageAccounts/', 'storageAccounts%2F'), path.replace('storageAccounts/', 'storageAccounts%2f'), `/${encodeURIComponent(path)}`, `/%2F${path.slice(1)}`];

test('an encoded slash changes neither the action nor the scope a request is authorized for', async t => {
  const f = await fixture(t);
  assert.ok((await f.admin('PUT', account, accountBody)).status < 300);
  assert.ok((await f.admin('PUT', `${accounts}/authzother`, accountBody)).status < 300);
  const assign = async (scope, guid) => {
    const principal = randomUUID(), id = `${scope}/providers/Microsoft.Authorization/roleAssignments/${randomUUID()}`;
    f.store.resources.set(id.toLowerCase(), { id, type: 'Microsoft.Authorization/roleAssignments', properties: { scope, principalId: principal, roleDefinitionId: role(guid) } });
    return f.token(principal);
  };
  // A stored custom role, as a restored state could hold it: writes to what is below a storage account, and not to the account.
  const custom = randomUUID();
  f.store.resources.set(role(custom).toLowerCase(), { id: role(custom), name: custom, type: 'Microsoft.Authorization/roleDefinitions', properties: { assignableScopes: [group], permissions: [{ actions: ['Microsoft.Storage/storageAccounts/*/write'], notActions: [] }] } });
  const nobody = await f.token(randomUUID()), onAccount = await assign(account, roles.contributor), below = await assign(group, custom);

  const keys = [...spellings(`${account}/listKeys`), `${account}%2FlistKeys`, `${accounts}%2Fauthzdata%2FlistKeys`];
  for (const path of keys) {
    assert.deepEqual(armRequestAction('POST', path), { scope: account, action: 'Microsoft.Storage/storageAccounts/listKeys/action' }, path);
    const denied = await f.call(nobody, 'POST', path);
    assert.deepEqual([denied.status, denied.body.error?.code], [403, 'AuthorizationFailed'], path);
    const listed = await f.call(onAccount, 'POST', path);
    assert.deepEqual([listed.status, listed.body.keys?.length], [200, 2], path);
    assert.equal((await f.call(onAccount, 'POST', path.replace('authzdata', 'authzother'))).status, 403, path);
  }
  for (const path of spellings(account)) {
    for (const [method, body] of [['GET'], ['PUT', accountBody], ['DELETE']]) assert.equal((await f.call(nobody, method, path, body)).status, 403, `${method} ${path}`);
    assert.equal((await f.call(onAccount, 'GET', path)).status, 200, path);
    assert.ok((await f.call(onAccount, 'PUT', path, accountBody)).status < 300, path);
    assert.equal((await f.call(below, 'PUT', path, accountBody)).status, 403, path);
  }
  // Type words first, and a name qualified by its parents, are authorized as the resource they are rewritten to.
  const container = `${account}/blobServices/default/containers/data`;
  for (const path of [container, `${accounts}/blobServices/containers/authzdata/default/data`]) {
    assert.deepEqual(armRequestAction('PUT', path), { scope: container, action: 'Microsoft.Storage/storageAccounts/blobServices/containers/write' }, path);
  }
  const bus = `${group}/providers/Microsoft.ServiceBus/namespaces/bus`;
  assert.deepEqual(armRequestAction('POST', `${bus}/AuthorizationRules/bus%2FRoot/listKeys`), armRequestAction('POST', `${bus}/AuthorizationRules/Root/listKeys`));
  assert.ok((await f.call(onAccount, 'DELETE', `${accounts}%2Fauthzdata`)).status < 300);
  assert.equal((await f.admin('GET', account)).status, 404);
});

test('a request whose action is not known is refused to everyone but the owner', async t => {
  const f = await fixture(t), nobody = await f.token(randomUUID()), principal = randomUUID(), reader = await f.token(principal);
  const id = `/subscriptions/${sub}/providers/Microsoft.Authorization/roleAssignments/${randomUUID()}`;
  f.store.resources.set(id.toLowerCase(), { id, type: 'Microsoft.Authorization/roleAssignments', properties: { scope: `/subscriptions/${sub}`, principalId: principal, roleDefinitionId: role(roles.reader) } });
  const subscription = `/subscriptions/${sub}`;
  for (const path of [`${subscription}/locations`, `${subscription}/providers`, `${subscription}/providers/Microsoft.Storage`, `${group}/resources`]) {
    assert.equal((await f.call(nobody, 'GET', path)).status, 403, path);
    assert.equal((await f.call(reader, 'GET', path)).status, 200, path);
  }
  for (const provider of ['Microsoft.Storage/checkNameAvailability', 'Microsoft.Web/checkNameAvailability', 'Microsoft.Devices/checkNameAvailability']) {
    const path = `${subscription}/providers/${provider}`, body = { name: 'authzfree', type: provider.startsWith('Microsoft.Web') ? 'Microsoft.Web/sites' : 'Microsoft.Storage/storageAccounts' };
    assert.equal((await f.call(nobody, 'POST', path, body)).status, 403, path);
    assert.equal((await f.call(reader, 'POST', path, body)).status, 200, path);
  }
  assert.equal((await f.call(reader, 'POST', `${subscription}/providers/Microsoft.Storage/register`)).status, 403);
  assert.equal((await f.admin('POST', `${subscription}/providers/Microsoft.Storage/register`)).status, 200);
  assert.equal((await f.call(reader, 'POST', account)).status, 403, 'a POST on a resource without an action');
  const tenantPolicy = '/providers/Microsoft.Authorization/policyDefinitions/authz';
  const definition = { properties: { mode: 'All', policyRule: { if: { field: 'type', equals: 'x' }, then: { effect: 'audit' } } } };
  assert.equal((await f.call(reader, 'PUT', tenantPolicy, definition, '2023-04-01')).status, 403);
  assert.ok((await f.admin('PUT', tenantPolicy, definition, '2023-04-01')).status < 300);
  // Reads that belong to no subscription need a valid token only.
  for (const path of ['/subscriptions', '/tenants']) assert.equal((await f.call(nobody, 'GET', path)).status, 200, path);
});

test('a name with an encoded slash or an invalid resource group name is refused and nothing is stored', async t => {
  const f = await fixture(t), nobody = await f.token(randomUUID()), groups = `/subscriptions/${sub}/resourceGroups`;
  for (const name of ['authz%2F', 'a%2Fb', 'ends.', 'has%20space', 'star*', 'q%3Fmark', 'rg%C2%B2', 'x'.repeat(91)]) {
    const answer = await f.admin('PUT', `${groups}/${name}`, { location: 'westus2' }, '2021-04-01');
    assert.deepEqual([answer.status, answer.body.error.code], [400, 'InvalidResourceGroupName'], name);
  }
  const nested = { properties: { mode: 'Incremental', template: { $schema: 'https://schema.management.azure.com/schemas/2018-05-01/subscriptionDeploymentTemplate.json#', contentVersion: '1.0.0.0',
    resources: [{ type: 'Microsoft.Resources/resourceGroups', apiVersion: '2021-04-01', name: 'a/b', location: 'westus2' }] } }, location: 'westus2' };
  await f.admin('PUT', `/subscriptions/${sub}/providers/Microsoft.Resources/deployments/named`, nested, '2021-04-01');
  assert.deepEqual([...f.store.resourceGroups.keys()], [group.toLowerCase()]);
  for (const path of [`/subscriptions/${sub}/providers/Microsoft.Resources/deployments/a%2Fb`, `/subscriptions/${sub}/providers/Microsoft.Authorization/locks/a%2Fb`, `${account}%2F`, `${accounts}%2F%2Fauthzdata`]) {
    for (const token of [localIdentity.accessToken, nobody]) {
      const answer = await f.call(token, 'PUT', path, { location: 'westus2', properties: { level: 'CanNotDelete' } }, '2020-05-01');
      assert.deepEqual([answer.status, answer.body.error.code], [400, 'InvalidRequestUrl'], path);
    }
  }
  for (const name of ['x'.repeat(90), 'A-b_c.(d)', 'größe', 'rg٣']) assert.equal((await f.admin('PUT', `${groups}/${encodeURIComponent(name)}`, { location: 'westus2' }, '2021-04-01')).status, 201, name);
});

test('an action with an argument after it is authorized as the action on the service', async t => {
  const f = await fixture(t), service = `${group}/providers/Microsoft.Search/searchServices/authzsearch`, version = '2023-11-01';
  assert.ok((await f.admin('PUT', service, { location: 'westus2', sku: { name: 'basic' }, properties: {} }, version)).status < 300);
  const contributor = randomUUID(), reader = randomUUID();
  await f.grant(contributor, roles.contributor);
  await f.grant(reader, roles.reader);
  const refused = [await f.token(reader), await f.token(randomUUID())], allowed = await f.token(contributor);
  const created = (await f.admin('POST', `${service}/createQueryKey/first`, undefined, version)).body;
  for (const [method, path, action, status] of [['POST', 'regenerateAdminKey/primary', 'regenerateAdminKey/action', 200], ['POST', 'regenerateAdminKey/secondary', 'regenerateAdminKey/action', 200],
    ['POST', 'regenerateadminkey%2Fprimary', 'regenerateadminkey/action', 200], ['POST', 'createQueryKey/second', 'createQueryKey/action', 200], ['DELETE', `deleteQueryKey/${created.key}`, 'deleteQueryKey/delete', 204]]) {
    assert.deepEqual(armRequestAction(method, `${service}/${path}`), { scope: service, action: `Microsoft.Search/searchServices/${action}` }, path);
    for (const token of refused) assert.equal((await f.call(token, method, `${service}/${path}`, undefined, version)).status, 403, path);
    assert.equal((await f.call(allowed, method, `${service}/${path}`, undefined, version)).status, status, path);
  }
  assert.equal(armRequestAction('POST', `${service}/other/argument`), null);
});

test('a stored group with a name Azure does not allow stays readable, taggable and deletable', async t => {
  const f = await fixture(t), groups = `/subscriptions/${sub}/resourceGroups`;
  for (const name of ['has space', 'ends.', 'x*', 'rg²']) {
    f.store.putResourceGroup(sub, name, { location: 'westus2' });
    const path = `${groups}/${encodeURIComponent(name)}`;
    assert.equal((await f.admin('GET', path, undefined, '2021-04-01')).status, 200, name);
    const tagged = await f.admin('PATCH', path, { tags: { a: '1' } }, '2021-04-01');
    assert.deepEqual([tagged.status, tagged.body.tags], [200, { a: '1' }], name);
    assert.ok((await f.admin('DELETE', path, undefined, '2021-04-01')).status < 300, name);
    assert.equal((await f.admin('PUT', path, { location: 'westus2' }, '2021-04-01')).status, 400, `${name} is not created again`);
  }
});

test('listing Service Bus keys needs a role, and the qualified rule name works only with its slash encoded', async t => {
  const f = await fixture(t), bus = `${group}/providers/Microsoft.ServiceBus/namespaces/authzbus`, rules = `${bus}/AuthorizationRules`;
  assert.ok((await f.admin('PUT', bus, { location: 'westus2', sku: { name: 'Standard' }, properties: {} }, '2021-11-01')).status < 300);
  const principal = randomUUID();
  await f.grant(principal, roles.contributor);
  const contributor = await f.token(principal), nobody = await f.token(randomUUID());
  const encoded = `${rules}/authzbus%2FRootManageSharedAccessKey/listKeys`, literal = decodeURIComponent(encoded);
  for (const path of [encoded, literal]) assert.equal((await f.call(nobody, 'POST', path, undefined, '2021-11-01')).status, 403, path);
  assert.equal((await f.call(contributor, 'POST', encoded, undefined, '2021-11-01')).status, 200);
  // No client is known to send the literal form. It names no action, so only the owner may use it.
  assert.equal(armRequestAction('POST', literal), null);
  assert.equal((await f.call(contributor, 'POST', literal, undefined, '2021-11-01')).status, 403);
});

test('deleted resources and global name checks', async t => {
  const { admin, store } = await fixture(t);
  const providers = `/subscriptions/${sub}/providers`;
  for (const [provider, kind] of [['ApiManagement', 'deletedServices'], ['AppConfiguration', 'deletedConfigurationStores']]) {
    const result = await admin('GET', `${providers}/Microsoft.${provider}/locations/westus2/${kind}/sample`);
    assert.equal(result.status, 404);
    assert.equal(result.body.error.code, 'ResourceNotFound');
  }
  const check = name => admin('POST', providers + '/Microsoft.Devices/checkNameAvailability', { name });
  const head = () => admin('HEAD', '/providers/Microsoft.DocumentDB/databaseAccountNames/sample', undefined, '2024-05-15');
  assert.equal((await check(1)).status, 400);
  assert.deepEqual((await check('sample')).body, { nameAvailable: true });
  assert.deepEqual(await head(), { status: 404, length: '0' });
  for (const type of ['Microsoft.Devices/IotHubs', 'Microsoft.DocumentDB/databaseAccounts']) {
    const id = `${group}/providers/${type}/Sample`;
    store.resources.set(id.toLowerCase(), { type, id, name: 'Sample' });
  }
  const taken = await check('sample');
  assert.equal(taken.body.nameAvailable, false);
  assert.equal(taken.body.reason, 'AlreadyExists');
  assert.ok(taken.body.message);
  assert.deepEqual(await head(), { status: 200, length: '0' });
});

test('repeated assignments scan custom actions once per request', () => {
  const store = new ResourceStore(), roleDefinitionId = role(randomUUID()), principal = randomUUID();
  let scans = 0;
  const actions = ['Microsoft.Resources/subscriptions/resourceGroups/read'];
  store.resources.set(roleDefinitionId.toLowerCase(), { type: 'Microsoft.Authorization/roleDefinitions',
    properties: { assignableScopes: [group], permissions: [{ get actions() { scans++; return actions; } }] } });
  for (let i = 0; i < 100; i++) store.resources.set(randomUUID(), { type: 'Microsoft.Authorization/roleAssignments',
    properties: { scope: group, principalId: principal, roleDefinitionId } });
  const { allowed } = createArmAuthorizer({ store });
  assert.equal(allowed({ principal }, group, armRequestAction('PUT', group).action), false);
  assert.equal(scans, 1);
  assert.equal(allowed({ principal }, group, actions[0]), true);
});

test('deployer and Graph me use the caller verified for role checks', async t => {
  const tenantId = randomUUID(), id = randomUUID();
  const f = await fixture(t, tenantId);
  const user = await f.token(id, { scp: 'User.Read', name: 'Local User', preferred_username: 'user@example.test' });
  const context = 'https://graph.microsoft.com/v1.0/$metadata#users/$entity';
  assert.deepEqual((await f.call(user, 'GET', '/v1.0/me')).body, {
    '@odata.context': context, id, displayName: 'Local User', userPrincipalName: 'user@example.test',
  });
  assert.deepEqual((await f.call(user, 'GET', '/v1.0/me?$select=id')).body, { '@odata.context': context, id });
  const malformed = await Promise.all([null, false, []].map(scp => f.token(id, { scp })));
  for (const token of [localIdentity.accessToken, await f.token(id), ...malformed]) {
    const app = await f.call(token, 'GET', '/v1.0/me');
    assert.equal(app.status, 400);
    assert.equal(app.body.error.message, '/me request is only valid with delegated authentication flow.');
  }

  await f.grant(id, roles.contributor);
  const path = group + '/providers/Microsoft.Resources/deployments/who';
  const schema = { $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#', contentVersion: '1.0.0.0' };
  const template = { ...schema, resources: [{ type: 'Microsoft.Resources/deployments', apiVersion: '2022-09-01', name: 'inner',
    properties: { mode: 'Incremental', expressionEvaluationOptions: { scope: 'inner' }, template: { ...schema, resources: [],
      outputs: { who: { type: 'object', value: '[deployer()]' } } } } }],
    outputs: { objectId: { type: 'string', value: '[deployer().objectId]' } } };
  const body = { properties: { mode: 'Incremental', template } };
  const validation = await f.call(user, 'POST', path + '/validate', body, '2022-09-01');
  assert.equal(validation.status, 200, JSON.stringify(validation.body));
  template.outputs.nested = { type: 'object', value: "[reference('inner').outputs.who.value]" };
  const result = await f.call(user, 'PUT', path, body, '2022-09-01');
  assert.ok(result.status < 300, JSON.stringify(result.body));
  assert.equal(result.body.properties.outputs.objectId.value, id);
  assert.deepEqual(result.body.properties.outputs.nested.value, { objectId: id, tenantId });
  const named = (declaration, value) => ({ properties: { mode: 'Incremental', template: { ...schema, parameters: { __deployer: declaration }, resources: [],
    outputs: { objectId: { type: 'string', value: '[deployer().objectId]' }, given: { type: declaration.type, value: "[parameters('__deployer')]" } } },
  ...(value === undefined ? {} : { parameters: { __deployer: { value } } }) } });
  for (const [declaration, value] of [[{ type: 'string' }, 'ok'], [{ type: 'object', defaultValue: { objectId: 'other', tenantId: 'other' } }, undefined]]) {
    const done = await f.call(user, 'PUT', path, named(declaration, value), '2022-09-01');
    assert.ok(done.status < 300, JSON.stringify(done.body));
    assert.equal(done.body.properties.outputs.objectId.value, id);
    assert.deepEqual(done.body.properties.outputs.given.value, value ?? declaration.defaultValue);
  }
  for (const [method, target] of [['POST', path + '/validate'], ['PUT', path]]) {
    assert.equal((await f.call(user, method, target, named({ type: 'object' }), '2022-09-01')).status, 400);
  }
  const local = await f.admin('PUT', path, body, '2022-09-01');
  assert.deepEqual(local.body.properties.outputs.nested.value, { objectId: localIdentity.objectId, tenantId: localIdentity.tenantId });
});

const activityPath = `/subscriptions/${sub}/providers/Microsoft.Insights/eventtypes/management/values`;
const since = (extra = '') => `eventTimestamp ge '${new Date(Date.now() - 3600000).toISOString()}'${extra}`;
const activity = (call, filter, more = '') => call('GET', `${activityPath}?$filter=${encodeURIComponent(filter)}${more}`, undefined, '2015-04-01');

test('the activity log names the caller of a deployment whose token expired in the queue', async t => {
  const { call, admin, grant, token } = await fixture(t, tenant, { deploymentQueueMs: 2500 });
  const user = randomUUID();
  assert.equal((await grant(user, roles.contributor)).status, 201);
  const short = await token(user, { exp: Math.floor(Date.now() / 1000) + 2 });
  const denied = await call(short, 'PUT', `${group}/providers/Microsoft.Resources/deployments/late`, { properties: { mode: 'Incremental', template: { resources: [] } } }, '2022-09-01');
  assert.equal(denied.status, 403);
  const { value } = (await activity(admin, since(" and resourceProvider eq 'Microsoft.Resources'"))).body;
  assert.deepEqual(value.filter(event => event.resourceId.endsWith('/late')).map(event => event.caller), [user, user]);
});

test('the activity log lists writes, actions and refusals with their caller, newest first', async t => {
  const { call, admin, grant, token, store } = await fixture(t);
  const reader = randomUUID(), readerToken = await token(reader);
  assert.equal((await grant(reader, roles.reader)).status, 201);
  assert.ok((await admin('PUT', account, accountBody)).status < 300);
  const keys = (await admin('POST', `${account}/listKeys`)).body.keys;
  assert.equal((await admin('GET', account)).status, 200);
  assert.equal((await call(readerToken, 'DELETE', account)).status, 403);
  assert.equal((await call('not-a-token', 'DELETE', account)).status, 401);
  await call('not-a-token', 'POST', `${account}/x/oauth2/token`);
  assert.ok(!JSON.stringify((await activity(admin, since())).body).includes('/oauth2'));
  const { status, body } = await activity(admin, since(` and resourceUri eq '${account.toUpperCase()}'`));
  assert.equal(status, 200);
  // These two answers have their code outside an error envelope.
  assert.equal((await admin('PUT', `${group}/providers/Microsoft.Insights/metricAlerts/loud`, { location: 'global', properties: { severity: 9 } }, '2018-03-01')).body.code, 'BadRequest');
  const alerts = (await activity(admin, since(" and resourceProvider eq 'Microsoft.Insights'"))).body.value;
  assert.equal(alerts[0].properties.statusMessage, '{"error":{"code":"BadRequest"}}');
  const plan = await admin('PUT', `${group}/providers/Microsoft.Web/serverfarms/plan`, { location: 'westus2', sku: { name: 'none' } }, '2023-12-01');
  assert.equal(plan.body.Code, 'BadRequest');
  const plans = (await activity(admin, since(" and resourceProvider eq 'Microsoft.Web'"))).body.value;
  assert.equal(plans[0].properties.statusMessage, '{"error":{"code":"BadRequest"}}');
  const type = 'Microsoft.Storage/storageAccounts';
  assert.deepEqual(body.value.map(item => [item.operationName.value, item.eventName.value]), [`${type}/delete`, `${type}/listKeys/action`, `${type}/write`]
    .flatMap(name => [[name, 'EndRequest'], [name, 'BeginRequest']]));
  const [refused, begun, listed] = body.value;
  assert.equal(refused.caller, reader);
  assert.equal(listed.caller, localIdentity.objectId);
  assert.deepEqual([refused.level, refused.status.value, refused.subStatus], ['Error', 'Failed', { value: 'Forbidden', localizedValue: 'Forbidden (HTTP Status Code: 403)' }]);
  assert.equal(refused.properties.statusMessage, '{"error":{"code":"AuthorizationFailed"}}');
  assert.equal(refused.correlationId, begun.correlationId);
  assert.deepEqual([begun.status.value, begun.subStatus.value, begun.level], ['Started', '', 'Informational']);
  assert.deepEqual(listed.authorization, { action: `${type}/listKeys/action`, scope: account });
  assert.equal(listed.resourceGroupName, 'authz');
  assert.equal(listed.resourceType.value, type);
  assert.equal(listed.httpRequest.uri, `https://management.azure.com${account}/listKeys?api-version=2023-05-01`);
  assert.equal(listed.id, `${account}/events/${listed.eventDataId}/ticks/${BigInt(Date.parse(listed.eventTimestamp)) * 10000n + 621355968000000000n}`);
  assert.ok(!JSON.stringify(body).includes(keys[0].value));
  const unnamed = randomUUID();
  assert.equal((await call(await token(unnamed, { upn: ' ' }), 'DELETE', account)).status, 403);
  assert.equal((await activity(admin, since(` and caller eq '${unnamed}'`))).body.value.length, 2);
  // Reading needs a role on the subscription. The assignment above is on the group.
  assert.equal((await activity((...args) => call(readerToken, ...args), since())).status, 403);
  // Nor does a role on the path of the log itself give the log of the subscription.
  const narrow = randomUUID(), nested = `/subscriptions/${sub}/providers/Microsoft.Insights/eventtypes/management`;
  const nestedId = `${nested}/providers/Microsoft.Authorization/roleAssignments/${randomUUID()}`;
  store.resources.set(nestedId, { id: nestedId, type: 'Microsoft.Authorization/roleAssignments', properties: { scope: nested, principalId: narrow, roleDefinitionId: role(roles.reader) } });
  const narrowToken = await token(narrow);
  assert.equal((await activity((...args) => call(narrowToken, ...args), since())).status, 403);
  // What the emulator does not have is not logged, and an action on a provider has no resource type.
  assert.equal((await admin('POST', `${group}/providers/Example.Unknown/widgets/w/invented`)).status, 404);
  assert.equal((await activity(admin, since(" and resourceProvider eq 'Example.Unknown'"))).body.value.length, 0);
  assert.equal((await admin('POST', `/subscriptions/${sub}/providers/Microsoft.Storage/register`, undefined, '2021-04-01')).status, 200);
  const registered = (await activity(admin, since(" and resourceProvider eq 'Microsoft.Storage'"))).body.value[0];
  assert.deepEqual([registered.operationName.value, registered.resourceType.value], ['Microsoft.Storage/register/action', '']);
  // A registration with more path behind it did nothing of what the path says, so it must not look like a success.
  const longer = `/subscriptions/${sub}/providers/Microsoft.Storage/register/demo/providers/Microsoft.Storage/storageAccounts/example/listKeys`;
  assert.ok((await admin('POST', longer)).status >= 400);
  assert.equal((await activity(admin, since(" and status eq 'Succeeded'"))).body.value.filter(event => event.resourceId.includes('/register/')).length, 0);
  // An account and a database with one name do not hide a lock behind them. A database can also be called providers.
  const cosmos = `${group}/providers/Microsoft.DocumentDB/databaseAccounts/one/sqlDatabases`;
  assert.deepEqual(armRequestAction('PUT', `${cosmos}/one/providers/containers/foo`), armRequestAction('PUT', `${cosmos}/providers/containers/foo`));
  const lock = `${group}/providers/Microsoft.DocumentDB/databaseAccounts/one/sqlDatabases/one/providers/Microsoft.Authorization/locks/keep`;
  assert.equal((await admin('PUT', lock, { properties: { level: 'CanNotDelete' } }, '2020-05-01')).status, 404);
  const locks = (await activity(admin, since(" and resourceProvider eq 'Microsoft.Authorization'"))).body.value;
  assert.deepEqual([locks[0].operationName.value, locks[0].resourceId], ['Microsoft.Authorization/locks/write', lock]);
  // So is a lock behind a name that repeats its parent's, even when it is refused.
  const queue = `${group}/providers/Microsoft.ServiceBus/namespaces/abcdef/queues/abcdef/queue/providers/Microsoft.Authorization/locks/keep`;
  assert.ok((await admin('PUT', queue, { properties: { level: 'CanNotDelete' } }, '2020-05-01')).status >= 400);
  assert.equal((await activity(admin, since(" and resourceProvider eq 'Microsoft.Authorization'"))).body.value[0].operationName.value, 'Microsoft.Authorization/locks/write');
  // A namespace called providers can have a topic called Microsoft.demo.
  const topics = `${group}/providers/Microsoft.ServiceBus/namespaces/providers/topics`;
  assert.deepEqual(armRequestAction('PUT', `${topics}/providers/Microsoft.demo/subscriptions/s`), armRequestAction('PUT', `${topics}/Microsoft.demo/subscriptions/s`));
  // The key in the path of a search service is masked, and a lock behind it is still logged as a lock.
  const behind = key => `${group}/providers/Microsoft.Search/searchServices/foo/deleteQueryKey/${key}/providers/Microsoft.Authorization/locks/keep`;
  const hidden = randomUUID();
  await admin('PUT', behind(hidden), { properties: { level: 'CanNotDelete' } }, '2020-05-01');
  await admin('DELETE', behind(hidden), undefined, '2020-05-01');
  const masked = (await activity(admin, since(" and resourceProvider eq 'Microsoft.Authorization'"))).body.value;
  assert.deepEqual([masked[0], masked[2]].map(event => [event.operationName.value, event.resourceId]),
    ['delete', 'write'].map(verb => [`Microsoft.Authorization/locks/${verb}`, behind('******')]));
  assert.ok(!JSON.stringify(masked).includes(hidden));
  // A refusal without a code of its own is logged with the name of its status.
  const hook = `${group}/providers/Microsoft.ContainerRegistry/registries/activitylog`;
  assert.ok((await admin('PUT', hook, { location: 'eastus', sku: { name: 'Standard' } }, '2023-07-01')).status < 300);
  assert.equal((await admin('PUT', `${hook}/webhooks/first`, { location: 'eastus', properties: { actions: ['push'] } }, '2023-07-01')).status, 400);
  assert.equal((await activity(admin, since(` and resourceUri eq '${hook}/webhooks/first'`))).body.value[0].properties.statusMessage, '{"error":{"code":"BadRequest"}}');
  const auditor = randomUUID(), id = `/subscriptions/${sub}/providers/Microsoft.Authorization/roleAssignments/${randomUUID()}`;
  store.resources.set(id, { id, type: 'Microsoft.Authorization/roleAssignments', properties: { scope: `/subscriptions/${sub}`, principalId: auditor, roleDefinitionId: role(roles.reader) } });
  const auditorToken = await token(auditor);
  assert.equal((await activity((...args) => call(auditorToken, ...args), since())).status, 200);
});

test('the activity log filters as recorded and as the Azure CLI asks, and refuses the rest', async t => {
  const { admin } = await fixture(t);
  await admin('PUT', account, accountBody);
  await admin('PUT', account, { ...accountBody, sku: { name: 'None' } });
  const get = (filter, more) => activity(admin, filter, more);
  const count = async filter => { const { status, body } = await get(filter); assert.equal(status, 200, JSON.stringify(body)); return body.value.length; };
  const all = (await get(since())).body.value;
  assert.equal(all.length, 6);
  assert.equal(await count(since(" and resourceGroupName eq 'AUTHZ'")), 6);
  assert.equal(await count(since(" and resourceProvider eq 'microsoft.storage'")), 4);
  assert.equal(await count(since(` and correlationId eq '${all[0].correlationId}'`)), 2);
  // The Azure CLI leaves times unquoted and without a zone, and sends resourceId, caller and status.
  const bare = ms => new Date(Date.now() + ms).toISOString().replace('Z', '000');
  const cli = `eventTimestamp ge ${bare(-3600000)} and eventTimestamp le ${bare(1000)}`;
  assert.equal(await count(cli), 6);
  assert.equal(await count(`${cli} and resourceId eq '${account}' and caller eq '${localIdentity.objectId}' and status eq 'Failed'`), 1);
  assert.equal(await count(`eventTimestamp ge ${bare(-3600000)} and eventTimestamp le ${bare(-1800000)}`), 0);
  const picked = (await get(since(), '&$select=operationName%20,%20status')).body.value[0];
  assert.deepEqual(Object.keys(picked).sort(), ['category', 'eventTimestamp', 'id', 'operationName', 'status', 'submissionTimestamp']);
  assert.equal(picked.eventTimestamp, '0001-01-01T00:00:00');

  const { eventTimestamp } = all[0];
  assert.ok(await count(`eventTimestamp ge ${eventTimestamp}`) > 0);
  const finer = eventTimestamp.replace('Z', '001');
  assert.equal(await count(`eventTimestamp ge ${finer} and eventTimestamp le ${finer}`), 0);
  assert.equal(await count(`eventTimestamp ge ${finer} and eventTimestamp le ${bare(1000)}`), 0);

  const old = 'The start time cannot be more than 90 days in the past.';
  for (const [filter, more, message] of [
    ['', '', 'The filter criteria is not specified.'],
    ["resourceGroupName eq 'authz'", '', old],
    ["eventTimestamp ge '2020-01-01T00:00:00Z'", '', old],
    ['foo eq 1', '', 'The filter property: foo is not supported.'],
    [since(" and color eq 'x'"), '', 'The filter property: color is not supported.'],
    [since(" and resourceGroupName eq 'a' and resourceProvider eq 'b'"), '', 'Only one of these parameters can be specified: EventSource, ResourceProvider, ResourceGroup, ResourceUri.'],
    [since(), '&$select=color', "'color' is not a valid item for $select"],
  ]) {
    const { status, body } = await get(filter, more);
    assert.deepEqual({ status, body }, { status: 400, body: { code: 'BadRequest', message } });
  }
  for (const [filter, more] of [[since(" or status eq 'Failed'")], [since(" and eventChannels eq 'Admin'")], [since(" and status ne 'Failed'")], [since(' and')], ["eventTimestamp ge 'today'"], [since(" and eventTimestamp le '2999-02-30T00:00:00Z'")],
    [since(), '&$top=1'], [since(), '&$select=caller'], [since(), '&$skiptoken=x'], [since(" and status eq 'a' and status eq 'b'")], [since(' and status eq status')]]) {
    assert.equal((await get(filter, more)).status, 501, filter + (more ?? ''));
  }
});

test('the activity log shows a deployment whose resource failed as failed', async t => {
  const { admin } = await fixture(t);
  const template = { $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#', contentVersion: '1.0.0.0',
    resources: [{ type: 'Microsoft.Network/networkInterfaces', apiVersion: '2023-09-01', name: 'nic', location: 'westus2',
      properties: { ipConfigurations: [{ name: 'one', properties: { subnet: { id: `${group}/providers/Microsoft.Network/virtualNetworks/none/subnets/none` } } }] } }] };
  const deployed = await admin('PUT', `${group}/providers/Microsoft.Resources/deployments/broken`, { properties: { mode: 'Incremental', template } }, '2022-09-01');
  assert.equal(deployed.status, 201, JSON.stringify(deployed.body));
  const [ended] = (await activity(admin, since(" and status eq 'Failed'"))).body.value;
  assert.equal(ended.operationName.value, 'Microsoft.Resources/deployments/write');
  assert.equal(ended.properties.statusMessage, '{"error":{"code":"DeploymentFailed"}}');
});

test('deleting a Search query key is logged on the service', async t => {
  const { admin } = await fixture(t);
  const service = `${group}/providers/Microsoft.Search/searchServices/find`;
  await admin('DELETE', `${service}/deleteQueryKey/example`, undefined, '2023-11-01');
  const [ended] = (await activity(admin, since(` and resourceUri eq '${service}'`))).body.value;
  assert.deepEqual([ended.resourceId, ended.resourceType.value], [service, 'Microsoft.Search/searchServices']);
  assert.ok(ended.httpRequest.uri.includes('/deleteQueryKey/******?'));
});

test('the activity log pages without gaps while new events arrive', async t => {
  const { admin } = await fixture(t);
  for (let index = 0; index < 120; index += 1) await admin('DELETE', `${account}${index}`);
  const first = (await activity(admin, since())).body;
  assert.equal(first.value.length, 200);
  const again = new URL(first.nextLink);
  again.searchParams.delete('$skiptoken');
  const proxied = await fetch(again, { headers: { authorization: `Bearer ${localIdentity.accessToken}`, 'x-forwarded-proto': 'https, http' } });
  assert.equal(new URL((await proxied.json()).nextLink).protocol, 'https:');
  await admin('DELETE', `${account}late`);
  const next = new URL(first.nextLink);
  const response = await fetch(next, { headers: { authorization: `Bearer ${localIdentity.accessToken}` } });
  const second = await response.json();
  assert.equal(second.nextLink, undefined);
  const continued = async minutes => {
    next.searchParams.set('$filter', `eventTimestamp ge '${new Date(Date.now() - 90 * 24 * 3600000 - minutes * 60000).toISOString()}'`);
    return (await fetch(next, { headers: { authorization: `Bearer ${localIdentity.accessToken}` } })).status;
  };
  assert.deepEqual([await continued(1), await continued(90)], [200, 400]);
  const ids = [...first.value, ...second.value].map(item => item.eventDataId);
  assert.deepEqual([ids.length, new Set(ids).size], [242, 242]);
});

test('the activity log follows a subscription set after the start', t => {
  const before = process.env.GLOBALSTACK_AZURE_SUBSCRIPTION_ID, other = randomUUID();
  t.after(() => { if (before === undefined) delete process.env.GLOBALSTACK_AZURE_SUBSCRIPTION_ID; else process.env.GLOBALSTACK_AZURE_SUBSCRIPTION_ID = before; });
  process.env.GLOBALSTACK_AZURE_SUBSCRIPTION_ID = other;
  const log = createActivityLog();
  log.record({ url: '/', headers: {}, socket: {} }, { headersSent: true, statusCode: 200, getHeader: () => 'id' }, { method: 'PUT', pathname: `/subscriptions/${other}/resourceGroups/a`, startedAt: Date.now() });
  assert.equal(log.captureSnapshot().entries.length, 1);
});

test('the activity log drops its oldest requests and masks a query key in a path', () => {
  const request = (log, pathname, method = 'DELETE') => log.record({ url: `${pathname}?api-version=1&sig=hidden`, headers: {}, socket: {} }, { headersSent: true, statusCode: 200, getHeader: () => 'id' },
    { method, pathname, startedAt: Date.now() });
  const saved = log => log.captureSnapshot().entries.map(text => JSON.parse(text));
  const few = createActivityLog({ maxRequests: 2 });
  for (const name of ['a', 'b', 'c']) request(few, `${account}${name}`);
  assert.deepEqual(saved(few).map(entry => entry.scope.at(-1)), ['b', 'c']);
  request(few, `${group}/providers/A.B${'/a/b'.repeat(4000)}`);
  assert.deepEqual(saved(few).map(entry => entry.scope.at(-1)), ['b', 'c']);
  const small = createActivityLog({ maxCharacters: 2000 });
  for (let index = 0; index < 20; index += 1) request(small, `${account}${index}`);
  assert.ok(saved(small).length > 0 && small.captureSnapshot().entries.join('').length <= 2000);
  const secret = randomUUID(), search = createActivityLog();
  const service = `${group}/providers/Microsoft.Search/searchServices/find`;
  request(search, `${service}/deleteQueryKey/${secret}`);
  request(search, `${service}/delete%51ueryKey/${secret}`);
  request(search, `${service}/deleteQueryKey/${secret}`, 'PUT');
  request(search, `${service}/deleteQueryKey//${secret}`);
  request(search, `/subscriptions/${sub}/resourceGroups/deleteQueryKey/providers/Microsoft.Storage/storageAccounts/data`);
  assert.equal(saved(search).length, 5);
  assert.equal(saved(search)[4].action, 'Microsoft.Storage/storageAccounts/delete');
  assert.ok(!/hidden/.test(JSON.stringify(saved(search))) && !JSON.stringify(saved(search)).includes(secret));
});
