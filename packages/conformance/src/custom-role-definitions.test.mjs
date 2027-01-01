import { createArmAuthorizer } from '../../azure-control-plane/src/arm-authorization.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { Readable } from 'node:stream';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { createArmRequestHandler } from '../../azure-control-plane/src/server.mjs';
import { localIdentity } from '../../azure-control-plane/src/server-support.mjs';
import { restoreState, serializeState } from '../../core/src/state-format.mjs';
import { createStorageDataPlaneRouter } from '../../azure-data-plane/src/storage-router.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';

const { subscriptionId, tenantId } = localIdentity, subscription = `/subscriptions/${subscriptionId}`, one = `${subscription}/resourceGroups/one`, two = `${subscription}/resourceGroups/two`;
const path = (scope, name) => `${scope}/providers/Microsoft.Authorization/roleDefinitions/${name}`;
const roleWriter = 'Microsoft.Authorization/roleDefinitions/*';
const readerRole = 'acdd72a7-3385-48ef-bd42-f606fba81ae7', ownerRole = '8e3af657-a8ff-443c-a75c-2fe8c4bcb635';
const roleType = 'Microsoft.Authorization/roleDefinitions', roleApi = '2022-04-01', resourceApi = '2021-04-01';
const roleResource = (name, request) => ({ type: roleType, apiVersion: roleApi, name, ...request });
const assignmentPath = (scope, name = randomUUID()) => `${scope}/providers/Microsoft.Authorization/roleAssignments/${name}`;
const readGroup = (call, scope = one) => call('GET', scope, undefined, resourceApi);

async function respond(handle, req) {
  let status, payload;
  await handle(req, { req, setHeader() {}, writeHead(code) { status = code; return this; }, end(bytes) { payload = bytes; } });
  return { status, payload };
}

async function fixture() {
  const pair = await generateKeyPair('RS256'), issuer = 'https://roles.globalstack.test/', store = new ResourceStore();
  const trust = { issuer, tenantId, subscriptionIds: [subscriptionId], jwks: { keys: [{ ...await exportJWK(pair.publicKey), kid: 'roles', alg: 'RS256', use: 'sig' }] } };
  const handle = createArmRequestHandler({ store, authorization: { trusts: [trust] } });
  const call = bearer => async (method, id, body, version = roleApi, provisioningFault) => {
    const req = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), {
      method, url: `${id}?api-version=${version}`, headers: { host: 'localhost', authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
      socket: { remoteAddress: '127.0.0.1' }, provisioningFault,
    });
    const { status, payload } = await respond(handle, req);
    return { status, body: payload?.length ? JSON.parse(payload) : null };
  };
  const admin = call(localIdentity.accessToken);
  const createGroup = async group => await expectStatus(admin('PUT', group, { location: 'eastus' }, resourceApi), 201);
  for (const group of [one, two]) await createGroup(group);
  const assign = async (principalId, guid, scope) => {
    const id = assignmentPath(scope);
    await expectStatus(admin('PUT', id, { properties: { principalId, roleDefinitionId: path(subscription, guid) } }), 201);
    return id;
  };
  const token = (principal, audience) => new SignJWT({ tid: tenantId, oid: principal, appid: principal }).setProtectedHeader({ alg: 'RS256', kid: 'roles' }).setIssuer(issuer).setAudience(audience)
    .setIssuedAt().setNotBefore('-10s').setExpirationTime('5m').sign(pair.privateKey);
  const as = async principal => call(await token(principal, 'https://management.azure.com'));
  return { store, admin, assign, as, trust, token, createGroup };
}
const expectStatus = async (request, expected) => {
  const result = await request;
  assert.equal(result.status, expected, JSON.stringify(result.body));
};
const roleTest = (name, run) => test(name, async t => run(await fixture(), t));
const body = (assignableScopes, permissions = [{ actions: ['Microsoft.Storage/storageAccounts/read'] }], extra = {}) => ({ properties: { roleName: 'Custom', assignableScopes, permissions, ...extra } });

