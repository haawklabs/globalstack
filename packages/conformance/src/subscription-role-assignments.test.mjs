import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import test from 'node:test';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { evaluationProfile } from '../../../apps/emulator/evaluation-profile.mjs';
import { evaluateDelegationCondition } from '../../azure-control-plane/src/arm-authorization.mjs';
import { createArmRequestHandler, createArmServer } from '../../azure-control-plane/src/server.mjs';
import { localIdentity } from '../../azure-control-plane/src/server-support.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { restoreState, serializeState } from '../../core/src/state-format.mjs';

const subscription = `/subscriptions/${localIdentity.subscriptionId}`, group = `${subscription}/resourceGroups/apps`, other = `${subscription}/resourceGroups/other`;
const assignments = '/providers/Microsoft.Authorization/roleAssignments', definitions = `${subscription}/providers/Microsoft.Authorization/roleDefinitions`;
const roles = { owner: '8e3af657-a8ff-443c-a75c-2fe8c4bcb635', contributor: 'b24988ac-6180-42a0-ab88-20f7382dd24c', reader: 'acdd72a7-3385-48ef-bd42-f606fba81ae7', rbacAdmin: 'f58310d9-a9f6-439a-9e8d-f62e7b41a168' };
const roleId = guid => `[subscriptionResourceId('Microsoft.Authorization/roleDefinitions', '${guid}')]`, text = { type: 'string' };
const schema = scope => `https://schema.management.azure.com/schemas/${scope ? '2018-05-01/subscriptionD' : '2019-04-01/d'}eploymentTemplate.json#`;
const template = (resources, extra) => ({ $schema: schema(false), contentVersion: '1.0.0.0', ...extra, resources });
const forSubscription = (resources, extra) => ({ ...template(resources, extra), $schema: schema(true) });
const grant = (principalId, guid = roles.reader, extra = {}) => ({ type: 'Microsoft.Authorization/roleAssignments', apiVersion: '2022-04-01', name: randomUUID(),
  properties: { principalId, principalType: 'ServicePrincipal', roleDefinitionId: roleId(guid) }, ...extra });
const nested = (name, inner, values = {}, extra = {}, scope = 'inner') => ({ type: 'Microsoft.Resources/deployments', apiVersion: '2022-09-01', name, ...extra,
  properties: { mode: 'Incremental', expressionEvaluationOptions: { scope }, template: inner, parameters: Object.fromEntries(Object.entries(values).map(([key, value]) => [key, { value }])) } });
const atSubscription = { subscriptionId: '[subscription().subscriptionId]', location: 'westeurope' };
const identity = { type: 'Microsoft.ManagedIdentity/userAssignedIdentities', apiVersion: '2023-01-31', name: 'worker', location: 'westeurope' };
const identityModule = (extra = {}) => nested('identity', template([identity], { outputs: { principalId: { ...text, value: "[reference(resourceId('Microsoft.ManagedIdentity/userAssignedIdentities', 'worker'), '2023-01-31').principalId]" } } }), {}, extra);
const principalOutput = "[reference(resourceId('Microsoft.Resources/deployments', 'identity'), '2022-09-01').outputs.principalId.value]";
// What `module roles 'roles.bicep' = { scope: subscription(), params: { principalId: identity.outputs.principalId } }` compiles to.
const roleModule = (guid = roles.reader, extra = {}) => nested('roles', forSubscription([grant("[parameters('principalId')]", guid, { name: `[guid(subscription().id, 'worker', '${guid}')]` })],
  { parameters: { principalId: text } }), { principalId: principalOutput }, { ...atSubscription, dependsOn: ["[resourceId('Microsoft.Resources/deployments', 'identity')]"], ...extra });

