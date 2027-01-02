import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { parseFaultPlan } from '../../../apps/emulator/faults.mjs';
import { createWorld } from '../../../apps/emulator/world.mjs';
import { localIdentity } from '../../azure-control-plane/src/server-support.mjs';
import { createDigitalTwinsRouter } from '../../azure-data-plane/src/digital-twins-router.mjs';
import { capabilityForResourceType } from '../../core/src/azure-tier1-capabilities.mjs';
import { protectLocalKeys } from '../../core/src/local-keys.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';

const host = 'regression.api.eastus.digitaltwins.azure.net';
const model = { '@id': 'dtmi:test:Room;1' };

async function request(handler, method, url, headers, body) {
  const req = { method, url, headers, async *[Symbol.asyncIterator]() {
    if (body !== undefined) yield Buffer.from(body);
  } };
  let status, json;
  const res = {
    setHeader() {},
    writeHead(code) { status = code; return this; },
    end(value) { json = value ? JSON.parse(value) : undefined; },
  };
  await handler(req, res);
  return { status, json };
}

function caller(handler, headers = {}) {
  return (method, route, body, overrides) => request(handler, method, route + '?api-version=2023-10-31',
    { host, authorization: 'Bearer ' + localIdentity.accessToken, ...headers, ...overrides }, JSON.stringify(body));
}

function twins() {
  const router = createDigitalTwinsRouter();
  router.registerInstance({ instanceName: 'regression', hostName: host });
  return caller(router.handler());
}

const twinLimit = 32768;
const jsonBytes = value => Buffer.byteLength(JSON.stringify(value));

test('Digital Twins limits PUT bodies by UTF-8 bytes', async () => {
  const call = twins();
  const route = '/digitaltwins/a';
  const body = { value: 'é'.repeat((twinLimit - jsonBytes({ value: '' })) / 2) };
  assert.equal(jsonBytes(body), twinLimit);
  const created = await call('PUT', route, body);
  assert.equal(created.status, 200);
  body.value += 'x';
  for (const target of [route, '/digitaltwins/b']) {
    const rejected = await call('PUT', target, body);
    assert.deepEqual([rejected.status, rejected.json?.error?.code], [413, 'RequestBodyTooLarge']);
  }
  assert.deepEqual(await call('GET', route), created);
  assert.equal((await call('GET', '/digitaltwins/b')).status, 404);
  assert.equal((await call('PATCH', route, [])).status, 204);
});

test('Digital Twins limits PATCH bodies even when the resulting twin is small', async () => {
  const call = twins();
  const route = '/digitaltwins/a';
  const created = await call('PUT', route, {});
  assert.equal(created.status, 200);
  const patch = [{ op: 'add', path: '/value', value: '' }, { op: 'remove', path: '/value' }];
  patch[0].value = 'x'.repeat(twinLimit - jsonBytes(patch));
  assert.equal((await call('PATCH', route, patch)).status, 204);
  const before = await call('GET', route);
  patch[0].value += 'x';
  const rejected = await call('PATCH', route, patch);
  assert.deepEqual([rejected.status, rejected.json?.error?.code], [413, 'RequestBodyTooLarge']);
  assert.deepEqual(await call('GET', route), before);
});

test('Digital Twins rejects a PATCH that would store an oversized twin', async () => {
  const call = twins();
  const route = '/digitaltwins/a';
  const created = await call('PUT', route, { padding: 'é'.repeat(8000), value: '' });
  assert.equal(created.status, 200);
  const content = ({ $dtId, $etag, ...rest }) => rest;
  const patch = [{ op: 'remove', path: '/$etag' }, { op: 'replace', path: '/value', value: '' }];
  patch[1].value = 'x'.repeat(twinLimit - jsonBytes(content(created.json)));
  assert.equal((await call('PATCH', route, patch)).status, 204);
  const before = await call('GET', route);
  assert.equal(jsonBytes(content(before.json)), twinLimit);
  patch[1].value += 'x';
  assert.ok(jsonBytes(patch) < twinLimit);
  const rejected = await call('PATCH', route, patch);
  assert.deepEqual([rejected.status, rejected.json?.error?.code], [413, 'RequestBodyTooLarge']);
  assert.deepEqual(await call('GET', route), before);
});

test('Digital Twins accepts larger bodies for models, relationships and queries', async () => {
  const call = twins();
  const padding = 'x'.repeat(twinLimit);
  assert.equal((await call('POST', '/models', [{ ...model, padding }])).status, 201);
  assert.equal((await call('PUT', '/digitaltwins/a', {})).status, 200);
  assert.equal((await call('PUT', '/digitaltwins/b', {})).status, 200);
  assert.equal((await call('PUT', '/digitaltwins/a/relationships/edge', { $targetId: 'b', padding })).status, 200);
  assert.equal((await call('POST', '/query', { query: 'SELECT * FROM DIGITALTWINS', padding })).status, 200);
});

