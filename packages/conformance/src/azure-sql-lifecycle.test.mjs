import assert from 'node:assert/strict';
import { X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { duplexPair } from 'node:stream';
import test from 'node:test';
import { checkServerIdentity, connect as tlsConnect } from 'node:tls';
import { configuredHost, configuredPort, sqlEndpoint, sqlSettings } from '../../../apps/emulator/endpoints.mjs';
import { replaceState } from '../../azure-control-plane/src/state-endpoint.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { serializeState } from '../../core/src/state-format.mjs';
import { createLocalCertificate, sqlCertificateNames } from '../../core/src/local-certificate.mjs';
import { AzureSqlEngines, createAzureSqlGateway, sqlServerState } from '../../azure-data-plane/src/azure-sql-gateway.mjs';
import { createEmulatorRuntime } from '../../azure-data-plane/src/emulator-runtime.mjs';

import { buildPrelogin, clientLogin, MessageReader, packets, packetType, parseTokens, readErrorToken } from '../../azure-data-plane/src/tds-protocol.mjs';

const server = { id: '/groups/test/providers/Microsoft.Sql/servers/demo', type: 'Microsoft.Sql/servers', name: 'demo' };
const database = { id: server.id + '/databases/orders', type: server.type + '/databases' };

test('SQL requires explicit opt in, Docker workloads and license acceptance', () => {
  assert.equal(sqlSettings({}), false);
  assert.equal(sqlSettings({ [sqlEndpoint.env]: 'off' }), false);
  assert.throws(() => sqlSettings({ [sqlEndpoint.env]: '0' }), /GLOBALSTACK_ENABLE_DOCKER_WORKLOADS=1/);
  const env = { [sqlEndpoint.env]: '0', GLOBALSTACK_ENABLE_DOCKER_WORKLOADS: '1' };
  assert.throws(() => sqlSettings(env), /GLOBALSTACK_ACCEPT_MICROSOFT_EULA=Y/);
  env.GLOBALSTACK_ACCEPT_MICROSOFT_EULA = 'Y';
  assert.equal(sqlSettings(env), true);
  assert.equal(configuredPort('sql', env), 0);
  assert.equal(configuredHost('sql', { ...env, GLOBALSTACK_HOST: '0.0.0.0' }), '127.0.0.1');
  assert.throws(() => sqlSettings({ ...env, [sqlEndpoint.env]: '65536' }), /GLOBALSTACK_SQL_PORT/);
});

test('the local certificate and resource lookup cover the SQL alias', () => {
  const { cert } = createLocalCertificate({ names: sqlCertificateNames });
  assert.ok(new X509Certificate(cert).checkHost('demo.sql.localhost'));
  const store = { resources: new Map([[server.id.toLowerCase(), server]]) };
  for (const host of ['demo.sql.localhost', 'demo.database.windows.net']) assert.equal(sqlServerState(store, host)?.server, server);
  store.resources.set('other', { ...server, id: server.id.replace('test', 'other') });
  assert.equal(sqlServerState(store, 'demo.sql.localhost'), null);
});

function memoryEngine(started = Promise.resolve()) {
  const running = new Set();
  const engines = new AzureSqlEngines({ start: async () => {
    await started;
    const engine = { databases: new Map(), stop: async () => { running.delete(engine); } };
    running.add(engine);
    return engine;
  } });
  engines.admin = async (engine, _database, batch) => {
    if (batch.includes('CREATE DATABASE [orders]') && !engine.databases.has('orders')) engine.databases.set('orders', []);
    if (batch.includes('DROP DATABASE [orders]')) engine.databases.delete('orders');
  };
  return { engines, running };
}

test('at most four SQL engines start at once, and a later login starts the rest', async () => {
  let release;
  const { engines, running } = memoryEngine(new Promise(resolve => { release = resolve; }));
  const databases = Array.from({ length: 5 }, (_, index) => ({ id: `${server.id}${index}/databases/orders`, type: server.type + '/databases' }));
  const started = databases.map(database => engines.sync(database));
  await assert.rejects(started[4], /Too many SQL backends are starting/);
  release();
  await Promise.all(started.slice(0, 4));
  await engines.ready(databases[4]);
  assert.equal(running.size, 5);
  await engines.dispose();
});

const workspace = { id: server.id.replace('Microsoft.Sql/servers', 'Microsoft.Synapse/workspaces'), type: 'Microsoft.Synapse/workspaces', name: 'demo' };
const pool = { id: workspace.id + '/sqlPools/orders', type: workspace.type + '/sqlPools', properties: { status: 'Online', provisioningState: 'Succeeded' } };

test('only online Synapse pools with workspace administrator credentials start an engine', async t => {
  const login = { sqlAdministratorLogin: 'admin' }, password = { sqlAdministratorLoginPassword: 'temporary' };
  for (const [name, properties, status, starts] of [
    ['missing login', password, 'Online', false],
    ['missing password', login, 'Online', false],
    ['paused', { ...login, ...password }, 'Paused', false],
    ['online', { ...login, ...password }, 'Online', true],
  ]) {
    await t.test(name, async t => {
      const store = new ResourceStore();
      const { engines, running } = memoryEngine();
      const runtime = createEmulatorRuntime({ store, azureSqlEngines: engines });
      t.after(async () => {
        await runtime.dispose();
        assert.equal(running.size, 0);
      });
      const resource = { ...pool, properties: { ...pool.properties, status } };
      store.resources.set(workspace.id.toLowerCase(), { ...workspace, properties });
      store.resources.set(resource.id.toLowerCase(), resource);
      runtime.syncResource({ store, resourceType: resource.type, resource });
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(running.size, Number(starts));
      if (starts) assert.deepEqual([...running][0].databases.get('orders'), []);
    });
  }
});

test('SQL databases and Synapse pools have separate engines and lifecycles', async t => {
  const { engines, running } = memoryEngine();
  t.after(() => engines.dispose());
  const other = { ...pool, id: pool.id.replace('/demo/', '/other/') };
  await Promise.all([engines.sync(database), engines.sync(pool), engines.sync(other)]);
  assert.equal(running.size, 3);
  const [sql, dedicated, second] = await Promise.all([server.id, workspace.id, other.id.split('/sqlPools/')[0]]
    .map(id => engines.engine(id)));
  dedicated.databases.get('orders').push(42);
  await engines.sync({ ...pool, sku: { name: 'DW200c' } });
  assert.deepEqual(dedicated.databases.get('orders'), [42]);
  assert.deepEqual(sql.databases.get('orders'), []);
  assert.deepEqual(second.databases.get('orders'), []);
  await engines.unsync(pool);
  assert.equal(dedicated.databases.has('orders'), false);
  await engines.unsync(workspace);
  assert.deepEqual([...running], [sql, second]);
});

test('readiness follows creation and a queued deletion and recreation', async () => {
  const start = Promise.withResolvers();
  const { engines, running } = memoryEngine(start.promise);
  const first = engines.sync(database);
  let ready = false;
  const login = engines.ready(database).then(() => { ready = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(ready, false);
  start.resolve();
  await Promise.all([first, login]);
  const [engine] = running;
  engine.databases.get('orders').push(42);
  await Promise.all([engines.unsync(database), engines.sync(database), engines.ready(database)]);
  assert.deepEqual(engine.databases.get('orders'), []);
  await Promise.all([engines.unsync(server), engines.sync(database), engines.ready(database)]);
  assert.equal(running.has(engine), false);
  assert.deepEqual([...running][0].databases.get('orders'), []);
  await engines.dispose();
  assert.equal(running.size, 0);
});

test('shutdown takes ownership of an engine that finishes starting during disposal', async () => {
  const start = Promise.withResolvers();
  const { engines, running } = memoryEngine(start.promise);
  const creation = assert.rejects(engines.sync(database), /stopping/);
  await new Promise(resolve => setImmediate(resolve));
  const disposal = engines.dispose();
  start.resolve();
  await Promise.all([creation, disposal]);
  assert.equal(running.size, 0);
  await assert.rejects(engines.ready(database), /stopping/);
});

test('the next login retries a failed database creation', async t => {
  const { engines, running } = memoryEngine();
  t.after(() => engines.dispose());
  const admin = engines.admin;
  let attempts = 0;
  engines.admin = async (...args) => {
    if (args[2].includes('CREATE DATABASE') && ++attempts === 1) throw new Error('creation failed');
    return admin(...args);
  };
  await assert.rejects(engines.ready(database), /creation failed/);
  await Promise.all([engines.ready(database), engines.ready(database)]);
  assert.equal(attempts, 2);
  assert.deepEqual([...running][0].databases.get('orders'), []);
});

test('concurrent logins share cleanup before replacing a server whose deletion failed', async t => {
  const { engines, running } = memoryEngine();
  const cleanup = Promise.withResolvers();
  t.after(async () => {
    cleanup.resolve();
    await engines.dispose();
    assert.equal(running.size, 0);
  });
  await engines.ready(database);
  const [old] = running;
  old.databases.get('orders').push(42);
  const stop = old.stop;
  let attempts = 0;
  old.stop = async () => {
    if (++attempts <= 2) throw new Error('removal failed');
    await cleanup.promise;
    await stop();
  };
  const start = engines.startEngine;
  engines.startEngine = id => {
    assert.equal(running.size, 0);
    return start(id);
  };
  await assert.rejects(engines.unsync(server), /removal failed/);
  await assert.rejects(engines.ready(database), /removal failed/);
  const logins = Promise.all([engines.engine(server.id), engines.engine(server.id), engines.ready(database)]);
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(attempts, 3);
    assert.deepEqual([...running], [old]);
  } finally {
    cleanup.resolve();
    await logins;
  }
  const [first, second] = await logins;
  assert.equal(attempts, 3);
  assert.equal(first, second);
  assert.deepEqual([...running], [first]);
  assert.deepEqual(first.databases.get('orders'), []);
});

test('server deletion wins over a login waiting for cleanup', { timeout: 2000 }, async t => {
  const { engines, running } = memoryEngine();
  const cleaning = Promise.withResolvers(), cleanup = Promise.withResolvers();
  t.after(async () => {
    cleanup.resolve();
    await engines.dispose();
    assert.equal(running.size, 0);
  });
  const old = await engines.engine(server.id);
  const stop = old.stop;
  let attempts = 0;
  old.stop = async () => {
    if (++attempts === 1) throw new Error('removal failed');
    cleaning.resolve();
    await cleanup.promise;
    await stop();
  };
  await assert.rejects(engines.unsync(server), /removal failed/);
  const login = engines.engine(server.id);
  await cleaning.promise;
  const deletion = engines.unsync(server);
  cleanup.resolve();
  const [result] = await Promise.allSettled([login, deletion]);
  await deletion;
  assert.equal(running.size, 0);
  assert.equal(attempts, 2);
  assert.equal(result.status, 'rejected');
  assert.match(result.reason.message, /SQL server was deleted/);

  await engines.sync(database);
  const recreated = await engines.engine(server.id);
  assert.notEqual(recreated, old);
  assert.deepEqual([...running], [recreated]);
  assert.deepEqual(recreated.databases.get('orders'), []);
});

test('a failed drop cannot make old rows visible on recreation', async () => {
  const { engines, running } = memoryEngine();
  await engines.sync(database);
  const [engine] = running;
  engine.databases.get('orders').push(42);
  const admin = engines.admin;
  engines.admin = async (...args) => {
    if (args[2].includes('DROP DATABASE')) throw new Error('drop failed');
    return admin(...args);
  };
  await assert.rejects(engines.unsync(database), /drop failed/);
  await assert.rejects(engines.sync(database), /drop failed/);
  await assert.rejects(engines.ready(database), /drop failed/);
  engines.admin = admin;
  await engines.sync(database);
  assert.deepEqual(engine.databases.get('orders'), []);
  await engines.dispose();
});

test('SQL refuses a connection after engine removal while reset still holds the old server', { timeout: 2000 }, async t => {
  const store = new ResourceStore();
  const id = `/subscriptions/${store.subscriptionId}/resourcegroups/reset/providers/microsoft.sql/servers/demo`;
  const resource = { ...server, id };
  store.resources.set(id, resource);
  const { engines, running } = memoryEngine();
  t.after(() => engines.dispose());
  const gateway = createAzureSqlGateway({ store, engines, tls: createLocalCertificate({ names: sqlCertificateNames }),
    trust: { jwks: { keys: [] } } });
  function connect() {
    const [client, raw] = duplexPair();
    t.after(() => { client.destroy(); raw.destroy(); });
    raw.setNoDelay = () => {};
    gateway.emit('connection', raw);
    return raw.destroyed;
  }
  assert.equal(connect(), false);
  await engines.engine(id);
  assert.equal(running.size, 1);
  let refused;
  const { warnings } = await replaceState({ store, document: serializeState(new ResourceStore()), onResourceDelete: async () => {
    await engines.unsync(resource);
    if (store.resources.has(id)) refused = connect();
  } });
  assert.deepEqual(warnings, []);
  assert.equal(refused, true);
  assert.equal(running.size, 0);
  assert.equal(store.resources.size, 0);
  store.resources.set(id, resource);
  assert.equal(connect(), false);
});

test('encrypted logins on the local alias and IP apply sign in rules before using the engine', async () => {
  const serverId = server.id.toLowerCase(), firewall = serverId + '/firewallrules/local';
  const stored = { ...server, properties: { administratorLogin: 'admin', administratorLoginPassword: 'temporary' } };
  const resources = new Map([[serverId, stored], [database.id.toLowerCase(), database]]);
  const fqdn = 'demo.sql.azuresynapse.net', serverless = 'demo-ondemand.sql.azuresynapse.net';
  const material = createLocalCertificate({ names: [...sqlCertificateNames, fqdn, serverless, 'demo.dev.azuresynapse.net'] });
  const attempted = [];
  const gateway = createAzureSqlGateway({ store: { resources }, tls: material, trust: { jwks: { keys: [] } },
    engines: { ready: resource => { attempted.push(resource); throw new Error('Stand-in engine'); } } });
  async function refusal(host, userName, password = 'wrong', database = 'orders') {
    const [client, raw] = duplexPair();
    raw.remoteAddress = '127.0.0.1';
    raw.setNoDelay = () => {};
    gateway.emit('connection', raw);
    const socket = tlsConnect({ socket: client, servername: host, ca: material.cert, ALPNProtocols: ['tds/8.0'],
      checkServerIdentity: (_, cert) => checkServerIdentity(host || '127.0.0.1', cert) });
    const reader = new MessageReader(socket);
    try {
      await once(socket, 'secureConnect', { signal: AbortSignal.timeout(2000) });
      socket.write(packets(packetType.prelogin, buildPrelogin([])));
      await reader.read();
      socket.write(packets(packetType.login7, clientLogin({ userName, password, database, serverName: host || '127.0.0.1' })));
      const { tokens } = parseTokens((await reader.read()).payload);
      return readErrorToken(tokens[0].raw);
    } finally { socket.destroy(); raw.destroy(); }
  }

  const alias = 'demo.sql.localhost';
  assert.equal((await refusal(alias, 'admin')).number, 40615);
  assert.equal((await refusal('', 'admin@demo')).number, 40615);
  resources.set(firewall, { id: firewall, type: server.type + '/firewallRules',
    properties: { startIpAddress: '127.0.0.1', endIpAddress: '127.0.0.1' } });
  assert.equal((await refusal(alias, 'admin')).number, 18456);
  stored.properties.publicNetworkAccess = 'Disabled';
  assert.equal((await refusal(alias, 'admin')).number, 47073);
  stored.properties.publicNetworkAccess = {};
  assert.equal((await refusal(alias, 'admin')).number, 47073);
  stored.properties.publicNetworkAccess = 'Enabled';
  resources.set(serverId + '/azureadonlyauthentications/default', { properties: { azureADOnlyAuthentication: true } });
  assert.match((await refusal(alias, 'admin')).message, /only authentication is enabled/);

  const workspaceId = workspace.id.toLowerCase(), poolId = pool.id.toLowerCase();
  const synapse = { ...workspace, properties: { sqlAdministratorLogin: 'admin', sqlAdministratorLoginPassword: 'temporary' } };
  resources.set(workspaceId, synapse);
  resources.set(poolId, pool);
  const dedicated = 'demo.synapse.localhost';
  assert.ok(new X509Certificate(material.cert).checkHost(dedicated));
  assert.match((await refusal(serverless, 'admin')).message, /serverless/i);
  assert.equal((await refusal(dedicated, 'admin')).number, 40615);
  const rule = workspaceId + '/firewallrules/local';
  resources.set(rule, { ...resources.get(firewall), id: rule, type: workspace.type + '/firewallRules' });
  assert.equal((await refusal(dedicated, 'admin')).number, 18456);
  assert.equal((await refusal(dedicated, 'sa', 'temporary')).number, 18456);
  delete synapse.properties.sqlAdministratorLoginPassword;
  assert.equal((await refusal(dedicated, 'admin', 'temporary')).number, 18456);
  synapse.properties.sqlAdministratorLoginPassword = 'temporary';
  synapse.properties.publicNetworkAccess = 'Disabled';
  assert.equal((await refusal(dedicated, 'admin', 'temporary')).number, 47073);
  synapse.properties.publicNetworkAccess = 'Enabled';
  resources.set(poolId, { ...pool, properties: { ...pool.properties, status: 'Paused' } });
  assert.equal((await refusal(dedicated, 'admin', 'temporary')).number, 4060);
  resources.delete(poolId);
  assert.equal((await refusal(dedicated, 'admin', 'temporary')).number, 4060);
  assert.equal((await refusal(dedicated, 'admin', 'temporary', 'master')).number, 4060);
  assert.equal((await refusal('wrong.synapse.localhost', 'admin', 'temporary')).number, 40532);
  assert.deepEqual(attempted, []);
  resources.set(poolId, pool);
  assert.match((await refusal(dedicated, 'admin', 'temporary')).message, /not ready/);
  assert.match((await refusal(fqdn, 'admin', 'temporary')).message, /not ready/);
  assert.equal((await refusal('demo.dev.azuresynapse.net', 'admin', 'temporary')).number, 40532);
  assert.deepEqual(attempted, [pool, pool]);
});
