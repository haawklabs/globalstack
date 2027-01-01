import assert from 'node:assert/strict';
import test from 'node:test';
import { armBuiltinRoles } from '../../azure-control-plane/src/arm-authorization.mjs';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { IncomingMessage } from 'node:http';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { restoreState, serializeState } from '../../core/src/state-format.mjs';
import { recordBytes } from '../../core/src/stored-records.mjs';
import { seededRandom } from '../../core/src/world-sources.mjs';
import { createReplayTransport } from './arm-replay-transport.mjs';
import { capabilityForResourceType } from '../../core/src/azure-tier1-capabilities.mjs';

test('missing topics and workspaces differ from unsupported children on existing resources', async t => {
  const store = new ResourceStore();
  const { subscriptionId } = store;
  store.putResourceGroup(subscriptionId, 'signals', { location: 'eastus' });
  const server = createArmServer({ store });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/subscriptions/${subscriptionId}/resourceGroups/signals/providers/`;
  async function read(path, version) {
    const response = await fetch(base + path + '?api-version=' + version, {
      headers: { authorization: 'Bearer globalstack-local-token' },
    });
    const body = await response.json();
    return [response.status, body.error?.code ?? body.value];
  }

  const topic = 'Microsoft.EventGrid/topics', workspace = 'Microsoft.OperationalInsights/workspaces';
  for (const [type, version, children] of [
    [topic, '2025-02-15', ['eventSubscriptions', 'privateEndpointConnections', 'privateLinkResources']],
    [workspace, '2025-02-01', ['features', 'savedSearches']],
  ]) {
    for (const child of children) {
      const path = type + '/missing/' + child;
      assert.deepEqual(await read(path, version), [404, 'ResourceNotFound'], path);
      assert.deepEqual(await read(path.toLowerCase() + '/default', version), [404, 'ResourceNotFound'], path);
    }
    const [providerNamespace, kind] = type.split('/');
    store.putResource({ subscriptionId, resourceGroupName: 'signals', providerNamespace, typePath: kind + '/present',
      apiVersion: version, capability: capabilityForResourceType(type), body: { location: 'eastus', properties: {} } });
  }
  assert.deepEqual(await read(workspace + '/missing/tables', '2025-02-01'), [404, 'ParentResourceNotFound']);
  assert.deepEqual(await read(workspace + '/present/savedSearches', '2025-02-01'), [200, []]);
  assert.deepEqual(await read(topic + '/present/eventSubscriptions', '2025-02-15'), [501, 'GlobalStackResourceTypeNotEmulated']);
});

test('topic and workspace child GETs report ResourceGroupNotFound when the resource group is absent', async t => {
  const store = new ResourceStore();
  const { subscriptionId } = store;
  const server = createArmServer({ store });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/subscriptions/${subscriptionId}/resourceGroups/absent/providers/Microsoft.EventGrid/topics/missing/eventSubscriptions?api-version=2025-02-15`;
  const response = await fetch(url, { headers: { authorization: 'Bearer globalstack-local-token' } });
  const body = await response.json();
  assert.equal(response.status, 404);
  assert.equal(body.error.code, 'ResourceGroupNotFound');
});

test('deleted workspace lists are empty at subscription and group scope', async () => {
  const store = new ResourceStore();
  store.putResourceGroup(store.subscriptionId, 'signals', { location: 'eastus' });
  const call = createReplayTransport({ store });
  for (const scope of ['', '/resourceGroups/signals']) {
    const path = `/subscriptions/${store.subscriptionId}${scope}/providers/Microsoft.OperationalInsights/deletedWorkspaces?api-version=2023-09-01`;
    const result = await call('GET', path);
    assert.equal(result.status, 200);
    assert.deepEqual(result.body, { value: [] });
  }
});

test('the 2025 deleted workspace list is empty at subscription scope', async () => {
  const store = new ResourceStore();
  const path = `/subscriptions/${store.subscriptionId}/providers/Microsoft.OperationalInsights/deletedWorkspaces?api-version=2025-07-01`;
  const result = await createReplayTransport({ store })('GET', path);
  assert.equal(result.status, 200);
  assert.deepEqual(result.body, { value: [] });
});

const version = '2021-07-01-preview';
const scopeType = 'Microsoft.Insights/privateLinkScopes';
const settings = { ingestionAccessMode: 'Open', queryAccessMode: 'PrivateOnly' };
const scopeBody = { location: 'global', properties: { accessModeSettings: settings } };

function monitorFixture(options) {
  const store = new ResourceStore(options);
  store.putResourceGroup(store.subscriptionId, 'signals', { location: 'westus2' });
  const call = createReplayTransport({ store });
  const subscription = '/subscriptions/' + store.subscriptionId;
  const group = subscription + '/resourceGroups/signals';
  const base = group + '/providers/';
  const scope = base + scopeType + '/scope';
  const request = async (method, id, body, status = 200, api = version) => {
    const result = await call(method, id + '?api-version=' + api, body);
    assert.equal(result.status, status, method + ' ' + id + ' ' + JSON.stringify(result.body?.error));
    return result.body;
  };
  return { store, call, request, subscription, group, base, scope };
}

