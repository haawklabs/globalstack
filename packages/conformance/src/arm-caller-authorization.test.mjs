import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { localIdentity } from '../../azure-control-plane/src/server-support.mjs';
import { armRequestAction, evaluateDelegationCondition } from '../../azure-control-plane/src/arm-authorization.mjs';

const sub = localIdentity.subscriptionId, tenant = localIdentity.tenantId, issuer = 'https://login.example.test/tenant/v2.0';
const role = guid => `/subscriptions/${sub}/providers/Microsoft.Authorization/roleDefinitions/${guid}`;
const roles = { owner: '8e3af657-a8ff-443c-a75c-2fe8c4bcb635', contributor: 'b24988ac-6180-42a0-ab88-20f7382dd24c', reader: 'acdd72a7-3385-48ef-bd42-f606fba81ae7',
  rbacAdmin: 'f58310d9-a9f6-439a-9e8d-f62e7b41a168' };
const group = `/subscriptions/${sub}/resourceGroups/authz`;
// Azure's documented constrained-delegation condition: may assign or remove only the listed roles.
const onlyReader = `((!(ActionMatches{'Microsoft.Authorization/roleAssignments/write'})) OR (@Request[Microsoft.Authorization/roleAssignments:RoleDefinitionId] ForAnyOfAnyValues:GuidEquals {${roles.reader}})) AND ((!(ActionMatches{'Microsoft.Authorization/roleAssignments/delete'})) OR (@Resource[Microsoft.Authorization/roleAssignments:RoleDefinitionId] ForAnyOfAnyValues:GuidEquals {${roles.reader}}))`;

async function fixture(t) {
  const { publicKey, privateKey } = await generateKeyPair('RS256', { modulusLength: 2048 });
  const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
  const store = new ResourceStore();
  const arm = createArmServer({ store, authorization: { trusts: [{ issuer, tenantId: tenant, subscriptionIds: [sub], jwks: { keys: [jwk] } }] } });
  await new Promise(done => arm.listen(0, '127.0.0.1', done));
  t.after(() => new Promise(done => arm.close(done)));
  const token = oid => new SignJWT({ oid, tid: tenant }).setProtectedHeader({ alg: 'RS256', kid: 'k1' }).setIssuer(issuer).setAudience('https://management.azure.com/')
    .setIssuedAt(Math.floor(Date.now() / 1000) - 5).setNotBefore(Math.floor(Date.now() / 1000) - 5).setExpirationTime('10m').sign(privateKey);
  const call = async (bearer, method, path, body, version = '2023-05-01') => { const r = await fetch(`http://127.0.0.1:${arm.address().port}${path}?api-version=${version}`,
    { method, body: body && JSON.stringify(body), headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' } });
    return { status: r.status, body: await r.json().catch(() => null) }; };
  const admin = (method, path, body, version) => call(localIdentity.accessToken, method, path, body, version);
  const grant = (principal, roleGuid, extra = {}) => admin('PUT', `${group}/providers/Microsoft.Authorization/roleAssignments/${randomUUID()}`,
    { properties: { roleDefinitionId: role(roleGuid), principalId: principal, principalType: 'ServicePrincipal', ...extra } }, '2022-04-01');
  assert.ok((await admin('PUT', group, { location: 'westus2' }, '2021-04-01')).status < 300);
  return { call, admin, grant, token, store };
}

const account = `${group}/providers/Microsoft.Storage/storageAccounts/authzdata`;
const accountBody = { location: 'westus2', kind: 'StorageV2', sku: { name: 'Standard_LRS' }, properties: {} };

test('request paths map to Azure RBAC actions and scopes', () => {
  assert.deepEqual(armRequestAction('PUT', account), { scope: account, action: 'Microsoft.Storage/storageAccounts/write' });
  assert.deepEqual(armRequestAction('POST', `${account}/listKeys`), { scope: account, action: 'Microsoft.Storage/storageAccounts/listKeys/action' });
  assert.equal(armRequestAction('DELETE', group).action, 'Microsoft.Resources/subscriptions/resourceGroups/delete');
});

test('the delegation condition allows only the listed roles and fails closed on unsupported syntax', () => {
  const write = id => evaluateDelegationCondition(onlyReader, { action: 'Microsoft.Authorization/roleAssignments/write', requested: { roleDefinitionId: role(id) } });
  assert.equal(write(roles.reader), true);
  assert.equal(write(roles.owner), false);
  assert.equal(evaluateDelegationCondition(onlyReader, { action: 'Microsoft.Authorization/roleAssignments/delete', existing: { roleDefinitionId: role(roles.owner) } }), false);
  assert.equal(evaluateDelegationCondition("@Request[Microsoft.Storage/blobs:path] StringLike 'x*'", { action: 'x' }), false);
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
  const define = permissions => f.store.resources.set(role(custom).toLowerCase(), { id: role(custom), name: custom, type: 'Microsoft.Authorization/roleDefinitions', properties: { permissions } });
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