roleTest('a custom role keeps its scopes, its four lists and its permission blocks', async ({ admin }) => {
  const name = randomUUID();
  const permissions = [{ actions: ['Microsoft.Storage/*', '*/read'], notActions: ['Microsoft.Storage/storageAccounts/delete'], dataActions: ['Microsoft.Storage/storageAccounts/blobServices/containers/blobs/*'],
    notDataActions: ['Microsoft.Storage/storageAccounts/blobServices/containers/blobs/delete'] }, { actions: [], notActions: [], dataActions: ['Microsoft.CognitiveServices/accounts/ContentSafety/text:analyze/action'], notDataActions: [] }];
  await expectStatus(admin('PUT', path(subscription, name), body([subscription, one], permissions, { description: 'All four lists' })), 201);
  for (const scope of [subscription, one, two]) {
    const { properties } = (await admin('GET', path(scope, name))).body;
    assert.deepEqual([properties.assignableScopes, properties.permissions, properties.type, properties.description], [[subscription, one], permissions, 'CustomRole', 'All four lists']);
  }
  const { body: narrowed } = await admin('PUT', path(one, name), body([one]));
  assert.deepEqual(narrowed.properties.permissions, [{ actions: ['Microsoft.Storage/storageAccounts/read'], notActions: [], dataActions: [], notDataActions: [] }]);
  for (const [method, status] of [['DELETE', 200], ['GET', 404], ['DELETE', 204]]) {
    assert.equal((await admin(method, path(subscription, name))).status, status, method);
  }
});

roleTest('each spelling of a path names the same role for the check and for the change', async ({ store, admin, assign, as, createGroup }) => {
  const principal = randomUUID(), group = `${subscription}/resourceGroups/équipe`;
  await createGroup(group);
  await assign(principal, readerRole, subscription);
  const reader = await as(principal), stored = () => [...store.resources.keys()].filter(key => key.includes('/roledefinitions/'));
  const spellings = { literal: id => id, 'an encoded letter': id => id.replace(/a(?=[^/]*$)/, '%61'), 'an encoded letter of the group': id => id.replace('quipe', '%71uipe'), 'encoded non-ASCII': id => id.replaceAll('é', '%C3%A9'),
    'encoded in lower case': id => id.replaceAll('é', '%c3%a9'), 'an encoded type': id => id.replace('roleDefinitions', 'role%44efinitions'), 'mixed case': id => id.replace('subscriptions', 'SubScriptions').replace('quipe', 'QUIPE').replace(/[^/]+$/, name => name.toUpperCase()) };
  for (const scope of [subscription, group]) for (const [what, spell] of Object.entries(spellings)) {
    const name = `a${randomUUID().slice(1)}`, literal = path(scope, name), spelled = spell(literal), key = path(subscription, name).toLowerCase();
    const answers = async (...request) => { const { status, body: answer } = await admin(...request); return [status, answer?.name?.toLowerCase() ?? answer?.error?.code, stored()]; };
    assert.deepEqual(await answers('PUT', spelled, body([group])), [201, name, [key]], `${what}: PUT`);
    assert.deepEqual(await answers('PUT', literal, body([group])), [201, name, [key]], `${what}: PUT again`);
    assert.deepEqual(await answers('GET', spelled), [200, name, [key]], `${what}: GET`);
    for (const method of ['PUT', 'DELETE']) assert.deepEqual([(await reader(method, spelled, method === 'PUT' ? body([group]) : undefined)).status, stored()], [403, [key]], `${what}: ${method} without the right`);
    assert.deepEqual(await answers('DELETE', spelled), [200, name, []], `${what}: DELETE`);
    assert.deepEqual(await answers('DELETE', spelled), [204, undefined, []], `${what}: DELETE of nothing`);
  }
});

roleTest('a built-in role is not deleted at any scope', async ({ admin }) => {
  for (const scope of [subscription, one]) {
    assert.equal((await admin('DELETE', path(scope, ownerRole))).status, 501, scope);
    await expectStatus(admin('GET', path(scope, ownerRole)), 200);
  }
});