test('Monitor scope updates retain the scope ID and rejected writes leave the scope unchanged', async () => {
  const { request, subscription, base, scope } = monitorFixture();
  const first = await request('PUT', scope, scopeBody, 201);
  assert.equal(first.properties.accessModeSettings.exclusions, null);
  assert.ok(first.properties.scopeId);
  const second = await request('PUT', scope, scopeBody, 201);
  assert.equal(second.properties.scopeId, first.properties.scopeId);
  await request('PATCH', scope, { tags: { a: '1' }, properties: null });
  const updated = await request('PATCH', scope, { tags: null, properties: { accessModeSettings: { ...settings, queryAccessMode: 'Open' } } });
  assert.deepEqual(updated.tags, { a: '1' });
  assert.equal(updated.properties.accessModeSettings.queryAccessMode, 'Open');
  for (const [body, code] of [
    [{ ...scopeBody, location: 'westus2' }, 'LocationNotAvailableForResourceType'], [{}, 'LocationRequired'],
    [{ location: 'global' }, 'BadRequest'], [{ location: 'global', properties: { accessModeSettings: {} } }, 'BadRequest'],
    [{ location: 'global', properties: { accessModeSettings: { ...settings, ingestionAccessMode: 'bad' } } }, 'BadRequest'],
  ]) assert.equal((await request('PUT', scope, body, 400)).error.code, code);
  for (const [exclusions, status] of [[123, 400], [[{ queryAccessMode: 'Open' }], 501]]) {
    await request('PUT', scope, { location: 'global', properties: { accessModeSettings: { ...settings, exclusions } } }, status);
  }
  await request('PATCH', scope, { properties: [] }, 400);
  for (const method of ['PUT', 'PATCH']) {
    // The transport treats a literal null as an absent body.
    await request(method, scope, { toJSON: () => null }, 400);
    await request(method, scope, { ...scopeBody, tags: { invalid: [] } }, 400);
  }
  assert.deepEqual(await request('GET', scope, undefined, 200, '2023-06-01-preview'), updated);
  for (const prefix of [base, subscription + '/providers/']) assert.deepEqual((await request('GET', prefix + scopeType)).value, [updated]);
  const exclusions = await request('PUT', scope, { location: 'global', properties: { accessModeSettings: { ...settings, exclusions: 'x' } } }, 201);
  assert.deepEqual(exclusions.properties.accessModeSettings.exclusions, []);
  const old = await request('PUT', scope + 'old', { location: 'global', properties: {} }, 201, '2019-10-17-preview');
  assert.equal(old.properties.accessModeSettings, undefined);
  const upper = await request('PUT', scope + 'old', { location: 'global', properties: {} }, 201, '2019-10-17-PREVIEW');
  assert.deepEqual(upper.properties, old.properties);
  await request('PATCH', scope + 'old', { location: 'westus2', tags: { a: '1' } }, 400);
  const patched = await request('PATCH', scope + 'old', { location: 'global', tags: { a: '1' } });
  assert.deepEqual(patched.tags, { a: '1' });
  assert.deepEqual(patched.properties, old.properties);
  await request('PUT', scope + 'old', { location: 'global' }, 400);
});

test('restoring Monitor scopes with the same seed keeps IDs distinct and advances ETags', async () => {
  const { store, request, scope } = monitorFixture();
  store.random = seededRandom(1);
  const first = await request('PUT', scope, scopeBody, 201);
  for (const [method, id, body] of [['PUT', scope + '2', scopeBody], ['PUT', scope, scopeBody], ['PATCH', scope, { tags: { a: '1' } }]]) {
    const restored = monitorFixture();
    restored.store.random = seededRandom(1);
    restored.store.resources.set(scope.toLowerCase(), structuredClone(store.resources.get(scope.toLowerCase())));
    const result = await restored.request(method, id, body, method === 'PUT' ? 201 : 200);
    assert.equal(result.properties.scopeId === first.properties.scopeId, id === scope);
    assert.notEqual(result.etag, first.etag);
  }
});

test('Monitor scope PUT evaluates policy against retained tags', async () => {
  const { request, subscription, scope } = monitorFixture();
  const tags = { owner: 'team' };
  const before = await request('PUT', scope, { ...scopeBody, tags }, 201);
  const auth = subscription + '/providers/Microsoft.Authorization/';
  const policyDefinitionId = auth + 'policyDefinitions/owner';
  await request('PUT', policyDefinitionId, { properties: { mode: 'All', policyRule: {
    if: { field: "tags['owner']", equals: 'team' }, then: { effect: 'deny' },
  } } }, 201, '2023-04-01');
  await request('PUT', auth + 'policyAssignments/owner', { properties: { policyDefinitionId } }, 201, '2023-04-01');
  for (const body of [{ ...scopeBody, tags }, scopeBody, { ...scopeBody, tags: null }]) {
    assert.equal((await request('PUT', scope, body, 403)).error.code, 'RequestDisallowedByPolicy');
  }
  assert.deepEqual(await request('GET', scope), before);
  assert.deepEqual((await request('PUT', scope, { ...scopeBody, tags: {} }, 201)).tags, {});
});

test('policy sees the exclusions of a Monitor scope as they are stored', async () => {
  const { request, subscription, scope } = monitorFixture();
  const auth = subscription + '/providers/Microsoft.Authorization/';
  const policyDefinitionId = auth + 'policyDefinitions/exclusions';
  await request('PUT', policyDefinitionId, { properties: { mode: 'All', policyRule: {
    if: { allOf: [{ field: 'type', equals: scopeType },
      { field: scopeType + '/accessModeSettings.exclusions[*].queryAccessMode', equals: 'PrivateOnly' }] }, then: { effect: 'deny' },
  } } }, 201, '2023-04-01');
  await request('PUT', auth + 'policyAssignments/exclusions', { properties: { policyDefinitionId } }, 201, '2023-04-01');
  const errors = [];
  for (const exclusions of [[], 'x']) {
    errors.push((await request('PUT', scope, { location: 'global', properties: { accessModeSettings: { ...settings, exclusions } } }, 403)).error.code);
  }
  assert.deepEqual(errors, ['RequestDisallowedByPolicy', 'RequestDisallowedByPolicy']);
});