test('Digital Twins uses the first forwarded host for an exact instance lookup', async () => {
  const call = twins();
  const other = host.replace('.api.', '.wrong.');
  assert.equal((await call('GET', '/models', undefined, { host: other, 'x-forwarded-host': host + ', ' + other })).status, 200);
  assert.equal((await call('GET', '/models', undefined, { 'x-forwarded-host': other + ', ' + host })).status, 404);
  assert.equal((await call('GET', '/models')).status, 200);
});

test('a model upload rejects duplicate IDs without inserting any models', async () => {
  const call = twins();
  const other = { '@id': 'dtmi:test:Other;1' };
  const duplicate = await call('POST', '/models', [other, model, { id: model['@id'] }]);
  assert.deepEqual([duplicate.status, duplicate.json.error?.code], [409, 'ModelAlreadyExists']);
  assert.deepEqual((await call('GET', '/models')).json.value, []);
  const uploads = await Promise.all([call('POST', '/models', [other, model]), call('POST', '/models', [model])]);
  assert.deepEqual(uploads.map(upload => upload.status), [201, 409]);
});

for (const [op, path] of [['replace', '/missing'], ['add', '/missing/child'], ['add', '/temperature/child'], ['replace', '/readings/length']]) {
  test(`Digital Twins refuses ${op} at ${path} and rolls back the patch`, async () => {
    const call = twins();
    const route = '/digitaltwins/a';
    const created = await call('PUT', route, { temperature: 20, room: {}, readings: [20] });
    assert.equal(created.status, 200);
    const replace = { op: 'replace', path: '/temperature', value: 21 };
    const rejected = await call('PATCH', route, [replace, { op, path, value: 2 }]);
    assert.deepEqual([rejected.status, rejected.json?.error?.code], [400, 'JsonPatchInvalid']);
    assert.deepEqual(await call('GET', route), created);
    assert.equal((await call('PATCH', route, [replace, { op: 'add', path: '/room/name', value: 'Lab' },
      { op: 'replace', path: '/readings/0', value: 21 }])).status, 204);
    const updated = (await call('GET', route)).json;
    assert.deepEqual([updated.temperature, updated.room.name, updated.readings], [21, 'Lab', [21]]);
  });
}

for (const [op, index, expected] of [
  ['add', '0', [40, 10, 20, 30]], ['add', '1', [10, 40, 20, 30]],
  ['add', '3', [10, 20, 30, 40]], ['add', '-', [10, 20, 30, 40]],
  ['remove', '1', [10, 30]], ['replace', '1', [10, 40, 30]],
]) {
  test(`Digital Twins applies array ${op} at ${index}`, async () => {
    const call = twins();
    const route = '/digitaltwins/a';
    assert.equal((await call('PUT', route, { room: { readings: [10, 20, 30] } })).status, 200);
    const patch = [{ op, path: `/room/readings/${index}`, ...(op === 'remove' ? {} : { value: 40 }) }];
    assert.equal((await call('PATCH', route, patch)).status, 204);
    assert.deepEqual((await call('GET', route)).json.room.readings, expected);
  });
}

test('Digital Twins refuses invalid array indexes and rolls back earlier array edits', async () => {
  const call = twins();
  const route = '/digitaltwins/a';
  const created = await call('PUT', route, { readings: [10, 20] });
  assert.equal(created.status, 200);
  for (const op of ['add', 'remove', 'replace']) {
    const indexes = ['3', '-1', '01', '+1', '1.0', '1e0', '1\n', '', 'length', '4294967296'];
    if (op !== 'add') indexes.push('2', '-');
    for (const index of indexes) {
      const rejected = await call('PATCH', route, [
        { op: 'replace', path: '/readings/0', value: 40 },
        { op, path: `/readings/${index}`, value: 50 },
      ]);
      assert.deepEqual([rejected.status, rejected.json?.error?.code], [400, 'JsonPatchInvalid'], JSON.stringify({ op, index }));
      assert.deepEqual(await call('GET', route), created);
    }
  }
});

test('Digital Twins rejects nested relationship routes without changing the relationship', async () => {
  const call = twins();
  const collection = '/digitaltwins/a/relationships', route = collection + '/edge';
  assert.equal((await call('PUT', '/digitaltwins/a', {})).status, 200);
  assert.equal((await call('PUT', '/digitaltwins/b', {})).status, 200);
  const body = { $targetId: 'b' };
  const created = await call('PUT', route, body);
  assert.equal(created.status, 200);
  for (const method of ['DELETE', 'GET', 'PUT']) {
    const nested = await call(method, route + '/child', body);
    assert.deepEqual([nested.status, nested.json?.error?.code], [404, 'RouteNotFound']);
    assert.deepEqual(await call('GET', route), created);
  }
  assert.deepEqual((await call('GET', collection)).json.value, [created.json]);
  assert.equal((await call('DELETE', route)).status, 204);
  assert.deepEqual((await call('GET', collection)).json.value, []);
});