roleTest('a custom role without permissions is stored as it is', async ({ admin }) => {
  for (const scope of [subscription, one]) {
    const made = await admin('PUT', path(scope, randomUUID()), body([one], []));
    assert.deepEqual([made.status, made.body.properties.permissions], [201, []]);
  }
});

const invalidVersion = ({ status, body }) => assert.deepEqual([status, body.error.code], [404, 'InvalidResourceType']);

roleTest('a role definition that Azure refuses is refused', async ({ admin, store }) => {
  for (const [what, request] of [['a wildcard scope', body([`${subscription}/resourceGroups/*`])], ['the root scope', body(['/'])], ['a resource scope', body([`${one}/providers/Microsoft.Storage/storageAccounts/x`])],
    ['two wildcards in an action', body([one], [{ actions: ['Microsoft.*/storageAccounts/*'] }])], ['an unknown list', body([one], [{ actions: ['*/read'], condition: 'x' }])],
    ['an action without a provider', body([one], [{ actions: ['bogus'] }])], ['a provider without an operation', body([one], [{ actions: ['Microsoft.Storage'] }])], ['an exclusion without a provider', body([one], [{ actions: ['*'], notActions: ['bogus/read'] }])],
    ['a subscription that is no GUID', body([`/subscriptions/${'-'.repeat(36)}`])], ['another subscription', body([`/subscriptions/${randomUUID()}`])], ['a built-in type', body([one], undefined, { type: 'BuiltInRole' })]]) {
    for (const scope of [subscription, one]) assert.equal((await admin('PUT', path(scope, randomUUID()), request)).status, 501, what);
  }
  for (const wrong of [body([one], [{ actions: [1] }]), body([one], undefined, { roleName: 'x'.repeat(513) })]) {
    const refused = await admin('PUT', path(subscription, randomUUID()), wrong);
    assert.deepEqual([refused.status, refused.body.error.code], [400, 'InvalidRequestContent']);
  }
  assert.equal((await admin('PUT', path(subscription, randomUUID()), { properties: { permissions: [] } })).body.error.code, 'MissingAssignableScopes');
  await expectStatus(admin('PUT', path(subscription, readerRole), body([one])), 409);
  const id = path(subscription, randomUUID());
  invalidVersion(await admin('PUT', id, body([one]), '1999-01-01'));
  assert.equal(store.resources.has(id.toLowerCase()), false);
});

roleTest('named role definitions use the same API version errors in both scopes', async ({ admin }) => {
  const request = body([one]);
  for (const scope of [subscription, one]) {
    const id = path(scope, randomUUID()), missing = await admin('PUT', id, request, '');
    assert.deepEqual([missing.status, missing.body.error.code, missing.body.error.message], [
      400, 'MissingApiVersionParameter', 'The api-version query parameter (?api-version=) is required for all requests.',
    ]);
    await expectStatus(admin('PUT', id, request), 201);
    for (const method of ['GET', 'DELETE', 'PUT']) invalidVersion(await admin(method, id, method === 'PUT' ? request : undefined, '1999-01-01'));
    await expectStatus(admin('GET', id), 200);
  }
});

