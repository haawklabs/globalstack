import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { createWorld } from '../../../apps/emulator/world.mjs';
import { answersFor, listenerFor } from '../../../apps/emulator/azure-proxy.mjs';
import { emulator, group, provider, subscriptionId } from './support/limited-emulator.mjs';

const version = '2023-01-31';
const resource = name => provider('Microsoft.DigitalTwins/digitalTwinsInstances/' + name);
const model = { '@id': 'dtmi:test:Room;1', '@context': 'dtmi:dtdl:context;3', '@type': 'Interface' };
const twin = { $metadata: { $model: model['@id'] }, temperature: 20 };
const edge = '/digitaltwins/a/relationships/contains';
const path = (route, api = '2023-10-31') => route + '?api-version=' + api;
const graph = (env, host) => (method, route, body, headers) =>
  env.call('arm', method, path(route), host, JSON.stringify(body), headers);

async function deploy(env, name, properties = {}) {
  const id = resource(name);
  await env.ok('PUT', id, version, { location: 'eastus', properties });
  return (await env.ok('GET', id, version)).json.properties.hostName;
}

async function seed(call) {
  assert.equal((await call('POST', '/models', [model])).status, 201);
  for (const id of ['a', 'b']) {
    const made = await call('PUT', '/digitaltwins/' + id, twin);
    assert.deepEqual([made.status, made.json?.$dtId], [200, id]);
  }
  assert.equal((await call('PUT', edge, { $relationshipName: 'contains', $targetId: 'b' })).status, 200);
}

test('the management port serves an isolated graph with scoped data permissions', { timeout: 60000 }, async t => {
  const secret = randomUUID(), clientId = '11111111-1111-1111-1111-111111111111';
  const env = await emulator(t, { GLOBALSTACK_ROLE_CHECKS: 'true',
    GLOBALSTACK_AZURE_CLIENT_SECRET: secret, GLOBALSTACK_AZURE_ACCESS_TOKEN: randomUUID() });
  const host = await deploy(env, 'twins-one'), other = await deploy(env, 'twins-two');
  async function token(id, password, audience) {
    const result = await env.call('entra', 'POST', '/00000000-0000-0000-0000-000000000000/oauth2/v2.0/token', null,
      new URLSearchParams({ client_id: id, client_secret: password, grant_type: 'client_credentials', scope: audience + '/.default' }).toString(),
      { 'content-type': 'application/x-www-form-urlencoded' });
    assert.equal(result.status, 200);
    return { authorization: 'Bearer ' + result.json.access_token };
  }
  const graphToken = await token(clientId, secret, 'https://graph.microsoft.com');
  async function create(route, body) {
    const result = await env.call('graph', 'POST', '/v1.0/' + route, null, JSON.stringify(body), graphToken);
    assert.ok(result.status >= 200 && result.status < 300);
    return result.json;
  }
  const app = await create('applications', { displayName: 'graph-client' });
  const principal = await create('servicePrincipals', { appId: app.appId });
  const password = await create('applications/' + app.id + '/addPassword', {});
  const dataToken = await token(app.appId, password.secretText, 'https://digitaltwins.azure.net');
  const armToken = await token(app.appId, password.secretText, 'https://management.azure.com');
  const raw = graph(env, host);
  const call = (method, route, body) => raw(method, route, body, dataToken);
  const grant = (scope, role) => env.ok('PUT', scope + '/providers/Microsoft.Authorization/roleAssignments/' + randomUUID(),
    '2022-04-01', { properties: { principalId: principal.id, principalType: 'ServicePrincipal',
      roleDefinitionId: '/subscriptions/' + subscriptionId + '/providers/Microsoft.Authorization/roleDefinitions/' + role } });

  for (const headers of [{ authorization: '' }, { authorization: 'Bearer invalid' }, armToken]) {
    assert.equal((await raw('GET', '/models', undefined, headers)).status, 401);
  }
  assert.equal((await call('GET', '/models')).status, 403);
  await grant(resource('twins-one'), 'd57506d4-4c8d-48b1-8587-93c323f6a5a3');
  assert.equal((await call('GET', '/models')).status, 200);
  assert.equal((await call('POST', '/models', [model])).status, 403);
  assert.equal((await graph(env, other)('GET', '/models', undefined, dataToken)).status, 403);
  await grant(group, 'bcd981a7-7f74-457b-83e1-cceb9e632ffe');
  await seed(call);
  assert.equal((await call('GET', '/models/' + encodeURIComponent(model['@id']))).json.id, model['@id']);
  const forwarded = await graph(env, other)('GET', '/models', undefined, { ...dataToken, 'x-forwarded-host': host + ', ' + other });
  assert.deepEqual([forwarded.status, forwarded.json?.value?.map(item => item.id)], [200, [model['@id']]]);
  assert.deepEqual((await graph(env, other)('GET', '/models', undefined, dataToken)).json.value, []);
  const wrong = host.replace('.api.', '.wrong.');
  const wrongHost = await graph(env, host)('GET', '/models', undefined, { ...dataToken, 'x-forwarded-host': wrong + ', ' + host });
  assert.deepEqual([wrongHost.status, wrongHost.json?.error?.code], [404, 'DigitalTwinsInstanceNotFound']);
  assert.equal((await env.call('arm', 'GET', path('/models', '1900-01-01'), host, undefined, dataToken)).status, 400);
  assert.equal((await call('GET', '/models/%ZZ')).json.error.code, 'InvalidRequest');
  assert.equal((await call('PATCH', '/digitaltwins/a', [{ op: 'replace', path: '/temperature', value: 21 }])).status, 204);
  assert.equal((await call('GET', '/digitaltwins/a')).json.temperature, 21);
  assert.equal((await call('GET', '/digitaltwins/a/relationships')).json.value[0].$targetId, 'b');
  assert.equal((await call('GET', edge)).json.$relationshipId, 'contains');
  const query = text => call('POST', '/query', { query: text });
  assert.deepEqual((await query('SELECT * FROM DIGITALTWINS')).json.value.map(row => row.$dtId).sort(), ['a', 'b']);
  const unsupported = await query('SELECT * FROM DIGITALTWINS WHERE temperature = 21');
  assert.deepEqual([unsupported.status, unsupported.json?.error?.code], [400, 'InvalidQuery']);
  assert.equal((await call('DELETE', '/digitaltwins/b')).json.error.code, 'RelationshipsNotDeleted');
  for (const route of [edge, '/digitaltwins/b', '/digitaltwins/a']) {
    assert.equal((await call('DELETE', route)).status, 204);
    assert.equal((await call('GET', route)).status, 404);
  }
  const modelPath = '/models/' + encodeURIComponent(model['@id']);
  assert.equal((await call('DELETE', modelPath)).status, 204);
  assert.equal((await call('GET', modelPath)).status, 404);
  await deploy(env, 'twins-one', { publicNetworkAccess: 'Disabled' });
  assert.equal((await call('GET', '/models')).status, 403);
});

