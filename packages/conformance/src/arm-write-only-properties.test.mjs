import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { armResponseReplacer } from '../../azure-control-plane/src/arm-response.mjs';

test('PostgreSQL write-only credential stays internal across resource writes, reads and inventory', async () => {
  const store = new ResourceStore(), internal = [];
  const server = createArmServer({ store, onResourcePut: ({ resource }) => internal.push(resource.properties.administratorLoginPassword) });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  const origin = `http://127.0.0.1:${server.address().port}`, group = '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/gs-write-only';
  const id = `${group}/providers/Microsoft.DBforPostgreSQL/flexibleServers/gs-write-only`;
  const original = 'Synthetic-Original-4827!', replacement = 'Synthetic-Replacement-4827!';
  async function request(method, path, body) {
    const response = await fetch(origin + path, { method, headers: { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}) });
    const text = await response.text();
    assert.ok(!text.includes(original) && !text.includes(replacement));
    return { status: response.status, headers: response.headers, body: text ? JSON.parse(text) : null };
  }
  try {
    assert.equal((await request('PUT', group + '?api-version=2022-09-01', { location: 'westus2' })).status, 201);
    const created = await request('PUT', id + '?api-version=2024-08-01', { location: 'westus2', sku: { name: 'Standard_B1ms', tier: 'Burstable' },
      properties: { administratorLogin: 'pilot', administratorLoginPassword: original, version: '16' } });
    assert.equal(created.status, 202);
    assert.equal(created.headers.get('location'), origin + id + '?api-version=2024-08-01');
    assert.equal(created.headers.get('retry-after'), '0');
    const poll = new URL(created.headers.get('azure-asyncoperation'));
    assert.equal((await request('GET', poll.pathname + poll.search)).body.status, 'Succeeded');
    assert.equal(created.body.properties.administratorLogin, 'pilot');
    assert.equal(Object.hasOwn(created.body.properties, 'administratorLoginPassword'), false);
    assert.equal(internal[0], original);
    assert.equal((await request('GET', id + '?api-version=2024-08-01')).status, 200);
    assert.equal((await request('GET', group + '/providers/Microsoft.DBforPostgreSQL/flexibleServers?api-version=2024-08-01')).status, 200);
    const patched = await request('PUT', id + '?api-version=2024-08-01', { location: 'westus2', sku: { name: 'Standard_B1ms', tier: 'Burstable' }, properties: { administratorLogin: 'pilot', administratorLoginPassword: replacement, version: '16' } });
    assert.equal(patched.status, 200);
    assert.equal(store.resources.get(id.toLowerCase()).properties.administratorLoginPassword, replacement);
    assert.equal((await request('GET', id + '?api-version=2024-08-01')).status, 200);
    const database = id + '/databases/orders?api-version=2024-08-01';
    const db = await request('PUT', database, { properties: { charset: 'UTF8', collation: 'en_US.utf8' } });
    assert.equal(db.status, 202);
    assert.equal(db.headers.get('location'), origin + database);
    assert.ok(db.headers.get('azure-asyncoperation'));
    const before = await request('GET', database);
    assert.equal((await request('PUT', database, { properties: { charset: '', collation: 'en_US.utf8' } })).status, 400);
    assert.deepEqual((await request('GET', database)).body, before.body);
    for (const path of [database, id + '?api-version=2024-08-01']) {
      const deleted = await request('DELETE', path);
      assert.equal(deleted.status, 202);
      assert.equal(deleted.body, null);
    }
  } finally { server.closeAllConnections(); await new Promise(done => server.close(done)); }
});

test('write-only response filtering does not mutate stored state or unrelated action results', () => {
  const resource = { id: '/subscriptions/test/providers/Microsoft.DBforPostgreSQL/flexibleServers/db', type: 'Microsoft.DBforPostgreSQL/flexibleServers',
    properties: { administratorLoginPassword: 'synthetic-private-value', administratorLogin: 'pilot' } };
  const body = { value: [resource], actionResult: { accessToken: 'synthetic-action-result' }, ordinary: { properties: { value: 'keep' } } };
  const encoded = JSON.stringify(body, armResponseReplacer);
  assert.ok(!encoded.includes('synthetic-private-value')); assert.ok(encoded.includes('synthetic-action-result'));
  assert.equal(resource.properties.administratorLoginPassword, 'synthetic-private-value');
});

