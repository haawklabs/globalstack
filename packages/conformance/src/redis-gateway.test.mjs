import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { duplexPair, Readable } from 'node:stream';
import test from 'node:test';
import { configuredHost, configuredPort, redisSettings } from '../../../apps/emulator/endpoints.mjs';
import { createRedisGateway } from '../../azure-data-plane/src/redis-gateway.mjs';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { replaceState } from '../../azure-control-plane/src/state-endpoint.mjs';
import { serializeState } from '../../core/src/state-format.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';

test('Redis requires explicit opt in and Docker, and binds only to loopback', () => {
  for (const port of [undefined, '', 'off']) assert.equal(redisSettings({ GLOBALSTACK_REDIS_PORT: port }), false);
  assert.throws(() => redisSettings({ GLOBALSTACK_REDIS_PORT: '65536' }), /GLOBALSTACK_REDIS_PORT/);
  assert.throws(() => redisSettings({ GLOBALSTACK_REDIS_PORT: '0' }), /GLOBALSTACK_ENABLE_DOCKER_WORKLOADS=1/);
  const env = { GLOBALSTACK_REDIS_PORT: '0', GLOBALSTACK_ENABLE_DOCKER_WORKLOADS: '1', GLOBALSTACK_HOST: '0.0.0.0' };
  assert.equal(redisSettings(env), true);
  assert.equal(configuredPort('redis', env), 0);
  assert.equal(configuredHost('redis', env), '127.0.0.1');
});

test('Redis routes, revokes and retires sessions without opening a port', async () => {
  const id = '/groups/test/providers/microsoft.cache/redis/demo';
  const cache = { id, name: 'demo', type: 'Microsoft.Cache/redis', properties: {} };
  const resources = new Map([[id, cache]]);
  let keys = { primaryKey: 'first', secondaryKey: 'second' };
  const events = [];
  let fail = true;
  const gateway = createRedisGateway({ store: { resources, listServiceKeys: () => keys }, start: async () => {
    events.push('start');
    if (fail) throw new Error('Start failed');
    return { configure: async keys => { events.push(keys ? 'configure' : 'probe'); }, connect: () => {
      const [socket, peer] = duplexPair();
      socket.pipe(socket);
      return peer;
    }, stop: async () => { events.push('stop'); } };
  } });
  const socket = (name = 'demo.redis.localhost') => {
    const [client, server] = duplexPair();
    Object.assign(server, { servername: name, remoteAddress: '127.0.0.1' });
    return { client, server, pending: gateway.attach(server) };
  };
  async function refused(name) {
    const { client, server, pending } = socket(name);
    await pending;
    assert.equal(server.destroyed, true);
    client.destroy();
  }
  for (const name of ['unknown.redis.localhost', '']) await refused(name);
  for (const properties of [{ publicNetworkAccess: 'Disabled' }, { disableAccessKeyAuthentication: true }]) {
    cache.properties = properties;
    await refused();
  }
  cache.properties = { publicNetworkAccess: { toString: null } };
  await refused();
  cache.properties = { publicNetworkAccess: null };
  const rule = { id: id + '/firewallrules/local', type: cache.type + '/firewallRules',
    properties: { startIP: '192.0.2.1', endIP: '192.0.2.2' } };
  resources.set(rule.id, rule);
  await refused();
  assert.deepEqual(events, []);
  rule.properties.startIP = rule.properties.endIP = '127.0.0.1';
  await refused();
  fail = false;
  const first = socket();
  await first.pending;
  first.client.write('data');
  assert.equal(String((await once(first.client, 'data'))[0]), 'data');
  keys = { ...keys, primaryKey: 'new' };
  gateway.refresh();
  assert.ok(first.server.destroyed);
  first.client.destroy();
  const second = socket();
  await second.pending;
  assert.deepEqual(events, ['start', 'start', 'probe', 'configure', 'configure']);
  resources.delete(id);
  const deletion = gateway.remove(id);
  assert.ok(second.server.destroyed);
  second.client.destroy();
  await refused();
  resources.set(id, cache);
  const recreated = socket();
  await Promise.all([deletion, recreated.pending]);
  assert.deepEqual(events.slice(-4), ['stop', 'start', 'probe', 'configure']);
  await gateway.dispose();
  assert.ok(recreated.server.destroyed);
  recreated.client.destroy();
  assert.equal(events.at(-1), 'stop');
});