test('policy sees the location and the linked ID of Monitor writes as they are stored', async () => {
  const { request, subscription, base, scope } = monitorFixture();
  const auth = subscription + '/providers/Microsoft.Authorization/';
  const workspace = base + 'Microsoft.OperationalInsights/workspaces/logs', link = scope + '/scopedResources/logs';
  await request('PUT', workspace, { location: 'westus2' }, 201, '2022-10-01');
  await request('PUT', scope, scopeBody, 201);
  for (const [name, field, match] of [['region', 'location', 'global'], ['link', scopeType + '/scopedResources/linkedResourceId', workspace]]) {
    const policyDefinitionId = auth + 'policyDefinitions/' + name;
    await request('PUT', policyDefinitionId, { properties: { mode: 'All', policyRule: { if: { field, match }, then: { effect: 'deny' } } } }, 201, '2023-04-01');
    await request('PUT', auth + 'policyAssignments/' + name, { properties: { policyDefinitionId } }, 201, '2023-04-01');
  }
  for (const location of ['global', 'GLOBAL']) await request('PUT', scope + '2', { ...scopeBody, location }, 403);
  for (const linkedResourceId of [workspace, workspace.replace('Microsoft.OperationalInsights', 'microsoft.operationalinsights')]) {
    await request('PUT', link, { properties: { linkedResourceId } }, 403);
  }
  for (const id of [scope + '2', link]) await request('GET', id, undefined, 404);
});

test('Monitor writes refuse a wrong API version type and a long linked ID without failing', async () => {
  const { request, base, scope } = monitorFixture();
  const deployment = base + 'Microsoft.Resources/deployments/typed';
  await request('PUT', deployment, { properties: { mode: 'Incremental', template: { $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#',
    contentVersion: '1.0.0.0', resources: [{ type: scopeType, name: 'scope', apiVersion: [version], location: 'global', properties: {} }] } } }, 201, '2022-09-01');
  assert.equal((await request('GET', deployment, undefined, 200, '2022-09-01')).properties.provisioningState, 'Failed');
  await request('GET', scope, undefined, 404);
  await request('PUT', scope, scopeBody, 201);
  const started = performance.now();
  const refused = await request('PUT', scope + '/scopedResources/logs', { properties: { linkedResourceId: '/providers/Microsoft.Insights' + '/components/app'.repeat(20000) } }, 400);
  assert.equal(refused.error.code, 'LinkedInvalidPropertyId');
  assert.ok(performance.now() - started < 1000);
});

test('a policy can change only the tags of a Monitor scope', async () => {
  for (const [field, value, status] of [['privateEndpointConnections', [], 501], ['accessModeSettings.exclusions', 'x', 501], ['tags', 'team', 201]]) {
    const { request, subscription, scope } = monitorFixture();
    const auth = subscription + '/providers/Microsoft.Authorization/';
    const policyDefinitionId = auth + 'policyDefinitions/add';
    await request('PUT', policyDefinitionId, { properties: { mode: 'All', policyRule: {
      if: { field: 'type', equals: scopeType }, then: { effect: 'append', details: [{ field: field === 'tags' ? "tags['owner']" : scopeType + '/' + field, value }] },
    } } }, 201, '2023-04-01');
    await request('PUT', auth + 'policyAssignments/add', { properties: { policyDefinitionId } }, 201, '2023-04-01');
    const result = await request('PUT', scope, scopeBody, status);
    if (status === 201) assert.deepEqual(result.tags, { owner: value });
    else assert.equal(result.error.code, 'GlobalStackPolicyEffectNotSupported');
    await request('GET', scope, undefined, status === 201 ? 200 : 404);
  }
});

test('Monitor scope writes reject invalid tags appended by policy without changing the scope', async () => {
  for (const [method, value] of [['PUT', 123], ['PATCH', []]]) {
    const { request, subscription, scope } = monitorFixture();
    const before = await request('PUT', scope, scopeBody, 201);
    const auth = subscription + '/providers/Microsoft.Authorization/';
    const policyDefinitionId = auth + 'policyDefinitions/owner';
    await request('PUT', policyDefinitionId, { properties: { mode: 'All', policyRule: {
      if: { field: 'type', equals: scopeType },
      then: { effect: 'append', details: [{ field: "tags['owner']", value }] },
    } } }, 201, '2023-04-01');
    await request('PUT', auth + 'policyAssignments/owner', { properties: { policyDefinitionId } }, 201, '2023-04-01');
    const body = method === 'PUT' ? scopeBody : { tags: { a: '1' } };
    assert.equal((await request(method, scope, body, 400)).error.code, 'BadRequest');
    assert.deepEqual(await request('GET', scope), before);
  }
});

test('Monitor ignores unsupported fields and derives read-only scope properties', async () => {
  const { request, scope } = monitorFixture();
  const body = { ...scopeBody, sku: [], identity: false, kind: [], properties: {
    ...scopeBody.properties, sku: {}, privateEndpointConnections: 'bad', provisioningState: false, scopeId: [],
  } };
  const created = await request('PUT', scope, body, 201);
  assert.equal(typeof created.properties.scopeId, 'string');
  for (const item of [created, await request('PATCH', scope, body), await request('GET', scope)]) {
    assert.equal(item.sku, undefined);
    assert.equal(item.identity, undefined);
    assert.equal(item.kind, null);
    assert.deepEqual(item.properties, { scopeId: created.properties.scopeId, provisioningState: 'Succeeded',
      accessModeSettings: { ...settings, exclusions: null } });
  }
});