for (const [scope, label] of [[subscription, 'subscription'], [one, 'group']]) roleTest(
  `direct and template updates change live management and Blob grants at ${label} scope`, async ({ store, admin, assign, as, trust, token }, t) => {
    const name = randomUUID(), id = path(scope, name), accountName = 'rolesdata', containerName = 'data', blobName = 'key';
    const resourceId = `${one}/providers/Microsoft.Storage/storageAccounts/${accountName}`;
    const storage = createStorageDataPlaneRouter({ store, tokenTrusts: [trust] });
    storage.registerStorageAccount({ accountName, resourceId });
    storage.registerContainer({ accountName, containerName });
    storage.serviceWriteBlob({ accountName, containerName, blobName, body: Buffer.from('value') });
    const handleBlob = storage.blobHandler();
    const write = 'Microsoft.Authorization/roleDefinitions/write';
    const read = 'Microsoft.Resources/subscriptions/resourceGroups/read';
    const blobRead = 'Microsoft.Storage/storageAccounts/blobServices/containers/blobs/read';
    const narrow = body([scope], [{ actions: [write] }]);
    const wide = body([scope], [{ actions: [write, read], dataActions: [blobRead] }]);
    await expectStatus(admin('PUT', id, narrow), 201);
    const callers = [];
    for (const principal of [randomUUID(), randomUUID()]) {
      const grant = await assign(principal, name, scope), caller = await as(principal);
      const headers = { host: `${accountName}.blob.core.windows.net`, authorization: `Bearer ${await token(principal, 'https://storage.azure.com')}` };
      callers.push({ caller, grant, blobRequest: { method: 'GET', url: `/${containerName}/${blobName}`, headers } });
    }
    const check = async expected => {
      for (const { caller, blobRequest } of callers) {
        assert.equal((await readGroup(caller)).status, expected);
        assert.equal((await respond(handleBlob, blobRequest)).status, expected);
      }
    };
    for (const viaTemplate of [false, true]) await t.test(viaTemplate ? 'Template deployment' : 'Direct PUT', async () => {
      await check(403);
      for (const [request, expected] of [[wide, 200], [narrow, 403]]) {
        if (viaTemplate) succeeded(await deploy(admin, scope, 'roles', [roleResource(name, request)]));
        else await expectStatus(callers[0].caller('PUT', id, request), 201);
        await check(expected);
      }
    });
    for (const { grant } of callers) {
      const refused = await admin('DELETE', id);
      assert.deepEqual([refused.status, refused.body.error?.code], [400, 'RoleDefinitionHasAssignments']);
      await expectStatus(admin('DELETE', grant), 200);
    }
    await expectStatus(admin('DELETE', id), 200);
  },
);

function linkedFailure({ status, body }, missing) {
  assert.deepEqual([status, body.error?.code], [403, 'LinkedAuthorizationFailed'], JSON.stringify(body));
  assert.ok(body.error.message.includes(missing), body.error.message);
}

roleTest('updating an assigned role requires write access at every old and new scope', async ({ admin, assign, as }) => {
  const principal = randomUUID(), name = randomUUID(), id = path(one, name);
  const writable = scopes => body(scopes, [{ actions: ['Microsoft.Authorization/roleDefinitions/write'] }]);
  await expectStatus(admin('PUT', id, writable([one])), 201);
  const grant = await assign(principal, name, one), caller = await as(principal);
  const refuse = async (scopes, missing) => {
    const previous = (await admin('GET', id)).body;
    linkedFailure(await caller('PUT', id, body(scopes)), missing);
    assert.deepEqual((await admin('GET', id)).body, previous);
  };
  await refuse([one, two], two);
  await expectStatus(admin('PUT', id, writable([one, two])), 201);
  await refuse([one], two);
  await expectStatus(admin('PUT', id, writable([two])), 201);
  await expectStatus(admin('GET', grant), 200);
  await expectStatus(caller('PUT', id, body([one])), 403);
});

roleTest('malformed stored assignable scopes return a request error', async ({ store, admin, assign, as }) => {
  const principal = randomUUID();
  await assign(principal, ownerRole, subscription);
  const owner = await as(principal);
  for (const assignableScopes of [123, [123]]) {
    const id = path(subscription, randomUUID()), key = id.toLowerCase(), properties = { assignableScopes };
    store.resources.set(key, { id, type: 'Microsoft.Authorization/roleDefinitions', properties });
    for (const call of [admin, owner]) for (const [method, request] of [['PUT', body([one])], ['DELETE', undefined]]) {
      const refused = await call(method, id, request);
      assert.deepEqual([refused.status, refused.body.error?.code], [400, 'InvalidRequestContent']);
      assert.equal(store.resources.get(key).properties, properties);
    }
  }
});