test('Redis refuses a connection after engine removal while reset still holds the old cache', { timeout: 2000 }, async t => {
  const store = new ResourceStore();
  const id = `/subscriptions/${store.subscriptionId}/resourcegroups/reset/providers/microsoft.cache/redis/demo`;
  const cache = { id, name: 'demo', type: 'Microsoft.Cache/redis' };
  store.resources.set(id, cache);
  const keys = {};
  store.listServiceKeys = () => keys;
  let running = 0;
  const gateway = createRedisGateway({ store, start: async () => {
    running++;
    return { configure: async () => {}, connect: () => {
      const [socket, peer] = duplexPair();
      socket.pipe(socket);
      return peer;
    }, stop: async () => { running--; } };
  } });
  t.after(() => gateway.dispose());
  async function connect() {
    const [client, socket] = duplexPair();
    t.after(() => client.destroy());
    socket.servername = 'demo.redis.localhost';
    socket.remoteAddress = '127.0.0.1';
    await gateway.attach(socket);
    return socket;
  }
  assert.equal((await connect()).destroyed, false);
  assert.equal(running, 1);
  let refused;
  const { warnings } = await replaceState({ store, document: serializeState(new ResourceStore()), onResourceDelete: async () => {
    await gateway.remove(id);
    if (store.resources.has(id)) refused = (await connect()).destroyed;
  } });
  assert.deepEqual(warnings, []);
  assert.equal(refused, true);
  assert.equal(running, 0);
  assert.equal(store.resources.size, 0);
  store.resources.set(id, cache);
  assert.equal((await connect()).destroyed, false);
  assert.equal(running, 1);
});

test('ARM rotates only the requested key when Redis is enabled', async () => {
  const store = new ResourceStore();
  const group = `/subscriptions/${store.subscriptionId}/resourceGroups/redis-test`;
  const id = group + '/providers/Microsoft.Cache/redis/demo';
  store.putResourceGroup(store.subscriptionId, 'redis-test', { location: 'eastus' });
  let changes = 0;
  const arm = createArmServer({ store, onRedisKeyChange: () => changes++ });
  function send(server, method, path, body) {
    return new Promise(resolve => {
      const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]);
      Object.assign(req, { method, url: path + '?api-version=2023-08-01', socket: new EventEmitter(), headers: {
        host: 'localhost', authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json',
      } });
      const headers = new Map();
      const res = { req, setHeader(name, value) { headers.set(name, value); }, getHeader: name => headers.get(name),
        writeHead(status) { this.statusCode = status; this.headersSent = true; return this; },
        end(data) { this.writableEnded = true; resolve({ status: this.statusCode, body: data ? JSON.parse(data) : null }); } };
      server.emit('request', req, res);
    });
  }
  const created = await send(arm, 'PUT', id, { location: 'eastus', properties: { sku: { name: 'Basic', family: 'C', capacity: 0 } } });
  assert.ok(created.status < 300, `PUT returned ${created.status}`);
  const off = createArmServer({ store });
  const original = await send(off, 'POST', id + '/listKeys');
  assert.equal(original.status, 200);
  assert.ok((await send(off, 'POST', id + '/regenerateKey', { keyType: 'Primary' })).status >= 400);
  assert.equal((await send(arm, 'POST', id + '/regenerateKey', { keyType: 'Unknown' })).status, 400);
  assert.equal(changes, 0);
  const rotated = await send(arm, 'POST', id + '/regenerateKey', { keyType: 'Primary' });
  assert.equal(rotated.status, 200);
  assert.equal(changes, 1);
  assert.ok(rotated.body.primaryKey !== original.body.primaryKey);
  assert.ok(rotated.body.secondaryKey === original.body.secondaryKey);
  assert.ok((await send(arm, 'POST', id + '/listKeys')).body.primaryKey === rotated.body.primaryKey);
});

test('a Redis client waits for the setup of the users, and a failed setup lets nobody in', { timeout: 5000 }, async () => {
  const id = '/groups/test/providers/microsoft.cache/redis/demo';
  const store = { resources: new Map([[id, { id, name: 'demo', type: 'Microsoft.Cache/redis', properties: {} }]]), listServiceKeys: () => keys };
  const keys = { primaryKey: 'first', secondaryKey: 'second' };
  for (const failing of ['first setup', 'keys']) {
    const events = [], waiting = Promise.withResolvers(), reached = Promise.withResolvers();
    const gateway = createRedisGateway({ store, start: async () => ({
      configure: keys => {
        if (Boolean(keys) !== (failing === 'keys')) return Promise.resolve();
        reached.resolve();
        return waiting.promise;
      },
      connect: () => { events.push('connect'); return duplexPair()[0]; },
      stop: async () => { events.push('stop'); },
    }) });
    const [client, socket] = duplexPair();
    Object.assign(socket, { servername: 'demo.redis.localhost', remoteAddress: '127.0.0.1' });
    const attached = gateway.attach(socket);
    await reached.promise;
    await new Promise(setImmediate);
    assert.deepEqual(events, [], failing);
    waiting.reject(new Error('Setup failed'));
    if (failing === 'keys') await attached;
    await gateway.dispose();
    await attached;
    assert.ok(socket.destroyed, failing);
    assert.deepEqual(events, ['stop'], failing);
    client.destroy();
  }
});