test('Monitor writes reject malformed JSON without changing the store', async t => {
  const { request, base, scope } = monitorFixture();
  const before = await request('PUT', scope, scopeBody, 201);
  // The replay transport normally serializes every payload as valid JSON.
  t.mock.method(IncomingMessage.prototype, 'iterator', async function* () { yield '{'; }, { times: 1 });
  await request('PATCH', scope, {}, 400);
  assert.deepEqual(await request('GET', scope), before);
  const { tags } = await request('PATCH', scope, { raw: 'x', tags: { a: '1' } });
  assert.deepEqual(tags, { a: '1' });
  const patched = await request('GET', scope);
  const linkedResourceId = base + 'Microsoft.OperationalInsights/workspaces/logs';
  await request('PUT', linkedResourceId, { location: 'westus2' }, 201, '2022-10-01');
  for (const id of [scope + '2', scope + '/scopedResources/logs']) {
    t.mock.method(IncomingMessage.prototype, 'iterator', async function* () { yield '{'; }, { times: 1 });
    await request('PUT', id, {}, 400);
    await request('GET', id, undefined, 404);
  }
  assert.deepEqual(await request('GET', scope), patched);
});

test('Monitor tag patches preserve unknown stored settings but explicit settings are validated', async t => {
  const { store, request, subscription, scope } = monitorFixture();
  await request('PUT', scope, scopeBody, 201);
  const stored = store.resources.get(scope.toLowerCase());
  const { etag, systemData } = stored;
  const later = new Date(Date.parse(systemData.lastModifiedAt) + 1000).toISOString();
  t.mock.method(store, 'nowIso', () => later);
  stored.properties.accessModeSettings.queryAccessMode = 'Unknown';
  const properties = structuredClone(stored.properties);
  const patched = await request('PATCH', scope, { tags: { a: '1' } });
  assert.deepEqual(patched.tags, { a: '1' });
  assert.deepEqual(patched.properties, properties);
  assert.notEqual(patched.etag, etag);
  assert.deepEqual(patched.systemData, { ...systemData, lastModifiedAt: later });
  await request('PATCH', scope, { properties }, 400);
  assert.deepEqual(await request('GET', scope), patched);
  stored.properties.accessModeSettings.future = 'kept';
  const auth = subscription + '/providers/Microsoft.Authorization/';
  const policyDefinitionId = auth + 'policyDefinitions/owner';
  await request('PUT', policyDefinitionId, { properties: { mode: 'All', policyRule: {
    if: { field: 'type', equals: scopeType }, then: { effect: 'append', details: [{ field: "tags['owner']", value: 'team' }] },
  } } }, 201, '2023-04-01');
  await request('PUT', auth + 'policyAssignments/owner', { properties: { policyDefinitionId } }, 201, '2023-04-01');
  const owned = await request('PATCH', scope, { tags: { a: '2' } });
  assert.deepEqual(owned.tags, { a: '2', owner: 'team' });
  assert.deepEqual(owned.properties, { ...properties, accessModeSettings: { ...properties.accessModeSettings, future: 'kept' } });
});

test('Monitor links project membership on reads and disappear with their scope', async () => {
  const { store, request, base, scope } = monitorFixture({ maxRecordBytes: Infinity });
  const workspace = base + 'Microsoft.OperationalInsights/workspaces/logs';
  const links = scope + '/scopedResources', link = links + '/logs';
  const target = linkedResourceId => ({ properties: { linkedResourceId } });
  const logs = () => request('GET', workspace, undefined, 200, '2022-10-01');
  await request('PUT', workspace, { location: 'westus2', properties: { sku: { name: 'PerGB2018' } } }, 201, '2022-10-01');
  await request('PUT', link, target(workspace), 404);
  for (const child of ['privateLinkResources', 'privateEndpointConnections', 'scopedResources']) {
    const { error } = await request('GET', scope + '/' + child, undefined, 404);
    assert.equal(error.code, 'ParentResourceNotFound');
  }
  const { properties: { scopeId } } = await request('PUT', scope, scopeBody, 201);
  for (const [id, status, code] of [['x', 400, 'LinkedInvalidPropertyId'], [scope, 400, 'BadRequest'], [null, 400, 'BadRequest'],
    [workspace + 'missing', 412, 'PreconditionFailed']]) assert.equal((await request('PUT', link, target(id), status)).error.code, code);
  await request('PUT', link, { toJSON: () => null }, 400);
  for (const location of [[], 'bad!']) await request('PUT', link, { ...target(workspace), location }, 400);
  await request('PUT', link, { ...target(workspace), tags: [] }, 400);
  assert.equal((await logs()).properties.privateLinkScopedResources, undefined);
  await request('GET', link, undefined, 404);
  const before = store.records.used;
  const written = await request('PUT', link, { location: null, properties: { linkedResourceId: workspace, provisioningState: false } });
  assert.equal(written.name, 'logs');
  assert.equal(written.properties.provisioningState, 'Provisioning');
  const item = await request('GET', link);
  assert.deepEqual(item, { ...written, properties: { ...written.properties, provisioningState: 'Succeeded' } });
  assert.deepEqual(await request('GET', links), { value: [item] });
  for (const child of ['privateLinkResources', 'privateEndpointConnections']) await request('GET', link + '/' + child, undefined, 501);
  const linkTags = link + '/providers/Microsoft.Resources/tags/default';
  assert.equal((await request('PUT', linkTags, { properties: { tags: { a: '1' } } }, 400, '2022-09-01')).error.code, 'InvalidRequestContent');
  assert.deepEqual(await request('GET', link), item);
  await request('PUT', link + '2', target(workspace.toLowerCase()), 409);
  const entries = (await logs()).properties.privateLinkScopedResources;
  assert.deepEqual(entries, [{ resourceId: link, scopeId }]);
  assert.ok(store.records.used - before >= recordBytes(store.resources.get(link.toLowerCase())) + recordBytes({ properties: { entries } }));
  await request('PUT', link, target(workspace));
  assert.deepEqual((await logs()).properties.privateLinkScopedResources, entries);
  const groups = scope + '/privateLinkResources';
  const monitor = await request('GET', groups + '/azuremonitor');
  assert.deepEqual(monitor.properties.requiredMembers.slice(-3), ['oms-westus2', 'ods-westus2', 'agent-westus2']);
  assert.deepEqual(await request('GET', groups), { value: [monitor], nextLink: null });
  await request('DELETE', groups + '/azuremonitor', undefined, 501);
  const suffix = '/providers/Microsoft.Insights/diagnosticSettings/logs';
  const setting = link + suffix;
  const diagnostic = { properties: { workspaceId: workspace, logs: [{ category: 'AllLogs', enabled: true }] } };
  await request('PUT', setting, diagnostic, 200, '2021-05-01-preview');
  await request('PUT', setting + suffix, diagnostic, 200, '2021-05-01-preview');
  await request('DELETE', link, undefined, 202);
  assert.equal((await logs()).properties.privateLinkScopedResources, undefined);
  await request('PUT', link, target(workspace));
  await request('GET', setting, undefined, 404, '2021-05-01-preview');
  await request('PUT', setting, diagnostic, 200, '2021-05-01-preview');
  await request('GET', setting + suffix, undefined, 404, '2021-05-01-preview');
  await request('DELETE', scope, undefined, 202);
  assert.equal((await logs()).properties.privateLinkScopedResources, undefined);
  assert.equal((await request('DELETE', link, undefined, 404)).error.code, 'ParentResourceNotFound');
  await request('DELETE', scope, undefined, 204);
});