async function fixture(t, options = {}) {
  const issuer = 'https://login.example.test/tenant/v2.0', { publicKey, privateKey } = await generateKeyPair('RS256', { modulusLength: 2048 });
  const jwk = { ...await exportJWK(publicKey), kid: 'k1', alg: 'RS256', use: 'sig' }, store = options.store ?? new ResourceStore();
  const server = createArmServer({ store, ...options, authorization: { trusts: [{ issuer, tenantId: localIdentity.tenantId, subscriptionIds: [localIdentity.subscriptionId], jwks: { keys: [jwk] } }] } });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  t.after(() => { server.closeAllConnections(); return new Promise(done => server.close(done)); });
  const call = async (bearer, method, path, body, version = '2022-04-01') => {
    const answer = await fetch(`http://127.0.0.1:${server.address().port}${path}?api-version=${version}`, { method, body: body && JSON.stringify(body), headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' } });
    const content = await answer.text();
    return { status: answer.status, body: content ? JSON.parse(content) : null };
  };
  const admin = (...request) => call(localIdentity.accessToken, ...request), now = Math.floor(Date.now() / 1000);
  for (const id of [group, other]) store.putResourceGroup(localIdentity.subscriptionId, id.split('/').at(-1), { location: 'westeurope' });
  const caller = async (...held) => {
    const principal = randomUUID();
    for (const [guid, scope, extra] of held) {
      const made = await admin('PUT', `${scope}${assignments}/${randomUUID()}`, { properties: { roleDefinitionId: `${definitions}/${guid}`, principalId: principal, principalType: 'ServicePrincipal', ...extra } });
      assert.equal(made.status, 201, JSON.stringify(made.body));
    }
    const token = await new SignJWT({ oid: principal, tid: localIdentity.tenantId }).setProtectedHeader({ alg: 'RS256', kid: 'k1' }).setIssuer(issuer).setAudience('https://management.azure.com/')
      .setIssuedAt(now - 5).setNotBefore(now - 5).setExpirationTime('10m').sign(privateKey);
    return { principal, call: (...request) => call(token, ...request) };
  };
  /** Validates and deploys. `error` is the innermost one; `state` the outcome of the deployment. */
  const deploy = async (body, as = admin, name = 'main') => {
    const scope = body.$schema === schema(true) ? subscription : group, path = `${scope}/providers/Microsoft.Resources/deployments/${name}`;
    const request = { ...(scope === subscription ? { location: 'westeurope' } : {}), properties: { mode: 'Incremental', template: body } };
    const inner = error => error?.details?.length ? inner(error.details[0]) : error;
    const validation = await as('POST', `${path}/validate`, request, '2022-09-01'), put = await as('PUT', path, request, '2022-09-01');
    const properties = put.status < 300 ? (await admin('GET', path, undefined, '2022-09-01')).body.properties : null;
    return { validation: { status: validation.status, error: inner(validation.body.error) }, status: put.status, state: properties?.provisioningState, error: inner(properties?.error ?? put.body.error), properties };
  };
  const contents = () => JSON.stringify([[...store.resources.keys()], [...store.resourceGroups.keys()], [...store.deployments.keys()]]);
  return { store, call, admin, caller, deploy, contents };
}
const granted = f => [...f.store.resources.keys()].filter(key => key.includes('/roleassignments/'));
/** A module that waits for a value is checked when it is expanded: the refusal comes during the deployment and no role is assigned. */
async function refusedLate(f, code, ...request) {
  const before = granted(f), result = await f.deploy(...request);
  assert.deepEqual([result.validation.status, result.error?.code, granted(f)], [200, code, before], JSON.stringify(result));
  assert.ok(result.status >= 400 || result.state === 'Failed', JSON.stringify(result));
}
const succeeded = result => assert.deepEqual([result.validation.status, result.state], [200, 'Succeeded'], JSON.stringify(result));

test('a role assignment at the subscription is written, read, listed and deleted', async t => {
  const f = await fixture(t), principalId = randomUUID(), name = randomUUID(), id = `${subscription}${assignments}/${name}`;
  const body = { properties: { principalId, principalType: 'ServicePrincipal', roleDefinitionId: `${definitions}/${roles.reader}` } };
  assert.deepEqual([(await f.admin('GET', id)).status, (await f.admin('GET', id)).body.error.code], [404, 'RoleAssignmentNotFound']);
  const created = await f.admin('PUT', id, body);
  assert.deepEqual([created.status, created.body.id, created.body.name, created.body.type, created.body.properties.scope], [201, id, name, 'Microsoft.Authorization/roleAssignments', subscription]);
  assert.deepEqual([(await f.admin('PUT', id, body)).status, (await f.admin('GET', id)).body], [200, created.body]);
  // A group lists the assignments that it inherits, as Azure does for a caller who may read assignments there.
  for (const scope of [subscription, group]) assert.deepEqual((await f.admin('GET', scope + assignments)).body.value.map(item => item.id), [id]);
  const refused = async (path, properties, version) => { const { status, body: { error } } = await f.admin('PUT', path, { properties: { ...body.properties, ...properties } }, version); return [status, error.code]; };
  const another = `${subscription}${assignments}/${randomUUID()}`;
  assert.deepEqual(await refused(id, { principalId: randomUUID() }), [400, 'RoleAssignmentUpdateNotPermitted']);
  assert.deepEqual(await refused(another), [409, 'RoleAssignmentExists']);
  assert.deepEqual(await refused(another, { principalId: 'worker' }), [400, 'InvalidRequestContent']);
  assert.deepEqual(await refused(another, { roleDefinitionId: `${definitions}/${randomUUID()}` }), [501, 'GlobalStackRoleNotSupported']);
  assert.deepEqual(await refused(another, {}, '1999-01-01'), [404, 'InvalidResourceType']);
  assert.equal((await f.admin('PUT', `${group}${assignments}/${randomUUID()}`, body)).status, 201, 'the same role in a group is another assignment');
  assert.deepEqual([(await f.admin('DELETE', id)).status, (await f.admin('DELETE', id)).status], [200, 204]);
});

test('a template stores the same assignment as a direct request, and a second deployment changes nothing', async t => {
  const f = await fixture(t), principalId = randomUUID(), name = randomUUID(), id = `${subscription}${assignments}/${name}`;
  const assignment = grant(principalId, roles.reader, { name }), ids = () => [...f.store.resources.keys()];
  succeeded(await f.deploy(forSubscription([assignment])));
  const made = (await f.admin('GET', id)).body;
  await f.admin('DELETE', id);
  await f.admin('PUT', id, { properties: { ...assignment.properties, roleDefinitionId: `${definitions}/${roles.reader}` } });
  assert.deepEqual(made, (await f.admin('GET', id)).body);
  for (const body of [forSubscription([assignment]), template([nested('roles', forSubscription([assignment]), {}, atSubscription)])]) {
    const result = await f.deploy(body);
    succeeded(result);
    assert.deepEqual(result.properties.outputResources, [{ id }]);
    assert.deepEqual(ids(), [id.toLowerCase()]);
  }
});

test('compiled Bicep can use an identity of an earlier module, loops, symbolic names, existing roles and outputs', async t => {
  const f = await fixture(t), people = [randomUUID(), randomUUID()], symbolic = (resources, extra) => ({ ...forSubscription([], extra), languageVersion: '2.0', resources });
  const modules = template([identityModule(), roleModule()]);
  for (let round = 0; round < 2; round += 1) succeeded(await f.deploy(modules));
  const worker = (await f.admin('GET', `${group}/providers/Microsoft.ManagedIdentity/userAssignedIdentities/worker`, undefined, '2023-01-31')).body.properties.principalId;
  // Names that hold the unknown principal, and the whole properties as one expression.
  const named = { ...grant("[parameters('principalId')]"), copy: { name: 'loop', count: 2 }, name: "[guid(parameters('principalId'), string(copyIndex()))]" };
  named.properties.roleDefinitionId = `[if(equals(copyIndex(), 0), ${[roles.contributor, roles.rbacAdmin].map(guid => roleId(guid).slice(1, -1)).join(', ')})]`;
  const whole = { ...grant(''), name: `[guid(subscription().id, 'whole')]`, properties: `[createObject('principalId', parameters('principalId'), 'roleDefinitionId', ${roleId(roles.owner).slice(1, -1)})]` };
  const waiting = template([identityModule(), nested('more', forSubscription([named, whole], { parameters: { principalId: text } }), { principalId: principalOutput }, { ...atSubscription, dependsOn: ['identity'] })]);
  for (let round = 0; round < 2; round += 1) succeeded(await f.deploy(waiting));
  const made = [...f.store.resources.values()].filter(({ properties }) => properties.principalId === worker && properties.scope === subscription && !properties.roleDefinitionId.endsWith(roles.reader));
  assert.equal(made.length, 3);
  for (const { id } of made) await f.admin('DELETE', id);
  const listed = async () => (await f.admin('GET', subscription + assignments)).body.value.map(item => [item.properties.principalId, item.properties.scope]);
  assert.deepEqual(await listed(), [[worker, subscription]]);

  const result = await f.deploy(symbolic({
    reader: { existing: true, type: 'Microsoft.Authorization/roleDefinitions', apiVersion: '2022-04-01', name: roles.reader },
    grants: grant("[parameters('people')[copyIndex()]]", roles.reader, { name: "[guid(subscription().id, parameters('people')[copyIndex()])]", copy: { name: 'grants', count: "[length(parameters('people'))]" }, dependsOn: ['reader'] }),
  }, { parameters: { people: { type: 'array', defaultValue: people } }, outputs: {
    role: { ...text, value: "[reference('reader').roleName]" }, principal: { ...text, value: "[reference('grants[1]').principalId]" },
    id: { ...text, value: "[subscriptionResourceId('Microsoft.Authorization/roleAssignments', guid(subscription().id, parameters('people')[0]))]" } } }));
  succeeded(result);
  assert.deepEqual([result.properties.outputs.role.value, result.properties.outputs.principal.value], ['Reader', people[1]]);
  assert.equal((await f.admin('GET', result.properties.outputs.id.value)).body.properties.principalId, people[0]);
  assert.deepEqual((await listed()).map(([principal]) => principal).sort(), [worker, ...people].sort());

  // Deleting a group, which is what Complete mode does to its contents, leaves the subscription alone.
  f.store.deleteResourceGroup(localIdentity.subscriptionId, 'apps');
  assert.equal((await listed()).length, 3);
});

test('a refusal that is known at the start writes nothing, in validation and deployment alike', async t => {
  const f = await fixture(t), principalId = randomUUID(), name = randomUUID();
  await f.admin('PUT', `${subscription}${assignments}/${name}`, { properties: { principalId, roleDefinitionId: `${definitions}/${roles.reader}` } });
  const definition = { type: 'Microsoft.Authorization/roleDefinitions', apiVersion: '2022-04-01', name: randomUUID(),
    properties: { roleName: 'Group reader', assignableScopes: ['/providers/Microsoft.Management/managementGroups/foreign'], permissions: [{ actions: ['Microsoft.Resources/subscriptions/resourceGroups/read'] }] } };
  const twice = randomUUID(), before = f.contents(), cases = {
    'a second assignment': [grant(principalId), 400, 'RoleAssignmentExists'],
    'another principal': [grant(randomUUID(), roles.reader, { name }), 400, 'RoleAssignmentUpdateNotPermitted'],
    'a principal that is no GUID': [grant('worker'), 400, 'InvalidRequestContent'],
    'a missing role': [grant(randomUUID(), randomUUID()), 501, 'GlobalStackRoleNotSupported'],
    'an unknown API version': [grant(randomUUID(), roles.reader, { apiVersion: '1999-01-01' }), 400, 'InvalidResourceType'],
    'one role twice in the template': [grant(twice), 400, 'RoleAssignmentExists', grant(twice)],
    'a role with a management-group scope': [definition, 501, 'GlobalStackRoleNotSupported'],
    'a budget': [{ type: 'Microsoft.Consumption/budgets', apiVersion: '2023-05-01', name: 'budget', properties: {} }, 501, 'GlobalStackUnsupportedResourceScope'],
  };
  for (const [what, [resource, status, code, ...more]] of Object.entries(cases)) {
    const earlier = identityModule({ resourceGroup: 'apps' });
    for (const body of [forSubscription([earlier, resource, ...more]), template([identityModule(), nested('roles', forSubscription([earlier, resource, ...more]), {}, atSubscription)])]) {
      const result = await f.deploy(body);
      assert.deepEqual([result.validation.status, result.validation.error.code, result.status, result.error.code], [status, code, status, code], `${what} ${JSON.stringify(result)}`);
      assert.equal(f.contents(), before, what);
      const report = (await f.admin('POST', '/_globalstack/preflight', { template: body, ...(body.$schema === schema(true) ? {} : { resourceGroup: 'apps' }) })).body;
      if (status === 501) assert.ok(report.notChecked.some(({ reason }) => reason === result.error.message), JSON.stringify(report));
      else assert.ok(report.fails.some(item => item.code === code), JSON.stringify(report));
    }
  }
  const lock = `${subscription}/providers/Microsoft.Authorization/locks/frozen`;
  await f.admin('PUT', lock, { properties: { level: 'ReadOnly' } }, '2020-05-01');
  const locked = await f.deploy(forSubscription([grant(randomUUID())]));
  assert.deepEqual([locked.validation.error.code, locked.error.code, f.contents()], ['ScopeLocked', 'ScopeLocked', before]);
});

test('a missing role is refused at the start only when no module waits', async t => {
  const f = await fixture(t), guid = randomUUID(), before = f.contents();
  const role = (name, assignableScopes = [subscription]) => ({ type: 'Microsoft.Authorization/roleDefinitions', apiVersion: '2022-04-01', name,
    properties: { roleName: `Role ${guid}`, assignableScopes, permissions: [{ actions: ['Microsoft.Resources/subscriptions/resourceGroups/read'] }] } });
  const waiting = (resource, name = 'definitions') => nested(name, template([resource], { parameters: { value: text } }), { value: principalOutput }, { dependsOn: ['identity'] });
  const inModule = resource => nested('far', template([nested('near', template([resource]))], { parameters: { value: text } }), { value: principalOutput }, { dependsOn: ['identity'] });
  // A definition for the group alone does not help the subscription.
  const certain = await f.deploy(template([role(guid, [group]), nested('roles', forSubscription([grant(randomUUID(), guid)]), {}, atSubscription)]));
  assert.deepEqual([certain.validation.error?.code, certain.error?.code, f.contents()], ['GlobalStackRoleNotSupported', 'GlobalStackRoleNotSupported', before]);
  const after = roleModule(guid, { dependsOn: ['identity', 'definitions'] }), farAfter = roleModule(guid, { dependsOn: ['identity', 'far'] });
  for (const resources of [[roleModule(guid)], [waiting(identity), after], [waiting(role(randomUUID())), after], [waiting({ ...role(guid), condition: false }), after], [waiting(role(guid, [group])), after], [role(guid, [group]), roleModule(guid)], [inModule(role(randomUUID())), farAfter]]) {
    await refusedLate(f, 'GlobalStackRoleNotSupported', template([identityModule(), ...resources]));
  }
  const counted = { ...role(guid), copy: { name: 'loop', count: "[length(parameters('value'))]" } };
  for (const resources of [[waiting(role(guid.toUpperCase())), after], [waiting(role("[guid(parameters('value'))]")), after], [inModule(role(guid)), farAfter], [waiting(counted), after], [waiting(role(guid, ["[parameters('value')]"])), after]]) {
    const { validation } = await f.deploy(template([identityModule(), ...resources]), f.admin, 'open');
    assert.equal(validation.status, 200, JSON.stringify([validation, resources]));
  }
});

test('an assignment whose role or principal is not known yet is no duplicate before it is written', async t => {
  const principalId = randomUUID();
  const source = nested('source', template([identity], { outputs: { role: { ...text, value: `[if(empty(reference(resourceId('Microsoft.ManagedIdentity/userAssignedIdentities', 'worker'), '2023-01-31').principalId), '', ${roleId(roles.contributor).slice(1, -1)})]` } } }), {}, { resourceGroup: 'apps' });
  const late = (principal = principalId) => ({ ...grant(principal), dependsOn: ['source'] }), role = "[reference('source').outputs.role.value]";
  const open = principal => { const item = late(principal); item.properties.roleDefinitionId = role; return item; };
  const module = nested('roles', forSubscription([grant(principalId, roles.reader, { properties: { principalId, roleDefinitionId: "[parameters('role')]" } })], { parameters: { role: text } }), { role }, { location: 'westeurope', dependsOn: ['source'] });
  // Each in an instance of its own, since the output of a module that ran before is known.
  for (const resources of [[grant(principalId), open()], [open(), grant(principalId)], [grant(principalId), module], [module, grant(principalId)]]) {
    const f = await fixture(t);
    succeeded(await f.deploy(forSubscription([source, ...resources])));
    assert.deepEqual((await f.admin('GET', subscription + assignments)).body.value.map(item => item.properties.roleDefinitionId.split('/').at(-1)).sort(), [roles.reader, roles.contributor].sort());
  }
  // A real duplicate is found when it is written.
  const second = await (await fixture(t)).deploy(forSubscription([source, grant(principalId, roles.contributor), open()]));
  assert.deepEqual([second.validation.status, second.state, second.error.code], [200, 'Failed', 'RoleAssignmentExists']);
});

test('the properties of an assignment can be one expression with a value that is not known yet', async t => {
  const f = await fixture(t), principalId = randomUUID(), source = identityModule({ resourceGroup: 'apps' });
  const whole = { ...grant(''), dependsOn: ['identity'], properties: `[createObject('principalId', '${principalId}', 'roleDefinitionId', if(empty(reference('identity').outputs.principalId.value), '', ${roleId(roles.reader).slice(1, -1)}))]` };
  succeeded(await f.deploy(forSubscription([source, whole])));
  assert.equal((await f.admin('GET', `${subscription}${assignments}/${whole.name}`)).body.properties.principalId, principalId);
});

test('the work for an assignment does not grow with the number of assignments', async t => {
  const f = await fixture(t), { resources } = f.store, body = count => forSubscription(Array.from({ length: count }, () => grant(randomUUID())));
  let read = 0;
  const { get, values } = resources;
  resources.get = function (key) { read += 1; return get.call(this, key); };
  resources.values = function () { read += this.size; return values.call(this); };
  const work = async count => { read = 0; succeeded(await f.deploy(body(count))); return read / count; };
  await work(10);
  const few = await work(50), many = await work(400);
  assert.ok(many < few * 1.5, `${few} reads for each of 50, ${many} for each of 400`);
  succeeded(await f.deploy(body(800)));
});

test('the work for a value that is read does not grow with the number of writes', async t => {
  const f = await fixture(t), read = `[reference('${group}/providers/Microsoft.ManagedIdentity/userAssignedIdentities/worker', '2023-01-31').principalId]`;
  await f.admin('PUT', `${group}/providers/Microsoft.ManagedIdentity/userAssignedIdentities/worker`, { location: 'westeurope' }, '2023-01-31');
  const body = count => forSubscription([identityModule({ resourceGroup: 'other' }),
    ...Array.from({ length: count }, () => { const item = grant(randomUUID()); item.properties.description = read; return item; })]);
  let compared = 0;
  const work = async count => {
    const mocks = ['startsWith', 'split', 'lastIndexOf'].map(name => { const { [name]: own } = String.prototype; return t.mock.method(String.prototype, name, function (...args) { compared += 1; return own.apply(this, args); }); });
    compared = 0;
    const result = await f.deploy(body(count));
    for (const { mock } of mocks) mock.restore();
    succeeded(result);
    return compared / count;
  };
  await work(10);
  const few = await work(40), many = await work(160);
  assert.ok(many < few * 1.5, `${few} comparisons for each of 40, ${many} for each of 160`);
});

test('a built-in role is the same role whatever subscription its ID names', async t => {
  const f = await fixture(t), principalId = randomUUID(), foreign = `/subscriptions/${randomUUID()}/providers/Microsoft.Authorization/roleDefinitions/${roles.reader}`;
  const put = roleDefinitionId => f.admin('PUT', `${subscription}${assignments}/${randomUUID()}`, { properties: { roleDefinitionId, principalId, principalType: 'ServicePrincipal' } });
  assert.equal((await put(`${definitions}/${roles.reader}`)).status, 201);
  const before = f.contents(), second = await put(foreign), assignment = grant(principalId);
  assert.deepEqual([second.status, second.body.error?.code], [409, 'RoleAssignmentExists']);
  assignment.properties.roleDefinitionId = foreign;
  const deployed = await f.deploy(forSubscription([assignment]));
  assert.deepEqual([deployed.error?.code, f.contents()], ['RoleAssignmentExists', before], JSON.stringify(deployed));
});

test('a custom role at the subscription passes every validation level, and a built-in one can be read', async t => {
  const f = await fixture(t), role = { type: 'Microsoft.Authorization/roleDefinitions', apiVersion: '2022-04-01', name: randomUUID(),
    properties: { roleName: 'Group reader', assignableScopes: [subscription], permissions: [{ actions: ['Microsoft.Resources/subscriptions/resourceGroups/read'] }] } };
  const existing = { ...forSubscription(null), languageVersion: '2.0', resources: { reader: { existing: true, type: role.type, apiVersion: role.apiVersion, name: roles.reader } } };
  for (const validationLevel of ['Template', 'Provider', 'ProviderNoRbac']) {
    const validate = async body => {
      const answer = await f.admin('POST', `${subscription}/providers/Microsoft.Resources/deployments/main/validate`, { location: 'westeurope', properties: { mode: 'Incremental', validationLevel, template: body } }, '2022-09-01');
      return [answer.status, answer.body.error?.code];
    };
    for (const body of [forSubscription([role]), forSubscription([nested('inner', forSubscription([role]), {}, { location: 'westeurope' })])]) {
      assert.deepEqual(await validate(body), [200, undefined], validationLevel);
    }
    assert.deepEqual(await validate(existing), [200, undefined], validationLevel);
  }
});

test('a role or principal that is no text is refused and not an internal error', async t => {
  const f = await fixture(t), path = `${subscription}${assignments}/${randomUUID()}`, properties = { principalId: randomUUID(), roleDefinitionId: `${definitions}/${roles.reader}` };
  await f.admin('PUT', path, { properties });
  for (const name of ['roleDefinitionId', 'principalId']) for (const value of [{ toString: 'x' }, [], {}, 42, null]) {
    const assignment = grant(randomUUID());
    assignment.properties[name] = value;
    const { validation, status } = await f.deploy(forSubscription([assignment]));
    assert.notEqual((await f.deploy(template([assignment]))).validation.status, 500);
    const direct = await f.admin('PUT', `${subscription}${assignments}/${randomUUID()}`, { properties: { principalId: randomUUID(), roleDefinitionId: `${definitions}/${roles.reader}`, [name]: value } });
    const again = await f.admin('PUT', path, { properties: { ...properties, [name]: value } });
    assert.deepEqual([validation.status, status, direct.status, again.status, granted(f).length], [400, 400, 400, 400, 1], `${name} ${JSON.stringify(value)}`);
  }
});

test('an assignable scope or a reference that is no text is no internal error', async t => {
  const f = await fixture(t), strange = { toString: 'x' };
  const role = { type: 'Microsoft.Authorization/roleDefinitions', apiVersion: '2022-04-01', name: randomUUID(),
    properties: { roleName: 'Group reader', assignableScopes: [strange], permissions: [{ actions: ['Microsoft.Resources/subscriptions/resourceGroups/read'] }] } };
  const described = { ...grant(randomUUID()), properties: { ...grant(randomUUID()).properties, description: "[reference(createObject('toString', 'x'), '2023-01-31').id]" } };
  for (const body of [template([role]), template([role, nested('roles', forSubscription([grant(randomUUID(), role.name)]), {}, atSubscription)]), forSubscription([described])]) {
    const { validation, status } = await f.deploy(body);
    assert.ok(validation.status !== 500 && status >= 400 && status !== 500, JSON.stringify([validation, status]));
    assert.equal(f.store.resources.size, 0);
  }
});

test('a condition that is no text is refused before it is stored, and a stored one grants nothing', async t => {
  const f = await fixture(t), strange = { toString: 'x' }, condition = `@Request[Microsoft.Authorization/roleAssignments:PrincipalType] ForAnyOfAnyValues:StringEqualsIgnoreCase {'ServicePrincipal'}`;
  for (const [scope, wrap] of [[subscription, forSubscription], [group, template]]) {
    for (const malformed of [{ condition, conditionVersion: strange }, { condition: strange, conditionVersion: '2.0' }, { condition: [condition] }, { condition: false }, { condition: 0 }, { conditionVersion: 2 }]) {
      const { principal, call } = await f.caller([roles.owner, scope]), own = grant(principal, roles.rbacAdmin), before = granted(f);
      Object.assign(own.properties, malformed);
      const next = { ...grant(randomUUID()), dependsOn: [`[${scope === group ? 'resourceId' : 'subscriptionResourceId'}('Microsoft.Authorization/roleAssignments', '${own.name}')]`] };
      const { status, state, error } = await f.deploy(wrap([own, next]), call);
      assert.ok(status === 400 || state === 'Failed', JSON.stringify([status, state]));
      assert.deepEqual([error.code, granted(f)], ['InvalidRequestContent', before]);
    }
  }
  // A state that an earlier version saved can hold one.
  for (const malformed of [{ condition, conditionVersion: strange }, { condition: strange }, { condition: false }, { condition: 0 }, { condition: [] }, { conditionVersion: {} }]) {
    const { principal, call } = await f.caller([roles.contributor, subscription]), name = randomUUID(), id = `${subscription}${assignments}/${name}`;
    f.store.resources.set(id.toLowerCase(), { id, name, type: 'Microsoft.Authorization/roleAssignments', properties: { scope: subscription, principalId: principal, roleDefinitionId: `${definitions}/${roles.rbacAdmin}`, ...malformed } });
    const { status } = await call('PUT', `${subscription}${assignments}/${randomUUID()}`, { properties: { principalId: randomUUID(), roleDefinitionId: `${definitions}/${roles.reader}` } });
    assert.equal(status, 403);
  }
});

test('the local check of a template takes a location that is no text', async t => {
  const f = await fixture(t);
  for (const location of [{ toString: 'x' }, [], 7, null]) {
    assert.equal((await f.admin('POST', '/_globalstack/preflight', { template: forSubscription([{ ...grant(randomUUID()), location }]) })).status, 200);
  }
});

test('validation checks the values that it reports, also generated ones', async t => {
  const f = await fixture(t), half = name => `[contains('01234567', substring(parameters('${name}'), 0, 1))]`, parameters = { seed: { ...text, defaultValue: '[newGuid()]' }, time: { ...text, defaultValue: "[utcNow('fffffff')]" } };
  const unknown = forSubscription([{ ...grant(randomUUID(), randomUUID()), condition: half('seed') }], { parameters }), seen = new Set();
  for (const body of [unknown, forSubscription([nested('first', forSubscription([], { parameters }), {}, { location: 'westeurope' }), nested('inner', unknown, {}, { location: 'westeurope' })], { parameters })]) {
    for (let round = 0; round < 24; round += 1) {
      const { status, body: answer } = await f.admin('POST', `${subscription}/providers/Microsoft.Resources/deployments/main/validate`, { location: 'westeurope', properties: { mode: 'Incremental', template: body } }, '2022-09-01');
      if (status === 200) assert.ok(!JSON.stringify(answer.properties.validatedResources).includes('roleAssignments'), JSON.stringify(answer));
      seen.add(status);
    }
  }
  assert.deepEqual([...seen].sort(), [200, 501]);
  // One of two assignments is chosen, so one report never has the errors of both, in whichever pass each is found.
  const otherwise = { condition: "[not(contains('01234567', substring(parameters('seed'), 0, 1)))]" }, noPrincipal = { ...grant('worker'), ...otherwise }, role = unknown.resources[0];
  const unread = { ...role, properties: { ...role.properties, description: "[parameters('missing')]" } };
  const report = async (resources, deployed, rounds, both) => {
    const reports = new Set();
    for (let round = 0; round < rounds; round += 1) {
      const { body: { fails, notChecked } } = await f.admin('POST', '/_globalstack/preflight', { template: deployed(resources), ...(deployed(resources).$schema === schema(true) ? {} : { resourceGroup: 'apps' }) });
      const found = [notChecked.some(({ reason }) => reason.startsWith('Role definition')) || fails.some(({ code }) => code === 'InvalidTemplate'), fails.some(({ code }) => code === 'InvalidRequestContent')];
      assert.equal(found.filter(Boolean).length, 1, `${both} ${JSON.stringify([fails, notChecked])}`);
      reports.add(found.join());
    }
    assert.equal(reports.size, 2, both);
  };
  const inner = resources => forSubscription(resources, { parameters }), twice = resources => nested('inner', inner(resources), {}, atSubscription);
  const places = {
    'in the template': inner,
    'in a module of a subscription template': resources => forSubscription([twice(resources)], { parameters }),
    'in a module of a group template': resources => template([twice(resources)], { parameters }),
    'in a module that reads the parameters of a subscription template': resources => forSubscription([nested('inner', forSubscription(resources), {}, atSubscription, 'outer')], { parameters }),
    'in a module that reads the parameters of a group template': resources => template([nested('inner', forSubscription(resources), {}, atSubscription, 'outer')], { parameters }),
    'in a module of a module in another group': resources => template([nested('middle', template([twice(resources)], { parameters }), {}, { resourceGroup: 'other' })], { parameters }),
  };
  for (const [where, deployed] of Object.entries(places)) for (const pair of [[role, noPrincipal], [unread, noPrincipal]]) await report(pair, deployed, 24, where);
});

test('two modules that use a module of one name have their own generated values', async t => {
  const given = { principal: text, seed: { ...text, defaultValue: '[newGuid()]' } };
  // No name of a parameter gets in the way.
  const named = { parameters: Object.fromEntries(['__path', '__generated', '__parameterDefault'].map(name => [name, { type: 'array', defaultValue: [] }])) };
  for (const value of [1, [], 'x', null]) {
    const f = await fixture(t), extra = { parameters: { __path: { type: value === null ? 'object' : Array.isArray(value) ? 'array' : typeof value === 'number' ? 'int' : 'string', nullable: true, defaultValue: value } } };
    for (const scope of ['inner', 'outer']) succeeded(await f.deploy(forSubscription([nested('empty', forSubscription([]), {}, { location: 'westeurope' }, scope)], extra)));
  }
  // newGuid() works in a default only.
  const fresh = await fixture(t);
  const elsewhere = await fresh.deploy(forSubscription([], { parameters: { __parameterDefault: { type: 'int', defaultValue: 1 } }, variables: { value: '[newGuid()]' }, outputs: { value: { ...text, value: "[variables('value')]" } } }));
  assert.deepEqual([elsewhere.validation.status, elsewhere.status], [400, 400], JSON.stringify(elsewhere));
  for (const extra of [{}, named]) for (const scope of ['inner', 'outer']) for (const wrapped of [false, true]) {
    const f = await fixture(t), roleOf = principal => nested('roles', forSubscription([grant("[parameters('principal')]", roles.reader, { name: "[parameters('seed')]" })], { parameters: given }), { principal }, atSubscription);
    const modules = ['apps', 'other'].map((resourceGroup, index) => nested(`module${index}`, template([roleOf(randomUUID())], scope === 'inner' ? extra : {}), {}, { resourceGroup, ...(index ? { dependsOn: ['module0'] } : {}) }, scope));
    const body = wrapped ? forSubscription([nested('all', forSubscription(modules), {}, { location: 'westeurope' })], extra) : forSubscription(modules, extra);
    const { body: report } = await f.admin('POST', '/_globalstack/preflight', { template: body });
    assert.deepEqual(report.fails, [], `${scope} ${wrapped}`);
    succeeded(await f.deploy(body));
    assert.equal(granted(f).length, 2);
  }
});

test('a default that chooses between generated values is validated as it is deployed', async t => {
  const f = await fixture(t), choice = (first, second) => `[if(contains(deployment(), 'properties'), ${first}, ${second})]`;
  const cases = [[choice('newGuid()', "utcNow('yyyy')"), { minLength: 36 }, 'Succeeded'], [choice('newGuid()', "utcNow('yyyy')"), { maxLength: 4 }], [choice("utcNow('yyyy')", "utcNow('yyyyMMdd')"), { maxLength: 4 }, 'Succeeded'], [choice("utcNow('yyyy')", 'newGuid()'), { minLength: 5 }],
    [choice('utcNow()', "utcNow('undefined')"), { minLength: 16 }, 'Succeeded'], [choice("utcNow('undefined')", 'utcNow()'), { minLength: 16 }]];
  for (const [defaultValue, limits, state] of cases) {
    const inner = forSubscription([], { parameters: { value: { ...text, defaultValue, ...limits } } });
    const result = await f.deploy(forSubscription([nested('inner', inner, {}, { location: 'westeurope' })]));
    assert.deepEqual([result.validation.status, result.state], state ? [200, state] : [400, undefined], `${defaultValue} ${JSON.stringify(result)}`);
  }
});

test('two parameters whose names differ in case have their own generated values', async t => {
  const f = await fixture(t), seed = { ...text, defaultValue: '[newGuid()]' };
  const resources = ['s', 'S'].map(name => grant(randomUUID(), roles.reader, { name: `[parameters('${name}')]` }));
  succeeded(await f.deploy(forSubscription(resources, { parameters: { s: seed, S: seed } })));
  assert.equal(granted(f).length, 2);
});

test('validation needs no room for the record of a deployment', async t => {
  const f = await fixture(t, { store: new ResourceStore({ maxRecordBytes: 8000 }) });
  const validate = async resources => (await f.admin('POST', `${group}/providers/Microsoft.Resources/deployments/main/validate`, { properties: { mode: 'Incremental', template: template(resources) } }, '2022-09-01')).status;
  assert.deepEqual([await validate([]), await validate([nested('inner', template([]))])], [200, 200]);
});

test('validation expands a template with the mode that was asked for', async t => {
  const f = await fixture(t), { call } = await f.caller([roles.owner, group]);
  const validate = async (mode, whenComplete, otherwise) => {
    const inner = nested('inner', template([identity]), {}, { resourceGroup: `[if(equals(deployment().properties.mode, 'Complete'), '${whenComplete}', '${otherwise}')]` });
    return (await call('POST', `${group}/providers/Microsoft.Resources/deployments/main/validate`, { properties: { mode, template: template([inner]) } }, '2022-09-01')).status;
  };
  const allowed = [await validate('Complete', 'apps', 'other'), await validate('Incremental', 'other', 'apps')];
  const refused = [await validate('Complete', 'other', 'apps'), await validate('Incremental', 'apps', 'other')];
  assert.deepEqual(allowed, [200, 200]);
  assert.ok(refused.every(status => status >= 400), String(refused));
});

test('a second assignment is found after a restore and not after a delete', async t => {
  const f = await fixture(t), assignment = grant(randomUUID()), again = () => forSubscription([{ ...assignment, name: randomUUID() }]), id = `${subscription}${assignments}/${assignment.name}`;
  succeeded(await f.deploy(forSubscription([assignment])));
  const state = JSON.parse(JSON.stringify(serializeState(f.store)));
  await f.admin('DELETE', id);
  succeeded(await f.deploy(again()));
  for (const { id: each } of (await f.admin('GET', subscription + assignments)).body.value) await f.admin('DELETE', each);
  assert.equal((await f.admin('GET', subscription + assignments)).body.value.length, 0);
  restoreState(f.store, state);
  assert.equal((await f.admin('GET', id)).status, 200);
  assert.equal((await f.deploy(again())).error?.code, 'RoleAssignmentExists');
});

test('a deployer without the right to assign roles at the subscription creates none, whatever way the template takes', async t => {
  const f = await fixture(t), onlyReader = `((!(ActionMatches{'Microsoft.Authorization/roleAssignments/write'})) OR (@Request[Microsoft.Authorization/roleAssignments:RoleDefinitionId] ForAnyOfAnyValues:GuidEquals {${roles.reader}}))`;
  const condition = { condition: onlyReader, conditionVersion: '2.0' };
  const owners = {
    'an owner of two groups': await f.caller([roles.owner, group], [roles.owner, other]),
    'a contributor of the subscription': await f.caller([roles.contributor, subscription], [roles.owner, group]),
    'a delegate for another role': await f.caller([roles.contributor, subscription], [roles.rbacAdmin, subscription, condition], [roles.owner, group]),
  };
  const before = f.contents();
  for (const [who, { principal, call }] of Object.entries(owners)) {
    const inner = forSubscription([grant(principal, roles.owner)]), target = `[subscription().id]`;
    const ways = {
      subscription: inner,
      inner: template([identity, nested('roles', inner, {}, atSubscription)]),
      outer: template([identity, nested('roles', inner, {}, atSubscription, 'outer')]),
      scope: template([identity, nested('roles', inner, {}, { scope: target, location: 'westeurope' }, 'outer')]),
      'inner in outer': template([identity, nested('far', template([nested('roles', inner, {}, atSubscription)]), {}, { resourceGroup: 'other' }, 'outer')]),
      'outer in inner': template([identity, nested('far', template([nested('roles', inner, {}, atSubscription, 'outer')]), {}, { resourceGroup: 'other' })]),
      'a group from the subscription': template([identity, nested('far', forSubscription([nested('back', template([nested('roles', inner, {}, atSubscription)]), {}, { resourceGroup: 'apps' })]), {}, atSubscription)]),
    };
    const direct = await call('PUT', `${subscription}${assignments}/${randomUUID()}`, { properties: { principalId: principal, roleDefinitionId: `${definitions}/${roles.owner}` } });
    assert.deepEqual([direct.status, direct.body.error.code], [403, 'AuthorizationFailed'], who);
    for (const [way, body] of Object.entries(ways)) {
      const result = await f.deploy(body, call);
      assert.deepEqual([result.validation.error?.code, result.error?.code], ['AuthorizationFailed', 'AuthorizationFailed'], `${who}, ${way}: ${JSON.stringify(result)}`);
      assert.ok(result.status >= 400 && result.validation.status >= 400);
      assert.equal(f.contents(), before, `${who}, ${way}`);
    }
  }
  for (const [who, { call }] of Object.entries(owners)) {
    const inner = { ...forSubscription([grant(randomUUID(), roles.owner)]), parameters: { principalId: text } };
    const far = template([identityModule(), nested('far', { ...template([nested('roles', inner, { principalId: "[parameters('principalId')]" }, atSubscription)]), parameters: { principalId: text } }, { principalId: principalOutput }, { dependsOn: ['identity'] })]);
    await refusedLate(f, 'AuthorizationFailed', far, call);
    // The target of a module that waits is known, so a caller who may not deploy there is refused at the start.
    if (who === 'an owner of two groups') assert.equal((await f.deploy(template([identityModule(), roleModule(roles.owner)]), call)).validation.error?.code, 'AuthorizationFailed');
    else await refusedLate(f, 'AuthorizationFailed', template([identityModule(), roleModule(roles.owner)]), call);
  }
  const delegate = owners['a delegate for another role'];
  for (const body of [forSubscription([grant(randomUUID())]), template([nested('roles', forSubscription([grant(randomUUID())]), {}, atSubscription, 'outer')]), template([identityModule(), roleModule()])]) succeeded(await f.deploy(body, delegate.call));
});

test('a nested deployment needs the right to deploy where it goes', async t => {
  const f = await fixture(t), { call } = await f.caller([roles.rbacAdmin, subscription], [roles.contributor, group]), before = f.contents();
  for (const body of [template([identity, nested('roles', forSubscription([grant(randomUUID())]), {}, atSubscription)]), template([identityModule(), roleModule()])]) {
    const { validation, error } = await f.deploy(body, call);
    assert.deepEqual([validation.error?.code, error?.code, f.contents()], ['AuthorizationFailed', 'AuthorizationFailed', before]);
    assert.match(error.message, /'Microsoft\.Resources\/deployments\/write'/);
  }
});

test('validation and deployment agree on a nested deployment to another group', async t => {
  const f = await fixture(t), { call } = await f.caller([roles.owner, group]), before = f.contents();
  const empty = group => template([nested('empty', template([]), {}, { resourceGroup: group })]);
  const denied = await f.deploy(empty('other'), call);
  assert.deepEqual([denied.validation.status, denied.validation.error?.code, denied.status, denied.error?.code, f.contents()], [400, 'AuthorizationFailed', 400, 'AuthorizationFailed', before]);
  succeeded(await f.deploy(empty('apps'), call));
  // In a module that waits it is refused when that is expanded.
  const waiting = group => template([identityModule(), nested('far', { ...empty(group), parameters: { later: text } }, { later: principalOutput }, { dependsOn: ['identity'] })]);
  await refusedLate(f, 'AuthorizationFailed', waiting('other'), call, 'late');
  succeeded(await f.deploy(waiting('apps'), call, 'late'));
  // Also beside a loop with a count that is known only then.
  const loop = { ...nested('loop', template([]), {}, { resourceGroup: 'apps' }), name: "[concat('loop', copyIndex())]", copy: { name: 'loop', count: "[length(parameters('later'))]" } };
  const groups = { type: 'Microsoft.Resources/resourceGroups', apiVersion: '2021-04-01', name: "[concat('made', copyIndex())]", location: 'westeurope', copy: loop.copy };
  const known = nested('known', template([]), {}, { resourceGroup: 'other' }), fresh = await fixture(t), owner = await fresh.caller([roles.owner, group], [roles.contributor, subscription]), deployer = await fresh.caller([roles.owner, group]);
  const beside = (scope, resources) => template([identityModule(), nested('far', { ...scope(resources), parameters: { later: text } }, { later: principalOutput }, { ...(scope === forSubscription ? atSubscription : {}), dependsOn: ['identity'] })]);
  for (const resources of [[loop, known], [known, loop]]) {
    await refusedLate(fresh, 'AuthorizationFailed', beside(template, resources), deployer.call);
  }
  for (const resources of [[groups, grant(owner.principal, roles.owner)], [grant(owner.principal, roles.owner), groups]]) {
    await refusedLate(fresh, 'AuthorizationFailed', beside(forSubscription, resources), owner.call);
  }
});

test('a target that a module takes from the location of its own group is not mistaken for another one', async t => {
  const f = await fixture(t), west = `${subscription}/resourceGroups/west`, made = `${subscription}/resourceGroups/rg-westus`, body = { location: 'westus' };
  for (const id of [west, made]) assert.equal((await f.admin('PUT', id, body, '2021-04-01')).status, 201);
  const { call } = await f.caller([roles.owner, group], [roles.owner, west], [roles.owner, made]);
  const inner = nested('inner', template([]), {}, { resourceGroup: "[concat('rg-', resourceGroup().location)]" });
  for (const values of [{}, { later: principalOutput }]) {
    const module = nested('module', template([inner], { parameters: { later: { ...text, defaultValue: '' } } }), values, { resourceGroup: 'west', dependsOn: ['identity'] });
    succeeded(await f.deploy(template([identityModule(), module]), call));
  }
});

test('a group whose name stands for no group gives no right at the subscription', async t => {
  const f = await fixture(t), named = ['null', 'undefined'].map(name => `${subscription}/resourceGroups/${name}`);
  for (const id of named) f.store.putResourceGroup(localIdentity.subscriptionId, id.split('/').at(-1), { location: 'westeurope' });
  // A contributor may deploy to the subscription, so what is denied is the write itself.
  const { call } = await f.caller([roles.contributor, subscription], ...[group, ...named].map(scope => [roles.owner, scope])), before = f.contents();
  const policy = { type: 'Microsoft.Authorization/policyAssignments', apiVersion: '2022-06-01', name: 'audit', properties: { policyDefinitionId: '/providers/Microsoft.Authorization/policyDefinitions/e56962a6-4747-49cd-b67b-bf8b01975c4c' } };
  for (const resource of [grant(randomUUID()), policy]) {
    const { error } = await f.deploy(template([nested('wide', forSubscription([resource]), {}, atSubscription)]), call);
    assert.equal(error?.code, 'AuthorizationFailed');
    assert.ok(error.message.includes(`'${resource.type}/write' over scope '${subscription}/providers/`), error.message);
    assert.equal(f.contents(), before);
  }
});

test('the condition of a delegate is checked with the values that are written', async t => {
  const f = await fixture(t), allowed = randomUUID(), foreign = randomUUID();
  const condition = `@Request[Microsoft.Authorization/roleAssignments:PrincipalId] ForAnyOfAnyValues:GuidEquals {${allowed}} AND @Request[Microsoft.Authorization/roleAssignments:PrincipalType] StringEqualsIgnoreCase 'ServicePrincipal'`;
  const { call } = await f.caller([roles.contributor, subscription], [roles.rbacAdmin, subscription, { condition, conditionVersion: '2.0' }]);
  const tagged = value => nested('tagged', template([{ ...identity, tags: { value } }]), {}, { resourceGroup: 'apps' });
  succeeded(await f.deploy(forSubscription([tagged(allowed)])));
  const read = `[reference('${group}/providers/Microsoft.ManagedIdentity/userAssignedIdentities/worker', '2023-01-31', 'full').tags.value]`;
  const written = () => [...f.store.resources.values()].filter(({ properties }) => [allowed, foreign].includes(properties?.principalId)).map(({ properties }) => properties.principalId);
  // The tag names the allowed principal until the deployment itself changes it.
  const changed = await f.deploy(forSubscription([tagged(foreign), grant(read, roles.reader, { dependsOn: ['tagged'] })]), call);
  assert.deepEqual([changed.state, changed.error.code, written()], ['Failed', 'AuthorizationFailed', []], JSON.stringify(changed));
  const user = grant(allowed);
  user.properties.principalType = 'User';
  assert.deepEqual([(await f.deploy(forSubscription([user]), call)).error.code, written()], ['AuthorizationFailed', []]);
  succeeded(await f.deploy(forSubscription([tagged(allowed)])));
  succeeded(await f.deploy(forSubscription([tagged(allowed), grant(read, roles.reader, { dependsOn: ['tagged'] })]), call));
  assert.deepEqual(written(), [allowed]);
});

test('only the values that matter keep a refusal from the start', async t => {
  const f = await fixture(t), principalId = randomUUID(), type = "@Request[Microsoft.Authorization/roleAssignments:PrincipalType] ForAnyOfAnyValues:StringEqualsIgnoreCase {'ServicePrincipal'}";
  const who = `@Request[Microsoft.Authorization/roleAssignments:PrincipalId] ForAnyOfAnyValues:GuidEquals {${principalId}}`;
  const made = nested('made', template([identity]), {}, { resourceGroup: 'apps' }), later = `[reference('${group}/providers/Microsoft.ManagedIdentity/userAssignedIdentities/worker', '2023-01-31').principalId]`;
  const assignment = properties => ({ ...grant(principalId), properties: { principalId, roleDefinitionId: roleId(roles.reader), ...properties }, dependsOn: ['made'] });
  for (const [condition, properties] of [[type, { description: later }], [`${type} AND ${who}`, { principalId: later }], [`!(${type}) OR ${type}`, { description: later }]]) {
    const { call } = await f.caller([roles.contributor, subscription], [roles.rbacAdmin, subscription, { condition, conditionVersion: '2.0' }]), before = f.contents();
    const refused = await f.deploy(forSubscription([made, assignment(properties)]), call);
    assert.deepEqual([refused.validation.error?.code, refused.error?.code, f.contents()], ['AuthorizationFailed', 'AuthorizationFailed', before], condition);
  }
  const { call } = await f.caller([roles.contributor, subscription], [roles.rbacAdmin, subscription, { condition: `${type} OR ${who}`, conditionVersion: '2.0' }]);
  const open = await f.deploy(forSubscription([made, assignment({ principalType: later })]), call);
  assert.notEqual(open.validation.error?.code, 'AuthorizationFailed');
  // A nested deployment that runs after the assignment cannot define its role.
  const fresh = await fixture(t), before = fresh.contents();
  const after = nested('after', template([], { parameters: { value: text } }), { value: principalOutput }, { resourceGroup: 'apps', dependsOn: ['identity', 'grant'] });
  const unknown = { ...grant(principalId, randomUUID()), name: randomUUID(), dependsOn: ['identity'] };
  const late = await fresh.deploy(forSubscription([{ ...identityModule(), resourceGroup: 'apps' }, unknown, { ...after, dependsOn: ['identity', `[subscriptionResourceId('Microsoft.Authorization/roleAssignments', '${unknown.name}')]`],
    properties: { ...after.properties, parameters: { value: { value: "[reference(resourceId('apps', 'Microsoft.Resources/deployments', 'identity'), '2022-09-01').outputs.principalId.value]" } } } }]));
  assert.deepEqual([late.validation.error?.code, late.error?.code, fresh.contents()], ['GlobalStackRoleNotSupported', 'GlobalStackRoleNotSupported', before], JSON.stringify(late));
});

test('a condition with a negation passes while a value that is not known yet can still make it true', async t => {
  const f = await fixture(t), attribute = name => `@Request[Microsoft.Authorization/roleAssignments:${name}] ForAnyOfAnyValues:`;
  const type = `${attribute('PrincipalType')}StringEqualsIgnoreCase {'ServicePrincipal'}`, who = `${attribute('PrincipalId')}GuidEquals {${randomUUID()}}`;
  succeeded(await f.deploy(template([identity])));
  for (const condition of [`!(${type} AND ${who})`, `!(${type}) OR !(${who})`]) {
    const { call } = await f.caller([roles.contributor, group], [roles.rbacAdmin, group, { condition, conditionVersion: '2.0' }]);
    const assignment = { ...grant(''), properties: { principalId: "[reference('worker').principalId]", roleDefinitionId: roleId(roles.reader) } };
    succeeded(await f.deploy(template([identity, assignment]), call));
  }
  // Two comparisons of values that are all known can only give one result.
  const properties = { principalId: randomUUID(), principalType: 'ServicePrincipal' }, action = 'Microsoft.Authorization/roleAssignments/write';
  const allowed = (condition, requested, pending) => evaluateDelegationCondition(condition, { action, requested, existing: null, pending });
  assert.deepEqual([type, who, `!(${type})`, `!(${who})`, `${type} AND ${who}`, `${type} OR ${who}`, `!(${type} AND ${who})`].map(condition => [allowed(condition, properties), allowed(condition, {}), allowed(condition, {}, ['principalId'])]),
    [[true, false, false], [false, false, true], [false, false, false], [true, false, true], [false, false, false], [true, false, true], [true, false, true]]);
});

test('a nested deployment that runs later does not make a value unknown', async t => {
  const f = await fixture(t), worker = `${group}/providers/Microsoft.ManagedIdentity/userAssignedIdentities/worker`, name = randomUUID();
  succeeded(await f.deploy(template([{ ...identity, tags: { role: `${definitions}/${randomUUID()}` } }])));
  const before = f.contents(), second = nested('second', template([{ ...identity, name: 'second' }], { outputs: { value: { ...text, value: "[reference('second').principalId]" } } }), {}, { resourceGroup: 'apps' });
  const assignment = { ...grant(randomUUID()), name };
  assignment.properties.roleDefinitionId = `[reference('${worker}', '2023-01-31', 'full').tags.role]`;
  const waiting = nested('later', template([], { parameters: { value: text } }), { value: "[reference(resourceId('apps', 'Microsoft.Resources/deployments', 'second'), '2022-09-01').outputs.value.value]" },
    { resourceGroup: 'apps', dependsOn: ['second', `[subscriptionResourceId('Microsoft.Authorization/roleAssignments', '${name}')]`] });
  for (const resources of [[assignment], [second, assignment, waiting]]) {
    const result = await f.deploy(forSubscription(resources), f.admin, 'again');
    assert.deepEqual([result.validation.error?.code, result.error?.code, f.contents()], ['GlobalStackRoleNotSupported', 'GlobalStackRoleNotSupported', before], JSON.stringify(result));
  }
});

test('a value of a resource that the same deployment writes is judged when it is written', async t => {
  const old = randomUUID(), next = randomUUID(), worker = `${group}/providers/Microsoft.ManagedIdentity/userAssignedIdentities/worker`;
  const read = `[reference('${worker}', '2023-01-31', 'full').tags.value]`, tagged = value => template([{ ...identity, tags: { value } }], { parameters: { later: { ...text, defaultValue: '' } } });
  const source = nested('source', template([], { outputs: { value: { ...text, value: `[reference('${subscription}/resourceGroups/other/providers/Microsoft.ManagedIdentity/userAssignedIdentities/far', '2023-01-31').principalId]` } } }), {}, { resourceGroup: 'other' });
  const changes = {
    'a module': [nested('tagged', tagged(next), {}, { resourceGroup: 'apps' })],
    'a module that waits': [source, nested('tagged', tagged(next), { later: "[reference('source').outputs.value.value]" }, { resourceGroup: 'apps', dependsOn: ['source'] })],
  };
  const condition = `@Request[Microsoft.Authorization/roleAssignments:PrincipalId] ForAnyOfAnyValues:GuidEquals {${next}}`;
  for (const [how, resources] of Object.entries(changes)) {
    for (const delegated of [false, true]) {
      const f = await fixture(t), { call } = await f.caller([roles.contributor, subscription], [roles.rbacAdmin, subscription, { condition, conditionVersion: '2.0' }]);
      await f.admin('PUT', `${subscription}/resourceGroups/other/providers/Microsoft.ManagedIdentity/userAssignedIdentities/far`, { location: 'westeurope' }, '2023-01-31');
      await f.admin('PUT', worker, { location: 'westeurope', tags: { value: old } }, '2023-01-31');
      succeeded(await f.deploy(forSubscription([grant(old)])));
      const assignment = grant(read, roles.reader, { dependsOn: ['tagged'] });
      // Until the deployment writes the identity, its value is final.
      const before = f.contents(), stale = await f.deploy(forSubscription([nested('group', template([{ ...identity, name: 'second' }]), {}, { resourceGroup: 'apps' }), { ...assignment, dependsOn: [] }]), call);
      assert.deepEqual([stale.validation.error?.code, stale.error?.code, f.contents()], ['AuthorizationFailed', 'AuthorizationFailed', before]);
      succeeded(await f.deploy(forSubscription([...resources, assignment]), delegated ? call : f.admin, 'change'));
      assert.equal((await f.admin('GET', `${subscription}${assignments}/${assignment.name}`)).body.properties.principalId, next, how);
    }
  }
  // The same holds for an assignment in a resource group.
  const f = await fixture(t), { call } = await f.caller([roles.contributor, group], [roles.rbacAdmin, group, { condition, conditionVersion: '2.0' }]);
  await f.admin('PUT', worker, { location: 'westeurope', tags: { value: old } }, '2023-01-31');
  const inGroup = grant(read, roles.reader, { dependsOn: ['worker'] });
  succeeded(await f.deploy(template([{ ...identity, tags: { value: next } }, inGroup]), call));
});

test('the properties of an assignment in a module that waits can be one expression', async t => {
  const f = await fixture(t), { principal, call } = await f.caller([roles.owner, group], [roles.contributor, subscription]);
  const module = guid => nested('roles', forSubscription([{ ...grant(''), properties: "[variables('grant')]" }], { parameters: { later: text }, variables: { grant: { principalId: principal, roleDefinitionId: roleId(guid) } } }),
    { later: principalOutput }, { ...atSubscription, dependsOn: ['identity'] });
  for (const [guid, as, code] of [[randomUUID(), f.admin, 'GlobalStackRoleNotSupported'], [roles.owner, call, 'AuthorizationFailed']]) {
    await refusedLate(f, code, template([identityModule(), module(guid)]), as);
  }
  succeeded(await f.deploy(template([identityModule(), module(roles.reader)])));
});

test('the names of the properties can be expressions, also in a module that waits', async t => {
  const f = await fixture(t), principalId = randomUUID(), key = "[concat('role', 'DefinitionId')]";
  const assignment = (guid, names = { [key]: roleId(guid) }) => ({ ...grant(''), properties: { principalId, ...names } });
  const module = (resource, waits) => template([identityModule(), nested('roles', forSubscription([resource], { parameters: { later: { ...text, defaultValue: 'DefinitionId' } } }), waits ? { later: principalOutput } : {}, { ...atSubscription, dependsOn: ['identity'] })]);
  const before = f.contents();
  const result = await f.deploy(module(assignment(randomUUID()), false));
  assert.deepEqual([result.validation.error?.code, result.error?.code, f.contents()], ['GlobalStackRoleNotSupported', 'GlobalStackRoleNotSupported', before], JSON.stringify(result));
  await refusedLate(f, 'GlobalStackRoleNotSupported', module(assignment(randomUUID()), true));
  await refusedLate(f, 'InvalidRequestContent', module(assignment(null, { "[concat('role', parameters('later'))]": roleId(roles.reader) }), true));
  const good = assignment(roles.reader);
  for (const waits of [true, false]) succeeded(await f.deploy(module(good, waits), f.admin, 'good'));
  assert.equal((await f.admin('GET', `${subscription}${assignments}/${good.name}`)).body.properties.principalId, principalId);
});

test('a template is valid whatever a module makes of a value that it waits for', async t => {
  const principalId = randomUUID(), made = f => granted(f).length;
  const module = (resources, extra = {}) => nested('roles', { ...forSubscription(resources), parameters: { later: text } }, { later: principalOutput }, { ...atSubscription, dependsOn: ['identity'], ...extra });
  const named = { ...grant(principalId), name: "[guid(string(createArray(parameters('later'))))]" };
  const inner = extra => nested('inner', forSubscription([grant(principalId)]), {}, { ...atSubscription, ...extra });
  const cases = {
    "the deployment's name as a value": [{ ...grant(principalId), name: '[guid(deployment().name)]' }],
    "the deployment's name in a condition": [{ ...grant(principalId), condition: '[not(empty(deployment().name))]' }, { ...grant(principalId, roles.owner), condition: '[empty(deployment().name)]' }],
    "the deployment's name in a count": [{ ...grant(principalId), name: '[guid(string(copyIndex()))]', copy: { name: 'loop', count: "[if(equals(deployment().name, 'roles'), 1, 2)]" } }],
    "the deployment's name in a target": [inner({ subscriptionId: "[if(equals(deployment().name, 'roles'), subscription().subscriptionId, 'none')]" })],
    "the deployment's properties": [{ ...grant(principalId), condition: "[contains(deployment(), 'properties')]" }, { ...grant(principalId, roles.owner), condition: "[not(contains(deployment(), 'properties'))]" }],
    'a name made from the value': [named],
    'a count made from the value': [{ ...grant(principalId), name: '[guid(string(copyIndex()))]', copy: { name: 'loop', count: "[if(empty(parameters('later')), 2, 1)]" } }],
  };
  for (const [what, resources] of Object.entries(cases)) {
    const f = await fixture(t);
    // An assignment that exists, under the name that a placeholder for the value would give.
    for (const value of ['[{}]', '[null]', '[""]']) {
      const taken = await f.deploy(forSubscription([{ ...grant(randomUUID()), name: `[guid('${value}')]` }]), f.admin, 'taken');
      succeeded(taken);
    }
    const before = made(f);
    for (let round = 0; round < 2; round += 1) {
      const result = await f.deploy(template([identityModule(), module(resources)]));
      assert.deepEqual([result.validation.status, result.state, made(f)], [200, 'Succeeded', before + 1], `${what}: ${JSON.stringify(result)}`);
    }
  }
});

test('a property whose name is not known yet is judged when it is written', async t => {
  const f = await fixture(t), worker = `${group}/providers/Microsoft.ManagedIdentity/userAssignedIdentities/worker`;
  const deploy = right => f.deploy(forSubscription([nested('made', template([identity]), {}, { resourceGroup: 'apps' }),
    { ...grant(''), properties: { principalId: randomUUID(), [`[if(empty(reference('${worker}', '2023-01-31').principalId), 'bad', '${right}')]`]: roleId(roles.reader) }, dependsOn: ['made'] }]), f.admin, `with-${right}`);
  succeeded(await deploy('roleDefinitionId'));
  f.store.resources.delete(worker.toLowerCase());
  const wrong = await deploy('other');
  assert.deepEqual([wrong.validation.status, wrong.state, wrong.error?.code], [200, 'Failed', 'InvalidRequestContent'], JSON.stringify(wrong));
});

test('the principal type is checked with the value that is written', async t => {
  const f = await fixture(t), principalId = randomUUID(), condition = `@Request[Microsoft.Authorization/roleAssignments:PrincipalType] StringEqualsIgnoreCase 'ServicePrincipal'`;
  const { call } = await f.caller([roles.contributor, subscription], [roles.rbacAdmin, subscription, { condition, conditionVersion: '2.0' }]);
  const source = value => nested('tagged', template([{ ...identity, tags: { value } }]), {}, { resourceGroup: 'apps' });
  const assignment = grant(principalId, roles.reader, { dependsOn: ['tagged'] }), id = `${subscription}${assignments}/${assignment.name}`;
  assignment.properties.principalType = `[reference('${group}/providers/Microsoft.ManagedIdentity/userAssignedIdentities/worker', '2023-01-31', 'full').tags.value]`;
  const refused = await f.deploy(forSubscription([source('User'), assignment]), call);
  assert.deepEqual([refused.validation.status, refused.state, refused.error.code, (await f.admin('GET', id)).status], [200, 'Failed', 'AuthorizationFailed', 404]);
  succeeded(await f.deploy(forSubscription([source('ServicePrincipal'), assignment]), call));
  assert.equal((await f.admin('GET', id)).body.properties.principalType, 'ServicePrincipal');
});

test('deleting an assignment at the subscription needs the right to, for that assignment', async t => {
  const f = await fixture(t), condition = `@Resource[Microsoft.Authorization/roleAssignments:RoleDefinitionId] ForAnyOfAnyValues:GuidEquals {${roles.reader}}`;
  const owner = await f.caller([roles.owner, group]), contributor = await f.caller([roles.contributor, subscription]), delegate = await f.caller([roles.rbacAdmin, subscription, { condition, conditionVersion: '2.0' }]);
  const made = [grant(randomUUID()), grant(randomUUID(), roles.contributor)], [reader, other] = made.map(({ name }) => `${subscription}${assignments}/${name}`);
  succeeded(await f.deploy(forSubscription(made)));
  for (const [{ call }, id] of [[owner, reader], [contributor, reader], [delegate, other]]) {
    const { status, body } = await call('DELETE', id);
    assert.deepEqual([status, body?.error?.code, (await f.admin('GET', id)).status], [403, 'AuthorizationFailed', 200]);
  }
  assert.deepEqual([(await delegate.call('DELETE', reader)).status, (await f.admin('GET', reader)).status], [200, 404]);
});

test('a role at the subscription holds in every group, and ends with its assignment', async t => {
  const f = await fixture(t), { principal, call } = await f.caller(), assignment = grant(principal), statuses = async () => Promise.all([group, other].map(async id => (await call('GET', id, undefined, '2021-04-01')).status));
  assert.deepEqual(await statuses(), [403, 403]);
  succeeded(await f.deploy(forSubscription([assignment])));
  assert.deepEqual(await statuses(), [200, 200]);
  assert.equal((await call('PUT', group, { location: 'westeurope' }, '2021-04-01')).status, 403);
  assert.equal((await f.admin('DELETE', `${subscription}${assignments}/${assignment.name}`)).status, 200);
  assert.deepEqual(await statuses(), [403, 403]);
});

test('an evaluation profile has no role assignments at the subscription', async () => {
  const store = new ResourceStore(), profile = evaluationProfile({ GLOBALSTACK_EVALUATION_PROFILE: 'private-storage' });
  store.putResourceGroup(localIdentity.subscriptionId, 'apps', { location: 'westeurope' });
  const handle = createArmRequestHandler({ store, profile, authorization: {} });
  const url = `${group}/providers/Microsoft.Resources/deployments/main`;
  const deploy = async (method, suffix, body, validationLevel) => {
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify({ properties: { mode: 'Incremental', template: body, validationLevel } }))]), {
      method, url: `${url}${suffix}?api-version=2022-09-01`,
      headers: { authorization: `Bearer ${localIdentity.accessToken}`, 'content-type': 'application/json' },
    });
    let status, answer;
    await handle(req, { setHeader() {}, writeHead(code) { status = code; return this; }, end(text) { answer = JSON.parse(text); } });
    return [status, answer.error?.code];
  };
  const network = { type: 'Microsoft.Network/virtualNetworks', apiVersion: '2023-09-01', name: 'net', location: 'westeurope', properties: { addressSpace: { addressPrefixes: ['10.0.0.0/16'] } } };
  const assignment = grant(randomUUID());
  const modules = [
    nested('roles', forSubscription([assignment]), {}, atSubscription),
    nested('roles', forSubscription([assignment]), {}, { scope: '[subscription().id]', location: 'westeurope' }),
    nested('roles', forSubscription([assignment], { parameters: { value: text } }),
      { value: "[reference(resourceId('Microsoft.Network/virtualNetworks', 'net'), '2023-09-01', 'Full').id]" }, atSubscription),
  ];
  for (const module of modules) {
    const body = template([network, module]);
    for (const [method, suffix, level] of [['POST', '/validate'], ['POST', '/validate', 'Template'], ['PUT', '']]) {
      assert.deepEqual(await deploy(method, suffix, body, level), [501, 'GlobalStackNotInEvaluationProfile']);
      assert.deepEqual([[...store.resources.keys()], [...store.resourceGroups.keys()], [...store.deployments.keys()]], [[], [group.toLowerCase()], []]);
    }
  }
  const allowed = template([network, nested('roles', template([assignment]))]);
  assert.deepEqual(await deploy('POST', '/validate', allowed), [200, undefined]);
  assert.deepEqual(await deploy('PUT', '', allowed), [201, undefined]);
  assert.deepEqual(granted({ store }), [`${group}${assignments}/${assignment.name}`.toLowerCase()]);
});

test('a request body that is too large is refused at every scope and the emulator goes on', async t => {
  const server = createArmServer({ store: new ResourceStore() });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  t.after(() => { server.closeAllConnections(); return new Promise(done => server.close(done)); });
  const send = (method, path, version, body) => fetch(`http://127.0.0.1:${server.address().port}${path}?api-version=${version}`, { method, body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(10_000), headers: { authorization: `Bearer ${localIdentity.accessToken}`, 'content-type': 'application/json' } });
  assert.equal((await send('PUT', group, '2021-04-01', { location: 'westeurope' })).status, 201);
  const resource = `${group}/providers/Microsoft.ManagedIdentity/userAssignedIdentities/worker`;
  assert.equal((await send('PUT', resource, '2023-01-31', { location: 'westeurope' })).status, 201);
  for (const scope of [subscription, group, resource]) {
    const refused = await send('PUT', `${scope}${assignments}/${randomUUID()}`, '2022-04-01', { properties: { description: 'x'.repeat(9 * 1024 * 1024) } });
    assert.deepEqual([refused.status, (await refused.json()).error.code], [413, 'RequestBodyTooLarge'], scope);
    assert.equal((await send('GET', group, '2021-04-01')).status, 200, scope);
  }
});