test('MySQL flexible server password is omitted from ARM writes, reads and provider inventory', async () => {
  const store = new ResourceStore();
  const server = createArmServer({ store });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const group = '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/gs-write-only';
  const id = `${group}/providers/Microsoft.DBforMySQL/flexibleServers/gs-write-only`;
  const password = 'Synthetic-MySQL-4827!';
  async function request(method, path, body) {
    const response = await fetch(origin + path, {
      method,
      headers: { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const text = await response.text();
    assert.ok(!text.includes(password));
    return { status: response.status, body: text ? JSON.parse(text) : null };
  }
  try {
    assert.equal((await request('PUT', group + '?api-version=2022-09-01', { location: 'westus2' })).status, 201);
    const created = await request('PUT', id + '?api-version=2023-12-30', {
      location: 'westus2', sku: { name: 'Standard_B1ms', tier: 'Burstable' },
      properties: { administratorLogin: 'pilot', administratorLoginPassword: password, version: '8.0.21' },
    });
    assert.equal(created.status, 201);
    assert.equal(Object.hasOwn(created.body.properties, 'administratorLoginPassword'), false);
    assert.equal(store.resources.get(id.toLowerCase()).properties.administratorLoginPassword, password);
    assert.equal((await request('GET', id + '?api-version=2023-12-30')).status, 200);
    const listed = await request('GET', group + '/providers/Microsoft.DBforMySQL/flexibleServers?api-version=2023-12-30');
    assert.equal(listed.status, 200);
    assert.equal(listed.body.value.length, 1);
  } finally { server.closeAllConnections(); await new Promise(done => server.close(done)); }
});

test('Key Vault ARM secret values remain write-only while authorized data-plane bodies are preserved', async () => {
  const store = new ResourceStore();
  const server = createArmServer({ store });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const group = '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/gs-write-only';
  const vault = `${group}/providers/Microsoft.KeyVault/vaults/gs-write-only`;
  const id = `${vault}/secrets/probe`;
  const values = ['generated-pilot-initial-not-a-credential', 'generated-pilot-rotated-not-a-credential'];
  async function request(method, path, body) {
    const response = await fetch(origin + path, { method,
      headers: { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}) });
    const text = await response.text();
    assert.ok(values.every(value => !text.includes(value)), 'ARM response disclosed a write-only secret value');
    return { status: response.status, body: text ? JSON.parse(text) : null };
  }
  try {
    assert.equal((await request('PUT', `${group}?api-version=2022-09-01`, { location: 'westus2' })).status, 201);
    assert.equal((await request('PUT', `${vault}?api-version=2023-07-01`, { location: 'westus2', properties: {
      tenantId: '00000000-0000-0000-0000-000000000000', sku: { family: 'A', name: 'standard' }, enableRbacAuthorization: true,
    } })).status, 200);
    const created = await request('PUT', `${id}?api-version=2023-07-01`, { properties: { value: values[0], contentType: 'text/plain' } });
    assert.equal(created.status, 201); assert.equal(created.body.properties.contentType, 'text/plain');
    assert.equal(Object.hasOwn(created.body.properties, 'value'), false);
    assert.equal(store.resources.get(id.toLowerCase()).properties.value, values[0]);
    assert.equal((await request('GET', `${id}?api-version=2023-07-01`)).status, 200);
    assert.equal((await request('GET', `${vault}/secrets?api-version=2023-07-01`)).status, 200);
    assert.equal((await request('GET', `${group}/resources?api-version=2021-04-01`)).status, 200);
    assert.equal((await request('PUT', `${id}?api-version=2023-07-01`, { properties: { value: values[1] } })).status, 200);
    assert.equal(store.resources.get(id.toLowerCase()).properties.value, values[1]);
    const dataPlane = { id: 'https://gs-write-only.vault.azure.net/secrets/probe/version', value: values[1] };
    assert.equal(JSON.parse(JSON.stringify(dataPlane, armResponseReplacer)).value, values[1]);
  } finally { server.closeAllConnections(); await new Promise(done => server.close(done)); }
});