test('deleting a Monitor scope removes its diagnostic settings', async () => {
  const { request, base, scope } = monitorFixture();
  const setting = scope + '/providers/Microsoft.Insights/diagnosticSettings/logs';
  const workspaceId = base + 'Microsoft.OperationalInsights/workspaces/logs';
  await request('PUT', scope, scopeBody, 201);
  await request('PUT', setting, { properties: { workspaceId, logs: [{ category: 'AllLogs', enabled: true }] } }, 200, '2021-05-01-preview');
  await request('DELETE', scope, undefined, 202);
  await request('PUT', scope, scopeBody, 201);
  await request('GET', setting, undefined, 404, '2021-05-01-preview');
});

test('Monitor scope and link writes avoid enumerating links and private endpoints', async t => {
  const { store, request, base, scope } = monitorFixture();
  const linkedResourceId = base + 'Microsoft.OperationalInsights/workspaces/logs';
  await request('PUT', linkedResourceId, { location: 'westus2', properties: { sku: { name: 'PerGB2018' } } }, 201, '2022-10-01');
  const reads = t.mock.method(store.resources, 'ofType');
  for (const parent of [scope, scope + '2']) {
    await request('PUT', parent, scopeBody, 201);
    const link = parent + '/scopedResources/logs';
    await request('PUT', link, { properties: { linkedResourceId } });
    await request('PUT', link + '2', { properties: { linkedResourceId: linkedResourceId.toLowerCase() } }, 409);
  }
  const enumerated = () => reads.mock.calls.some(({ arguments: [type] }) =>
    [scopeType + '/scopedResources', 'Microsoft.Network/privateEndpoints'].includes(type));
  assert.equal(enumerated(), false);
  const updated = await request('PUT', linkedResourceId, { location: 'westus2', tags: { a: '1' },
    properties: { sku: { name: 'PerGB2018' } } }, 200, '2022-10-01');
  assert.equal(updated.properties.privateLinkScopedResources.length, 2);
  const link = scope + '/scopedResources/logs';
  const assignment = link + '/providers/Microsoft.Authorization/roleAssignments/' + crypto.randomUUID();
  const [reader] = Object.entries(armBuiltinRoles).find(([, role]) => role.name === 'Reader');
  const roleDefinitionId = '/subscriptions/' + store.subscriptionId + '/providers/Microsoft.Authorization/roleDefinitions/' + reader;
  await request('PUT', assignment, { properties: { principalId: crypto.randomUUID(), roleDefinitionId } }, 201, '2022-04-01');
  const events = '/providers/Microsoft.EventGrid/eventSubscriptions/audit';
  const other = scope + '2/scopedResources/logs' + events;
  for (const id of [link + events, other]) {
    await request('PUT', id, { properties: { destination: { endpointType: 'WebHook', properties: { endpointUrl: 'https://example.test/events' } } } }, 201, '2022-06-15');
  }
  reads.mock.resetCalls();
  const keys = t.mock.method(store.resources, 'keys');
  const values = t.mock.method(store.resources, 'values');
  const lookups = t.mock.method(store, 'getResource');
  await request('DELETE', link, undefined, 202);
  assert.equal(store.resources.linkedTo(linkedResourceId.toLowerCase()).length, 1);
  assert.equal(keys.mock.callCount(), 0);
  assert.equal(values.mock.callCount(), 0);
  assert.equal(lookups.mock.calls.some(({ arguments: [route] }) => route.typePath === 'privateLinkScopes/scope'), false);
  assert.equal(enumerated(), false);
  for (const id of [assignment, link + events]) assert.equal(store.resources.has(id.toLowerCase()), false);
  await request('PUT', link, { properties: { linkedResourceId } });
  await request('GET', assignment, undefined, 404, '2022-04-01');
  await request('GET', link + events, undefined, 404, '2022-06-15');
  await request('GET', other, undefined, 200, '2022-06-15');
  await request('DELETE', link, undefined, 202);
  await request('DELETE', scope + '2', undefined, 202);
  assert.equal(store.resources.has((scope + '2/scopedResources/logs').toLowerCase()), false);
  assert.equal(store.resources.linkedTo(linkedResourceId.toLowerCase()).length, 0);
});