test('Digital Twins hostnames use the region slug for display names and codes', () => {
  const store = new ResourceStore(), { subscriptionId } = localIdentity;
  store.putResourceGroup(subscriptionId, 'twins', { location: 'eastus' });
  for (const [name, location] of [['display', 'East US'], ['code', 'eastus']]) {
    const { resource } = store.putResource({ subscriptionId, resourceGroupName: 'twins',
      providerNamespace: 'Microsoft.DigitalTwins', typePath: 'digitalTwinsInstances/' + name, apiVersion: '2023-01-31',
      capability: capabilityForResourceType('Microsoft.DigitalTwins/digitalTwinsInstances'), body: { location } });
    assert.equal(resource.properties.hostName, name + '.api.eastus.digitaltwins.azure.net');
  }
});

test('Digital Twins rejects injected responses and still allows delays', () => {
  const plan = effect => parseFaultPlan({ rules: [{ match: { listener: 'digitalTwins' }, effect }] }, ['digitalTwins']);
  for (const effect of [{ type: 'throttle' }, { type: 'error', status: 500, code: 'Test', message: 'Test.' }]) {
    assert.throws(() => plan(effect), { code: 'UnsupportedFault' });
  }
  assert.deepEqual(plan({ type: 'delay', ms: 1 }).rules[0].effect, { type: 'delay', ms: 1 });
});

for (const checks of ['off', 'true']) {
  test(`Digital Twins tokens work without a Graph service principal with role checks ${checks}`, async t => {
    const { tenantId, subscriptionId, clientId, clientSecret, accessToken } = localIdentity;
    const secret = process.env.GLOBALSTACK_AZURE_CLIENT_SECRET;
    t.after(() => {
      if (secret === undefined) delete process.env.GLOBALSTACK_AZURE_CLIENT_SECRET;
      else process.env.GLOBALSTACK_AZURE_CLIENT_SECRET = secret;
      localIdentity.accessToken = accessToken;
      protectLocalKeys(null);
    });
    process.env.GLOBALSTACK_AZURE_CLIENT_SECRET = randomUUID();
    const world = await createWorld({ env: { GLOBALSTACK_ROLE_CHECKS: checks, GLOBALSTACK_ENTRA_DATA_PLANE_TRUST: 'true' } });
    t.after(() => world.dispose());
    const handler = name => world.servers[name].listeners('request')[0];
    const audience = 'https://digitaltwins.azure.net';
    async function token(resource) {
      const result = await request(handler('entra'), 'POST', `/${tenantId}/oauth2/v2.0/token`,
        { host: 'localhost', 'content-type': 'application/x-www-form-urlencoded' },
        new URLSearchParams({ client_id: clientId, client_secret: clientSecret, grant_type: 'client_credentials', scope: resource + '/.default' }).toString());
      assert.equal(result.status, 200);
      return { authorization: 'Bearer ' + result.json.access_token };
    }

    const graphToken = await token('https://graph.microsoft.com');
    const principals = await request(handler('graph'), 'GET', '/v1.0/servicePrincipals', { host: 'localhost', ...graphToken });
    assert.equal(principals.status, 200);
    assert.ok(principals.json.value.some(principal => principal.appId === clientId));
    assert.equal(principals.json.value.some(principal => principal.appId === '5ce79edd-b138-46d3-96c2-59243a64d622'), false);

    const dataToken = await token(audience);
    const id = `/subscriptions/${subscriptionId}/resourceGroups/twins/providers/Microsoft.DigitalTwins/digitalTwinsInstances/regression`;
    world.runtime.digitalTwinsRouter.registerInstance({ instanceName: 'regression', hostName: host, id });
    const call = caller(handler('arm'), dataToken);
    assert.equal((await call('GET', '/models', undefined, graphToken)).status, 401);
    if (checks === 'true') {
      assert.equal((await call('GET', '/models')).status, 403);
      world.store.putResource({ subscriptionId, resourceGroupName: 'twins', scopeId: id,
        providerNamespace: 'Microsoft.Authorization', typePath: 'roleAssignments/' + randomUUID(), apiVersion: '2022-04-01',
        capability: capabilityForResourceType('Microsoft.Authorization/roleAssignments'),
        body: { properties: { scope: id, principalId: localIdentity.objectId, principalType: 'ServicePrincipal',
          roleDefinitionId: `/subscriptions/${subscriptionId}/providers/Microsoft.Authorization/roleDefinitions/d57506d4-4c8d-48b1-8587-93c323f6a5a3` } } });
      assert.equal((await call('POST', '/models', [model])).status, 403);
    }
    assert.equal((await call('GET', '/models')).status, 200);
  });
}