roleTest('writing or deleting a role definition needs the permission at every assignable scope, old and new', async ({ admin, assign, as }) => {
  const principal = randomUUID(), writer = randomUUID(), caller = await as(principal);
  await admin('PUT', path(subscription, writer), body([subscription], [{ actions: [roleWriter, 'Microsoft.Storage/storageAccounts/read'] }]));
  await assign(principal, writer, one);
  const name = randomUUID(), wide = [{ actions: ['*'] }];
  const refused = async (method, id, request, missing) => linkedFailure(await caller(method, id, request), `linked scope(s) '${missing}'`);
  await refused('PUT', path(one, name), body([one, two]), two);
  await refused('PUT', path(one, name), body([subscription]), subscription);
  await expectStatus(admin('GET', path(subscription, name)), 404);
  await expectStatus(caller('PUT', path(one, name), body([one])), 201);
  await refused('PUT', path(one, name), body([one, two]), two);
  assert.deepEqual((await admin('GET', path(subscription, name))).body.properties.assignableScopes, [one], 'a refused update changes nothing');

  const foreign = randomUUID();
  await expectStatus(admin('PUT', path(subscription, foreign), body([one, two])), 201);
  await refused('PUT', path(one, foreign), body([one], wide), two);
  await refused('DELETE', path(one, foreign), undefined, two);
  await expectStatus(admin('GET', path(subscription, foreign)), 200);
  await assign(principal, writer, two);
  await expectStatus(caller('PUT', path(one, foreign), body([one, two], wide)), 201);
  await expectStatus(caller('DELETE', path(one, foreign)), 200);
  assert.equal((await caller('PUT', path(subscription, randomUUID()), body([one]))).status, 403, 'the request itself is at the subscription');
});

roleTest('a template cannot write a role definition at a scope that its caller may not', async ({ admin, assign, as }) => {
  const principal = randomUUID(), writer = randomUUID(), caller = await as(principal), name = randomUUID();
  await admin('PUT', path(subscription, writer), body([subscription], [{ actions: [roleWriter, 'Microsoft.Resources/deployments/*'] }]));
  await assign(principal, writer, one);
  const writeRole = scopes => deploy(caller, one, 'roles', [roleResource(name, body(scopes))]);
  await writeRole([one, two]);
  await expectStatus(admin('GET', path(subscription, name)), 404);
  await writeRole(['[resourceGroup().id]']);
  assert.deepEqual((await admin('GET', path(subscription, name))).body.properties.assignableScopes, [one]);
});

const templates = 'https://schema.management.azure.com/schemas/';
const template = (resources, atSubscription = false) => ({
  $schema: templates + (atSubscription ? '2018-05-01/subscriptionDeploymentTemplate.json#' : '2019-04-01/deploymentTemplate.json#'),
  contentVersion: '1.0.0.0', resources,
});
const deployment = template => ({ properties: { mode: 'Incremental', template } });
const deploy = (call, scope, name, resources) => call('PUT', `${scope}/providers/Microsoft.Resources/deployments/${name}`,
  { ...(scope === subscription && { location: 'eastus' }), ...deployment(template(resources, scope === subscription)) }, resourceApi);
const succeeded = ({ status, body }) => assert.ok([200, 201].includes(status), JSON.stringify(body));

roleTest('a nested definition and dependent assignment deploy twice and can be removed', async ({ admin, as }) => {
  const principal = randomUUID(), name = randomUUID(), grant = randomUUID();
  const role = roleResource(name, body([one, two],
    [{ actions: ['Microsoft.Resources/subscriptions/resourceGroups/*'], notActions: ['*/delete'] }, { dataActions: ['Microsoft.Storage/*'] }]));
  const assignment = { type: 'Microsoft.Authorization/roleAssignments', apiVersion: '2022-04-01', name: grant,
    dependsOn: [path(one, name)], properties: { roleDefinitionId: path(subscription, name), principalId: principal } };
  const nested = { type: 'Microsoft.Resources/deployments', apiVersion: '2021-04-01', name: 'roles', resourceGroup: 'one',
    ...deployment(template([role, assignment])) };
  const user = await as(principal);
  for (let attempt = 0; attempt < 2; attempt++) {
    succeeded(await deploy(admin, subscription, 'nested-roles', [nested]));
    await expectStatus(readGroup(user, one), 200);
    await expectStatus(readGroup(user, two), 403);
  }
  assert.equal((await admin('DELETE', path(subscription, name))).body.error.code, 'RoleDefinitionHasAssignments');
  await expectStatus(admin('DELETE', assignmentPath(one, grant)), 200);
  await expectStatus(readGroup(user, one), 403);
  await expectStatus(admin('DELETE', path(one, name)), 200);
});