test('what-if previews a Monitor scope and reports a missing parent for a scoped resource', async () => {
  const { call, base } = monitorFixture();
  const resources = [
    { type: scopeType, name: 'scope', apiVersion: version, ...scopeBody },
    { type: scopeType + '/scopedResources', name: 'scope/logs', apiVersion: version,
      properties: { linkedResourceId: base + 'Microsoft.OperationalInsights/workspaces/logs' } },
  ];
  for (const [index, resource] of resources.entries()) {
    const input = { properties: { mode: 'Incremental', template: { resources: [resource] } } };
    const accepted = await call('POST', base + 'Microsoft.Resources/deployments/check/whatIf?api-version=2022-09-01', input);
    assert.equal(accepted.status, 202);
    const poll = new URL(accepted.headers.location);
    const result = (await call('GET', poll.pathname + poll.search)).body;
    if (index === 0) {
      assert.equal(result.status, 'Succeeded');
      assert.equal(result.properties.changes[0].changeType, 'Create');
      assert.equal(result.properties.changes[0].after.properties.accessModeSettings.queryAccessMode, scopeBody.properties.accessModeSettings.queryAccessMode);
    } else {
      assert.equal(result.status, 'Failed');
      assert.match(result.error.code, /NotFound/);
    }
  }
});

test('Monitor template validation defers references and checks literal modes', async () => {
  const { request, base, scope } = monitorFixture();
  const tags = { source: 'original' };
  await request('PUT', scope, { ...scopeBody, tags }, 201);
  const deployment = base + 'Microsoft.Resources/deployments/check';
  const accessModeSettings = { ...settings, queryAccessMode: `[reference('${scope}', '${version}').accessModeSettings.queryAccessMode]` };
  const resource = { type: scopeType, name: 'copy', apiVersion: version, location: 'global', properties: { accessModeSettings } };
  const whole = { ...resource, name: 'whole', properties: { accessModeSettings: `[reference('${scope}', '${version}').accessModeSettings]` } };
  const props = { ...resource, name: 'props', properties: `[reference('${scope}', '${version}')]` };
  const full = `reference('${scope}', '${version}', 'Full')`;
  const tagged = { ...resource, name: 'tagged', location: `[${full}.location]`, tags: `[${full}.tags]` };
  const input = { properties: { mode: 'Incremental', template: { $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#',
    contentVersion: '1.0.0.0', resources: [resource, whole, props, tagged] } } };
  await request('POST', deployment + '/validate', input, 200, '2022-09-01');
  await request('PUT', deployment, input, 201, '2022-09-01');
  assert.equal((await request('GET', base + scopeType + '/copy')).properties.accessModeSettings.queryAccessMode, settings.queryAccessMode);
  assert.deepEqual((await request('GET', base + scopeType + '/whole')).properties.accessModeSettings, { ...settings, exclusions: null });
  assert.deepEqual((await request('GET', base + scopeType + '/props')).properties.accessModeSettings, { ...settings, exclusions: null });
  const copy = await request('GET', base + scopeType + '/tagged');
  assert.equal(copy.location, 'global');
  assert.deepEqual(copy.tags, tags);
  for (const [tags, code] of [[[], 'BadRequest'], [{ owner: [] }, 'BadRequest']]) {
    resource.tags = tags;
    const invalid = await request('POST', deployment + '/validate', input, 400, '2022-09-01');
    assert.equal(invalid.error.details[0].code, code);
  }
  delete resource.tags;
  for (const child of ['privateLinkResources', 'privateEndpointConnections']) {
    const readOnly = { ...input.properties, template: { ...input.properties.template, resources: [{ type: scopeType + '/' + child, name: 'scope/child', apiVersion: version, properties: {} }] } };
    await request('POST', deployment + '/validate', { properties: readOnly }, 501, '2022-09-01');
  }
  accessModeSettings.ingestionAccessMode = 'bad';
  await request('POST', deployment + '/validate', input, 400, '2022-09-01');
});

test('Monitor scope and link errors omit secure parameters from validation, deployment history and operations', async () => {
  const { request, base, scope } = monitorFixture();
  await request('PUT', scope, scopeBody, 201);
  const secret = crypto.randomUUID(), words = secret.replaceAll('-', '');
  const target = "[parameters('target')]";
  const link = { type: scopeType + '/scopedResources', name: 'scope/logs', apiVersion: version, properties: { linkedResourceId: target } };
  const net = base + 'Microsoft.Network/virtualNetworks/net';
  await request('PUT', net, { location: 'westus2', properties: { addressSpace: { addressPrefixes: ['10.9.0.0/16'] },
    subnets: [{ name: 's', properties: { addressPrefix: '10.9.1.0/24' } }] } }, 201, '2023-09-01');
  const connect = (privateLinkServiceId, group = 'azuremonitor') => ({ type: 'Microsoft.Network/privateEndpoints', name: 'pe', apiVersion: '2023-09-01', location: 'westus2',
    properties: { subnet: { id: net + '/subnets/s' }, privateLinkServiceConnections: [{ name: 'c', properties: { privateLinkServiceId, groupIds: [group] } }] } });
  const region = { type: scopeType, name: 'region', apiVersion: version, ...scopeBody, location: target };
  for (const [resource, value, code] of [
    [{ ...region, name: 'tagged', location: 'global', tags: { [target]: 'owner' } }, words.repeat(18), 'InvalidTagNameLength'],
    [{ ...region, name: 'tagged', location: 'global', tags: { owner: target } }, words.repeat(9), 'InvalidTagValueLength'],
    [region, secret, 'LocationNotAvailableForResourceType'],
    [region, words, 'LocationNotAvailableForResourceType'],
    [link, secret, 'LinkedInvalidPropertyId'],
    [link, base + 'Microsoft.OperationalInsights/workspaces/' + secret, 'PreconditionFailed'],
    [connect(scope, target), secret, 'BadRequest'],
    [connect(target), scope + secret, 'InvalidResourceReference'],
    [connect(target), scope + '/scopedResources/' + secret, 'InvalidResourceReference'],
  ]) {
    const template = { $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#',
      contentVersion: '1.0.0.0', parameters: { target: { type: 'secureString' } }, resources: [resource] };
    const deployment = base + 'Microsoft.Resources/deployments/' + code + value.length;
    const input = { properties: { mode: 'Incremental', template, parameters: { target: { value } } } };
    if ([secret, words].includes(value) && resource.type.startsWith(scopeType)) {
      const validation = await request('POST', deployment + '/validate', input, 400, '2022-09-01');
      assert.equal(validation.error.details[0].code, code);
      assert.ok(!JSON.stringify(validation).includes(value));
    }
    await request('PUT', deployment, input, 201, '2022-09-01');
    for (const path of [deployment, deployment + '/operations']) {
      const result = JSON.stringify(await request('GET', path, undefined, 200, '2022-09-01'));
      assert.ok(result.includes('Failed'));
      assert.ok(result.includes(code));
      assert.ok(!result.includes(secret) && !result.includes(words));
    }
  }
});

