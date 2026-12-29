import { createReplayTransport } from './arm-replay-transport.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';

const catalog = JSON.parse(await readFile(new URL('../../../fixtures/azure-scenario-captures/builtin-role-catalog.json', import.meta.url)));
for (const role of catalog.roles) test(`group ${role.name} assignment remains readable and immutable until deletion`, async t => {
  const subscription = '00000000-0000-0000-0000-000000000000';
  const group = `/subscriptions/${subscription}/resourceGroups/independent-role-group`;
  const store = new ResourceStore();
  store.putResourceGroup(subscription, 'independent-role-group', { location: 'westus2' });
  const server = createArmServer({ store });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  t.after(async () => { server.closeAllConnections(); await new Promise(done => server.close(done)); });
  async function request(method, path, body) {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${path}?api-version=2022-04-01`, {
      method, headers: { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  }
  const collection = `${group}/providers/Microsoft.Authorization/roleAssignments`;
  const name = '12345678-1234-4234-8234-123456789012';
  const path = `${collection}/${name}`;
  const properties = { principalId: '87654321-4321-4321-8321-210987654321', principalType: 'ServicePrincipal',
    roleDefinitionId: `/subscriptions/${subscription}/providers/Microsoft.Authorization/roleDefinitions/${role.id}` };
  const missing = await request('GET', path);
  assert.equal(missing.status, 404);
  assert.equal(missing.body.error.message, `The role assignment '${name}' is not found.`);
  assert.equal((await request('PUT', path, { properties })).status, 201);
  const read = await request('GET', path);
  assert.equal(read.status, 200); assert.equal(read.body.properties.scope, group);
  assert.equal(read.body.properties.principalId, properties.principalId);
  const listed = await request('GET', collection);
  assert.equal(listed.status, 200); assert.equal(listed.body.value.length, 1);
  const changed = await request('PUT', path, { properties: { ...properties, principalId: '99999999-9999-4999-8999-999999999999' } });
  assert.equal(changed.status, 400); assert.equal(changed.body.error.code, 'RoleAssignmentUpdateNotPermitted');
  assert.equal((await request('GET', path)).body.properties.principalId, properties.principalId);
  const deleted = await request('DELETE', path);
  assert.equal(deleted.status, 200); assert.equal(deleted.body.properties.principalId, properties.principalId);
  assert.equal((await request('GET', path)).status, 404);
  assert.deepEqual((await request('GET', collection)).body.value, []);
});

test('a role outside the supported set is refused by name, and a malformed role ID stays a request error', async () => {
  const subscription = '00000000-0000-0000-0000-000000000000';
  const store = new ResourceStore();
  store.putResourceGroup(subscription, 'unsupported-role-group', { location: 'westus2' });
  const request = createReplayTransport({ store });
  const path = `/subscriptions/${subscription}/resourceGroups/unsupported-role-group/providers/Microsoft.Authorization/roleAssignments/12345678-1234-4234-8234-123456789012`;
  async function put(roleDefinitionId) {
    return request('PUT', `${path}?api-version=2022-04-01`, { properties: {
      principalId: '87654321-4321-4321-8321-210987654321', principalType: 'ServicePrincipal', roleDefinitionId } });
  }
  const unknownRole = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const unsupported = await put(`/subscriptions/${subscription}/providers/Microsoft.Authorization/roleDefinitions/${unknownRole}`);
  assert.equal(unsupported.status, 501);
  assert.equal(unsupported.body.error.code, 'GlobalStackRoleNotSupported');
  assert.match(unsupported.body.error.message, new RegExp(unknownRole));
  assert.equal(store.resources.size, 0);
  const malformed = await put('not-a-role-definition');
  assert.equal(malformed.status, 400);
  assert.equal(malformed.body.error.code, 'InvalidRequestContent');
});

const sub = '/subscriptions/00000000-0000-0000-0000-000000000000', group = `${sub}/resourceGroups/rg-a`, sibling = `${sub}/resourceGroups/rg-ab`;
const account = `${group}/providers/Microsoft.Storage/storageAccounts/rolelist01`, longer = `${group}/providers/Microsoft.Storage/storageAccounts/rolelist011`;
// The prefixes keep a letter in each ID, for the tests of case.
const alice = `a${randomUUID().slice(1)}`, bob = `b${randomUUID().slice(1)}`;
const collectionOf = scope => `${scope}/providers/Microsoft.Authorization/roleAssignments`;

async function assignmentLists(t) {
  const store = new ResourceStore();
  const server = createArmServer({ store });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  t.after(async () => { server.closeAllConnections(); await new Promise(done => server.close(done)); });
  async function call(method, path, version, body, filter) {
    const query = new URLSearchParams({ 'api-version': version, ...(filter ? { $filter: filter } : {}) });
    const response = await fetch(`http://127.0.0.1:${server.address().port}${path}?${query}`, {
      method, headers: { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  }
  for (const id of [group, sibling]) assert.ok((await call('PUT', id, '2021-04-01', { location: 'westus2' })).status < 300);
  for (const id of [account, longer]) {
    assert.ok((await call('PUT', id, '2023-05-01', { location: 'westus2', sku: { name: 'Standard_LRS' }, kind: 'StorageV2', properties: {} })).status < 300);
  }
  let count = 0;
  async function assign(scope, principalId = alice) {
    const id = `${collectionOf(scope)}/12345678-1234-4234-8234-${String(++count).padStart(12, '0')}`;
    const properties = { principalId, principalType: 'ServicePrincipal', roleDefinitionId: `${sub}/providers/Microsoft.Authorization/roleDefinitions/${catalog.roles[0].id}` };
    // The emulator has no PUT for an assignment at subscription scope, and serves one subscription.
    if (scope === sub || !scope.startsWith(`${sub}/`)) store.resources.set(id.toLowerCase(), { id, name: id.split('/').at(-1), type: 'Microsoft.Authorization/roleAssignments', properties: { ...properties, scope } });
    else assert.equal((await call('PUT', id, '2022-04-01', { properties })).status, 201);
    return id;
  }
  async function list(scope, filter) {
    const listed = await call('GET', collectionOf(scope), '2022-04-01', undefined, filter);
    assert.equal(listed.status, 200, JSON.stringify(listed.body));
    return listed.body.value.map(item => item.id);
  }
  return { call, assign, list };
}

test('the list of a group has an assignment on a resource in it', async t => {
  const f = await assignmentLists(t);
  const onAccount = await f.assign(account);
  assert.deepEqual(await f.list(group), [onAccount]);
});

test('a list has the assignments of the scopes above', async t => {
  const f = await assignmentLists(t);
  const onSub = await f.assign(sub), onGroup = await f.assign(group), onAccount = await f.assign(account);
  assert.deepEqual(await f.list(group), [onSub, onGroup, onAccount]);
  assert.deepEqual(await f.list(account), [onSub, onGroup, onAccount]);
});

test('a list has the assignments of the scopes below', async t => {
  const f = await assignmentLists(t);
  const container = `${account}/blobServices/default/containers/data`;
  // Reads advance the provisioning of the account.
  let state;
  for (let read = 0; read < 10 && state !== 'Succeeded'; read += 1) state = (await f.call('GET', account, '2023-05-01')).body.properties.provisioningState;
  assert.equal(state, 'Succeeded');
  const created = await f.call('PUT', container, '2023-05-01', { properties: {} });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const onSub = await f.assign(sub), onGroup = await f.assign(group), onContainer = await f.assign(container), onSibling = await f.assign(sibling);
  assert.deepEqual(await f.list(sub), [onSub, onGroup, onContainer, onSibling]);
  assert.deepEqual(await f.list(account), [onSub, onGroup, onContainer]);
});

test('atScope() leaves out the assignments below', async t => {
  const f = await assignmentLists(t);
  const onSub = await f.assign(sub), onGroup = await f.assign(group), onAccount = await f.assign(account);
  assert.deepEqual(await f.list(sub, 'atScope()'), [onSub]);
  assert.deepEqual(await f.list(group, 'atScope()'), [onSub, onGroup]);
  assert.deepEqual(await f.list(account, 'atScope()'), [onSub, onGroup, onAccount]);
});

test('principalId narrows a list to one principal, also with atScope()', async t => {
  const f = await assignmentLists(t);
  const onGroup = await f.assign(group, bob), onAccount = await f.assign(account, bob);
  await f.assign(group); await f.assign(account);
  for (const scope of [sub, group, account]) {
    assert.deepEqual(await f.list(scope, `principalId eq '${bob.toUpperCase()}'`), [onGroup, onAccount], scope);
  }
  for (const filter of [`atScope() and principalId eq '${bob}'`, `principalId eq '${bob}' and atScope()`]) {
    assert.deepEqual(await f.list(group, filter), [onGroup], filter);
  }
});

test('scopes match on whole segments and in any case', async t => {
  const f = await assignmentLists(t);
  const onGroup = await f.assign(group), onAccount = await f.assign(account), onLonger = await f.assign(longer), onSibling = await f.assign(sibling);
  assert.deepEqual(await f.list(group), [onGroup, onAccount, onLonger]);
  assert.deepEqual(await f.list(sibling), [onSibling]);
  assert.deepEqual(await f.list(longer), [onGroup, onLonger]);
  assert.deepEqual(await f.list(account.toUpperCase().replace('/SUBSCRIPTIONS/', '/subscriptions/')), [onGroup, onAccount]);
});

test('a list has no assignments of another subscription', async t => {
  const f = await assignmentLists(t);
  const own = [await f.assign(sub), await f.assign(group), await f.assign(account)];
  const other = '/subscriptions/11111111-1111-4111-8111-111111111111';
  for (const scope of [sub, group, account]) await f.assign(scope.replace(sub, other));
  for (const scope of [sub, group, account]) {
    assert.deepEqual(await f.list(scope), own, scope);
    assert.deepEqual(await f.list(scope, `principalId eq '${alice}'`), own, scope);
  }
});

test('a filter the list does not implement is refused at every scope', async t => {
  const f = await assignmentLists(t);
  for (const scope of [sub, group, account]) {
    const refused = await f.call('GET', collectionOf(scope), '2022-04-01', undefined, "roleName eq 'Reader'");
    assert.deepEqual([refused.status, refused.body.error?.code], [501, 'NotImplemented'], scope);
  }
  // Azure also resolves group membership for assignedTo().
  const assignedTo = await f.call('GET', collectionOf(group), '2022-04-01', undefined, `assignedTo('${alice}')`);
  assert.equal(assignedTo.status, 501);
  assert.match(assignedTo.body.error.message, /atScope\(\).*principalId eq/);
});

test('custom assignments stay within the defining group and prevent deletion', async () => {
  let now = Date.UTC(2026, 0, 1);
  const store = new ResourceStore({ clock: { now: () => now } }), request = createReplayTransport({ store });
  for (const name of ['rg-a', 'rg-ab']) store.putResourceGroup(sub.split('/')[2], name, { location: 'westus2' });
  const definitions = '/providers/Microsoft.Authorization/roleDefinitions/';
  const suffix = definitions + randomUUID(), version = '?api-version=2022-04-01';
  const path = group + suffix + version;
  const definition = { properties: { roleName: 'Reader A', assignableScopes: [group],
    permissions: [{ actions: ['Microsoft.Resources/subscriptions/resourceGroups/read'] }] } };
  const created = store.nowIso();
  Object.assign(definition.properties, { createdOn: 'ignored', updatedOn: 'ignored' });
  for (const description of ['Initial', 'Updated']) {
    definition.properties.description = description;
    const put = await request('PUT', path, definition);
    assert.equal(put.status, 201);
    assert.equal(put.body.properties.createdOn, created);
    assert.equal(put.body.properties.updatedOn, store.nowIso());
    assert.deepEqual((await request('GET', sub + suffix + version)).body, put.body);
    now += 1000;
  }
  const assign = (scope, subscription, extra = {}) => request('PUT', collectionOf(scope) + '/' + randomUUID() + version,
    { properties: { principalId: alice, roleDefinitionId: subscription + suffix, ...extra } });
  assert.equal((await assign(group, sub, { condition: "ActionMatches{'Microsoft.Storage/storageAccounts/read'}", conditionVersion: '2.0' })).status, 501);
  assert.equal((await assign(sibling, sub)).status, 501);
  assert.equal((await assign(group, '/subscriptions/' + randomUUID())).status, 501);
  assert.equal(store.resources.size, 1);
  assert.equal((await assign(group, sub)).status, 201);
  for (const id of [suffix, definitions + catalog.roles[0].id]) {
    const read = await request('GET', sub + id + version);
    assert.equal(read.status, 200);
    assert.deepEqual(read.body, (await request('GET', group + id + version)).body);
  }
  assert.equal((await request('GET', sub + definitions + randomUUID() + version)).status, 404);
  assert.equal((await request('DELETE', path)).status, 400);
  assert.equal((await request('GET', path)).status, 200);
});