roleTest('definition and assignment validation precede a mixed deployment and respect locks and API versions', async ({ admin, store }) => {
  const name = randomUUID(), reader = path(subscription, readerRole);
  for (const scope of [subscription, one]) invalidVersion(await admin('PUT', assignmentPath(scope), {
    properties: { principalId: randomUUID(), roleDefinitionId: reader },
  }, '1999-01-01'));
  const known = roleResource(name, body([one, two])), malformed = roleResource(randomUUID(), body(123));
  const missing = { type: 'Microsoft.Authorization/roleAssignments', apiVersion: '2022-04-01', name: randomUUID(),
    properties: { principalId: randomUUID(), roleDefinitionId: path(subscription, randomUUID()) } };
  for (const bad of [malformed, missing]) {
    const refused = await deploy(admin, one, 'mixed', [known, bad]);
    assert.ok([400, 501].includes(refused.status), JSON.stringify(refused.body));
    assert.equal(store.resources.size, 0);
  }
  await expectStatus(admin('PUT', path(one, name), body([one, two])), 201);
  const lock = `${two}/providers/Microsoft.Authorization/locks/frozen`;
  assert.ok([200, 201].includes((await admin('PUT', lock, { properties: { level: 'ReadOnly' } }, '2016-09-01')).status));
  assert.equal((await admin('PUT', path(one, name), body([one]))).body.error.code, 'ScopeLocked');
  assert.equal((await admin('DELETE', path(subscription, name))).body.error.code, 'ScopeLocked');
});

roleTest('role snapshots retain valid grants and reject malformed grants before replacing live state', async ({ admin, as, assign, store }) => {
  const role = randomUUID(), principal = randomUUID(), user = await as(principal);
  await expectStatus(admin('PUT', path(subscription, role), body([one, two], [{ actions: ['*/read'], notActions: ['Microsoft.Storage/*'] }])), 201);
  const grant = await assign(principal, role, one);
  const percent = { properties: { principalId: principal, roleDefinitionId: path(subscription, role) } };
  await expectStatus(admin('PUT', assignmentPath(one, 'assignment%25name'), percent), 201);
  const saved = serializeState(store), broken = structuredClone(saved);
  broken.resources.find(({ key }) => key === grant.toLowerCase()).value.properties.condition = false;
  for (const id of [grant, assignmentPath(one, 'assignment%25name')]) await expectStatus(admin('DELETE', id), 200);
  await expectStatus(readGroup(user), 403);
  assert.throws(() => restoreState(store, broken), { code: 'InvalidStateFile' });
  await expectStatus(readGroup(user), 403);
  restoreState(store, saved);
  await expectStatus(readGroup(user), 200);
  await expectStatus(readGroup(user, two), 403);
});

async function assignPolicy(admin, name, type, then, identity = {}) {
  const definition = `${subscription}/providers/Microsoft.Authorization/policyDefinitions/${name}`;
  const policy = `${subscription}/providers/Microsoft.Authorization/policyAssignments/${name}`;
  for (const [id, request] of [
    [definition, { properties: { mode: 'All', policyRule: { if: { field: 'type', equals: type }, then } } }],
    [policy, { ...identity, properties: { policyDefinitionId: definition } }],
  ]) succeeded(await admin('PUT', id, request, '2023-04-01'));
}