test('Monitor templates deploy only writable properties', async () => {
  const { store, request, base, group, scope } = monitorFixture();
  const other = group + 'logs';
  await request('PUT', other, { location: 'westus2' }, 201, '2022-09-01');
  const linkedResourceId = other + '/providers/Microsoft.OperationalInsights/workspaces/logs';
  await request('PUT', linkedResourceId, { location: 'westus2', tags: { target: linkedResourceId }, properties: { sku: { name: 'PerGB2018' } } }, 201, '2022-10-01');
  const deployment = base + 'Microsoft.Resources/deployments/check';
  const template = { $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#',
    contentVersion: '1.0.0.0', resources: [{ type: scopeType, name: 'scope', apiVersion: version, ...scopeBody },
      { type: scopeType + '/scopedResources', name: 'scope/logs', apiVersion: version, dependsOn: [scope],
        tags: { a: '1' }, kind: 'custom', sku: { name: 'Standard' }, identity: { type: 'SystemAssigned' },
        properties: { linkedResourceId: `[reference('${linkedResourceId}', '2022-10-01', 'Full').tags.target]` } }] };
  const input = { properties: { mode: 'Incremental', template } };
  await request('POST', deployment + '/validate', input, 200, '2022-09-01');
  await request('PUT', deployment, input, 201, '2022-09-01');
  const id = scope + '/scopedResources/logs';
  for (const item of [store.resources.get(id.toLowerCase()), await request('GET', id)]) {
    assert.equal(item.properties.linkedResourceId, linkedResourceId);
    for (const field of ['tags', 'kind', 'sku', 'identity']) assert.equal(item[field], undefined);
  }
});

test('listing and patching Monitor scopes reuse indexed endpoint connections', async t => {
  const { store, request, base, scope } = monitorFixture();
  const id = base + 'Microsoft.Network/privateEndpoints/shared';
  const connections = [];
  for (let i = 0; i < 4; i++) {
    await request('PUT', scope + i, scopeBody, 201);
    connections.push({ name: 'c' + i, properties: { privateLinkServiceId: scope + i } });
  }
  store.resources.set(id.toLowerCase(), { id, type: 'Microsoft.Network/privateEndpoints', properties: { privateLinkServiceConnections: connections } });
  const other = structuredClone(store.resources.get(id.toLowerCase()));
  store.resources.set(id.toLowerCase() + '2', { ...other, id: id + '2' });
  store.resources.set(id.toLowerCase(), other);
  const reads = t.mock.method(store.resources, 'ofType');
  const value = store.listResourcesByType({ subscriptionId: store.subscriptionId, resourceGroupName: 'signals',
    providerNamespace: 'Microsoft.Insights', typePath: 'privateLinkScopes' });
  for (const item of value) {
    assert.deepEqual(item.properties.privateEndpointConnections.map(each => each.properties.privateEndpoint.id), [id, id + '2']);
  }
  for (const item of value) {
    const patched = await request('PATCH', item.id, { tags: { a: '1' } });
    assert.equal(patched.properties.privateEndpointConnections[0].id, item.properties.privateEndpointConnections[0].id);
  }
  assert.equal(reads.mock.calls.some(({ arguments: [type] }) => type === 'Microsoft.Network/privateEndpoints'), false);
});

test('Monitor scope connections keep their order after a changed target and a restore', async () => {
  const { store, request, base, scope } = monitorFixture();
  const connect = (name, target) => {
    const id = base + 'Microsoft.Network/privateEndpoints/' + name;
    store.resources.set(id.toLowerCase(), { id, name, type: 'Microsoft.Network/privateEndpoints', properties: {
      privateLinkServiceConnections: [{ name: 'c', properties: { privateLinkServiceId: target } }] } });
  };
  await request('PUT', scope, scopeBody, 201);
  connect('one', scope + '2');
  connect('two', scope);
  connect('one', scope);
  const before = await request('GET', scope);
  assert.deepEqual(before.properties.privateEndpointConnections.map(each => each.properties.privateEndpoint.id.split('/').at(-1)), ['one', 'two']);
  const restored = monitorFixture();
  restoreState(restored.store, JSON.parse(JSON.stringify(serializeState(store))));
  assert.deepEqual(await restored.request('GET', scope), before);
});