test('snapshot restore recovers the graph after instance deletion and recreation', { timeout: 60000 }, async t => {
  const env = await emulator(t);
  const host = await deploy(env, 'twins-snapshot');
  const call = graph(env, host);
  await seed(call);
  await deploy(env, 'twins-snapshot');
  assert.equal((await call('GET', edge)).json.$targetId, 'b');
  assert.equal((await env.grader('/snapshots/twins', 'PUT')).status, 201);
  await env.ok('DELETE', resource('twins-snapshot'), version);
  assert.equal((await call('GET', '/models')).json.error.code, 'DigitalTwinsInstanceNotFound');
  assert.equal(await deploy(env, 'twins-snapshot'), host);
  assert.deepEqual((await call('GET', '/models')).json.value, []);
  const restored = await env.grader('/snapshots/twins/restore', 'POST');
  assert.equal(restored.status, 200);
  assert.equal(restored.json.complete, true);
  assert.equal((await call('GET', edge)).json.$targetId, 'b');
});

test('the management dispatcher serves Digital Twins without a separate listener', async t => {
  const world = await createWorld();
  t.after(() => world.dispose());
  const host = 'twins-test.api.eastus.digitaltwins.azure.net';
  world.runtime.digitalTwinsRouter.registerInstance({ instanceName: 'twins-test', hostName: host });
  const handler = world.servers.arm.listeners('request')[0];
  async function call(method, route, body, headers = {}) {
    const req = { method, url: path(route), headers: { host, authorization: 'Bearer globalstack-local-token', ...headers },
      async *[Symbol.asyncIterator]() { if (body) yield Buffer.from(JSON.stringify(body)); } };
    let status, json;
    await handler(req, { setHeader() {}, writeHead(code) { status = code; }, end(value) { json = value && JSON.parse(value); } });
    return { status, json };
  }
  await seed(call);
  assert.equal((await call('GET', '/models', undefined, { authorization: 'Bearer invalid' })).status, 401);
  assert.equal((await call('POST', '/query', { query: 'SELECT * FROM DIGITALTWINS_EXTRA' })).json.error.code, 'InvalidQuery');
  assert.equal((await call('GET', '/models', undefined, { host: host.replace('.api.', '.wrong.') })).status, 404);
  world.runtime.digitalTwinsRouter.registerInstance({ instanceName: 'ambiguous', hostName: host });
  assert.equal((await call('GET', '/models')).json.error.code, 'DigitalTwinsInstanceNotFound');
  assert.equal(answersFor(host), true);
  assert.equal(listenerFor(host), null);
});