for (const scenario of [
  {
    title: 'a policy cannot change the principal type of an assignment',
    name: 'change-principal', type: 'Microsoft.Authorization/roleAssignments', id: assignmentPath(one),
    rule: { effect: 'modify', details: {
      roleDefinitionIds: [path(subscription, ownerRole)],
      operations: [{ operation: 'addOrReplace', field: 'Microsoft.Authorization/roleAssignments/principalType', value: 'User' }],
    } },
    identity: { location: 'eastus', identity: { type: 'SystemAssigned' } },
    request: { properties: { principalId: randomUUID(), principalType: 'ServicePrincipal',
      roleDefinitionId: path(subscription, readerRole) } },
  },
  {
    title: 'a policy cannot rewrite a role definition',
    name: 'role-tags', type: roleType, id: path(subscription, randomUUID()), request: body([one]),
    rule: { effect: 'append', details: [{ field: "tags['team']", value: 'ops' }] },
  },
]) roleTest(scenario.title, async ({ admin, store }) => {
  const { name, type, rule, identity, id, request } = scenario;
  await assignPolicy(admin, name, type, rule, identity);
  const result = await admin('PUT', id, request);
  assert.deepEqual([result.status, result.body.error?.code], [501, 'GlobalStackPolicyEffectNotSupported'], JSON.stringify(result.body));
  assert.equal(store.resources.has(id.toLowerCase()), false);
});

test('authorization reads scoped assignments without scanning the inventory or expanding deep prefixes', () => {
  const store = new ResourceStore(), principal = randomUUID(), role = randomUUID(), roleDefinitionId = path(subscription, role);
  const action = 'Microsoft.Storage/storageAccounts/read', props = { assignableScopes: [one], permissions: [{ actions: [action] }] };
  store.resources.set(roleDefinitionId.toLowerCase(), { type: 'Microsoft.Authorization/roleDefinitions', properties: props });
  const add = (id, who, scope) => store.resources.set(id, { type: 'Microsoft.Authorization/roleAssignments',
    properties: { scope, principalId: who, roleDefinitionId } });
  for (let i = 0; i < 5000; i++) add(String(i), randomUUID(), one + '/providers/Example.Provider/items/' + i);
  add('wanted', principal, one);
  for (let i = 0; i < 5; i++) add('sibling-' + i, principal, two);
  let calls = 0;
  const linkedTo = store.resources.linkedTo.bind(store.resources);
  store.resources.linkedTo = (...args) => { calls++; return linkedTo(...args); };
  store.resources.values = () => { throw new Error('Authorization scanned the inventory'); };
  const allowed = createArmAuthorizer({ store }).allowed;
  assert.equal(allowed({ principal }, one + '/providers/Microsoft.Storage/storageAccounts/allowed', action), true);
  assert.equal(calls, 1);
  calls = 0;
  const deep = '/children/child'.repeat(1500);
  assert.equal(allowed({ principal }, one + deep, action), true);
  assert.equal(allowed({ principal }, two + deep, action), false);
  assert.equal(calls, 2);
  store.resources.delete('wanted');
  assert.equal(allowed({ principal }, one + deep, action), false);
});

roleTest('a failed assignment overwrite retains the previous grant until a later write succeeds', async ({ as, admin, assign, store }) => {
  const principal = randomUUID();
  const user = await as(principal), id = await assign(principal, readerRole, one);
  const update = { properties: { principalId: principal, roleDefinitionId: path(subscription, readerRole),
    condition: "ActionMatches{'Microsoft.Authorization/roleAssignments/write'}", conditionVersion: '2.0' } };
  const fault = () => ({ durationMs: 0, error: { code: 'RoleWriteFailed', message: 'The write failed.' } });
  await expectStatus(readGroup(user), 200);
  const pending = await admin('PUT', id, update, '2022-04-01', fault);
  assert.ok([200, 201, 202].includes(pending.status), JSON.stringify(pending));
  store.settleHeldProvisioning();
  await expectStatus(readGroup(user), 200);
  restoreState(store, serializeState(store));
  await expectStatus(readGroup(user), 200);
  await expectStatus(admin('PUT', id, update), 200);
  await expectStatus(readGroup(user), 403);
});