test('Monitor endpoints validate the group and expose read-only connections', async () => {
  const { request, base, scope } = monitorFixture();
  const net = base + 'Microsoft.Network/virtualNetworks/net';
  const endpoint = base + 'Microsoft.Network/privateEndpoints/pe';
  const connections = scope + '/privateEndpointConnections';
  await request('PUT', scope, scopeBody, 201);
  assert.deepEqual(await request('GET', connections), { value: [] });
  await request('PUT', net, { location: 'westus2', properties: { addressSpace: { addressPrefixes: ['10.9.0.0/16'] },
    subnets: [{ name: 's', properties: { addressPrefix: '10.9.1.0/24' } }] } }, 201, '2023-09-01');
  const connect = (group, status) => request('PUT', endpoint, { location: 'westus2', properties: {
    subnet: { id: net + '/subnets/s' },
    privateLinkServiceConnections: [{ name: 'c', properties: { privateLinkServiceId: scope, groupIds: [group] } }],
  } }, status, '2023-09-01');
  await connect('blob', 400);
  await connect('azuremonitor', 201);
  const [connection] = (await request('GET', scope)).properties.privateEndpointConnections;
  assert.equal(connection.properties.privateEndpoint.id, endpoint);
  assert.equal(connection.properties.privateLinkServiceConnectionState.status, 'Approved');
  assert.deepEqual(await request('GET', connections), { value: [connection] });
  assert.deepEqual(await request('GET', connection.id), connection);
  const updated = await request('PUT', scope, scopeBody, 201);
  assert.deepEqual(updated.properties.privateEndpointConnections, [connection]);
  await request('PUT', connection.id, {}, 501);
  await request('DELETE', connection.id, undefined, 501);
  await request('DELETE', endpoint, undefined, 200, '2023-09-01');
  assert.deepEqual(await request('GET', connections), { value: [] });
  await connect('azuremonitor', 201);
  await request('DELETE', scope, undefined, 202);
  await request('GET', endpoint, undefined, 200, '2023-09-01');
});

test('a lock prevents scope changes and group deletion removes component links', async () => {
  const { request, group, base, scope, subscription } = monitorFixture();
  const other = subscription + '/resourceGroups/components';
  await request('PUT', other, { location: 'eastus' }, 201, '2022-09-01');
  const component = other + '/providers/Microsoft.Insights/components/app';
  const read = () => request('GET', component, undefined, 200, '2020-02-02');
  await request('PUT', component, { location: 'eastus', kind: 'web', properties: { Application_Type: 'web' } }, 200, '2020-02-02');
  await request('PUT', scope, scopeBody, 201);
  await request('PUT', scope + '/scopedResources/app', { properties: { linkedResourceId: component } });
  assert.equal((await read()).properties.privateLinkScopedResources.length, 1);
  const lock = base + 'Microsoft.Authorization/locks/freeze';
  await request('PUT', lock, { properties: { level: 'ReadOnly' } }, 201, '2016-09-01');
  await request('PATCH', scope, { tags: { changed: 'yes' } }, 409);
  await request('DELETE', group, undefined, 409, '2022-09-01');
  await request('DELETE', lock, undefined, 200, '2016-09-01');
  await request('DELETE', group, undefined, 202, '2022-09-01');
  assert.equal((await read()).properties.privateLinkScopedResources, undefined);
});

test('policy checks the requested API version for Monitor scope tag and property patches', async () => {
  const { request, subscription, scope } = monitorFixture();
  const before = await request('PUT', scope, scopeBody, 201);
  const auth = subscription + '/providers/Microsoft.Authorization/';
  const denied = '2023-06-01-preview';
  const policyDefinitionId = auth + 'policyDefinitions/freeze';
  await request('PUT', policyDefinitionId, { properties: { mode: 'All', policyRule: {
    if: { allOf: [{ field: 'type', equals: scopeType }, { value: '[requestContext().apiVersion]', equals: denied }] }, then: { effect: 'deny' },
  } } }, 201, '2023-04-01');
  await request('PUT', auth + 'policyAssignments/freeze', { properties: { policyDefinitionId } }, 201, '2023-04-01');
  for (const patch of [{ properties: scopeBody.properties }, { tags: { changed: 'yes' } }]) {
    assert.equal((await request('PATCH', scope, patch, 403, denied)).error.code, 'RequestDisallowedByPolicy');
  }
  assert.deepEqual(await request('GET', scope), before);
});

test('discarded Monitor link tags cannot satisfy a required-tag policy', async () => {
  const { request, subscription, base, scope } = monitorFixture();
  const linkedResourceId = base + 'Microsoft.OperationalInsights/workspaces/logs';
  await request('PUT', linkedResourceId, { location: 'westus2', properties: { sku: { name: 'PerGB2018' } } }, 201, '2022-10-01');
  await request('PUT', scope, scopeBody, 201);
  const auth = subscription + '/providers/Microsoft.Authorization/';
  const policyDefinitionId = auth + 'policyDefinitions/owner';
  await request('PUT', policyDefinitionId, { properties: { mode: 'All', policyRule: {
    if: { allOf: [{ field: 'type', equals: scopeType + '/scopedResources' }, { field: "tags['owner']", exists: false }] },
    then: { effect: 'deny' },
  } } }, 201, '2023-04-01');
  await request('PUT', auth + 'policyAssignments/owner', { properties: { policyDefinitionId } }, 201, '2023-04-01');
  const link = scope + '/scopedResources/logs';
  for (const field of [{ tags: { owner: [] } }, { location: [] }, { properties: [] }]) {
    await request('PUT', link, { properties: { linkedResourceId }, ...field }, 400);
  }
  for (const tags of [undefined, { owner: 'team' }]) {
    assert.equal((await request('PUT', link, { tags, properties: { linkedResourceId } }, 403)).error.code, 'RequestDisallowedByPolicy');
  }
  const append = auth + 'policyDefinitions/append';
  await request('PUT', append, { properties: { mode: 'All', policyRule: {
    if: { field: 'type', equals: scopeType + '/scopedResources' },
    then: { effect: 'append', details: [{ field: "tags['owner']", value: 'team' }] },
  } } }, 201, '2023-04-01');
  await request('PUT', auth + 'policyAssignments/append', { properties: { policyDefinitionId: append } }, 201, '2023-04-01');
  const result = await request('PUT', link, { properties: { linkedResourceId } }, 501);
  assert.equal(result.error.code, 'GlobalStackPolicyEffectNotSupported');
  await request('GET', link, undefined, 404);
});
