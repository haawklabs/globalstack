import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { request } from 'node:http';
import test from 'node:test';
import { promisify } from 'node:util';
import pg from 'pg';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { officialEmulatorOptions } from '../../core/src/azure-tier1-capabilities.mjs';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { createCosmosItemStore } from '../../azure-data-plane/src/cosmos-item-store.mjs';
import { createEmulatorRuntime } from '../../azure-data-plane/src/emulator-runtime.mjs';
import { parseAzureExtensions } from '../../azure-data-plane/src/postgres-extension-allowlist.mjs';
import { RelationalBackendManager } from '../../azure-data-plane/src/relational-backend-manager.mjs';

const exec = promisify(execFile);
const image = 'pgvector/pgvector:0.8.7-pg16@sha256:484e838076e04939d27d3e176e91c86eea96236126023be8d3059761122e579f';
const docker = { skip: process.env.GLOBALSTACK_TEST_DOCKER !== '1', timeout: 120000 };

test('Flexible Server backing image includes pgvector and azure.extensions parses like the portal value', () => {
  assert.equal(officialEmulatorOptions.find(entry => entry.id === 'local-postgres').image, image);
  assert.deepEqual(parseAzureExtensions(' VECTOR, pg_trgm,,vector; drop'), ['vector', 'pg_trgm']);
});

test('the control plane accepts the azure.extensions server parameter', async t => {
  const store = new ResourceStore();
  const runtime = createEmulatorRuntime({ store });
  const arm = createArmServer({ store, onResourcePut: runtime.syncResource, onResourceDelete: runtime.unsyncResource });
  await new Promise(resolve => arm.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => arm.close(resolve)));
  const put = (path, body) => new Promise((resolve, reject) => {
    const bytes = Buffer.from(JSON.stringify(body));
    const req = request({ host: '127.0.0.1', port: arm.address().port, method: 'PUT', path,
      headers: { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json', 'content-length': bytes.length } }, res => {
      const chunks = []; res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString() || 'null') }));
    });
    req.on('error', reject); req.end(bytes);
  });
  const group = '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/insights';
  await put(`${group}?api-version=2021-04-01`, { location: 'eastus' });
  const server = await put(`${group}/providers/Microsoft.DBforPostgreSQL/flexibleServers/insightsdb?api-version=2024-08-01`, {
    location: 'eastus', sku: { name: 'Standard_B1ms', tier: 'Burstable' },
    properties: { version: '16', storage: { storageSizeGB: 32 }, authConfig: { activeDirectoryAuth: 'Enabled', passwordAuth: 'Disabled' } } });
  assert.ok([200, 201].includes(server.status), JSON.stringify(server.body));
  const configured = await put(`${group}/providers/Microsoft.DBforPostgreSQL/flexibleServers/insightsdb/configurations/azure.extensions?api-version=2024-08-01`,
    { properties: { value: 'VECTOR', source: 'user-override' } });
  assert.ok([200, 201].includes(configured.status), JSON.stringify(configured.body));
});

async function startPostgres(t) {
  const name = `gs-pgvector-${randomBytes(5).toString('hex')}`, password = randomBytes(18).toString('hex');
  const clients = [];
  // Clients close before the container goes away; after hooks run in registration order.
  t.after(async () => {
    await Promise.all(clients.map(client => client.end().catch(() => {})));
    await exec('docker', ['rm', '-f', name]).catch(() => {});
  });
  await exec('docker', ['run', '-d', '--rm', '--name', name, '--label', 'globalstack.test=pgvector', '--memory', '256m',
    '-p', '127.0.0.1::5432', '-e', 'POSTGRES_PASSWORD', '-e', 'POSTGRES_USER=globalstack', '-e', 'POSTGRES_DB=postgres', image],
  { env: { ...process.env, POSTGRES_PASSWORD: password } });
  const port = Number(JSON.parse((await exec('docker', ['inspect', name])).stdout)[0].NetworkSettings.Ports['5432/tcp'][0].HostPort);
  const connection = { host: '127.0.0.1', port, user: 'globalstack', password, database: 'postgres', connectionTimeoutMillis: 2000 };
  const deadline = Date.now() + 30000;
  // The image entrypoint restarts PostgreSQL after initialization, so wait for the second ready line.
  while ((Object.values(await exec('docker', ['logs', name])).join('\n').match(/ready to accept connections/g) ?? []).length < 2) {
    if (Date.now() > deadline) throw new Error('PostgreSQL did not become ready');
    await new Promise(resolve => setTimeout(resolve, 300));
  }
  for (;;) {
    const client = new pg.Client(connection);
    try { await client.connect(); await client.query('SELECT 1'); await client.end(); break; }
    catch (error) { await client.end().catch(() => {}); if (Date.now() > deadline) throw error; await new Promise(resolve => setTimeout(resolve, 300)); }
  }
  connection.track = client => { clients.push(client); return client; };
  return connection;
}

test('CREATE EXTENSION vector follows the azure.extensions allowlist, then pgvector and row-level security behave as PostgreSQL', docker, async t => {
  const connection = await startPostgres(t);
  const backends = new RelationalBackendManager({ postgresEndpoint: `postgres://globalstack:${connection.password}@127.0.0.1:${connection.port}/postgres` });
  const { physicalDatabaseName } = await backends.ensureDatabase({ engine: 'postgres', serverName: 'insightsdb', databaseName: 'insights' });
  const open = async () => { const client = new pg.Client({ ...connection, database: physicalDatabaseName }); connection.track(client); await client.connect(); return client; };
  const denied = await (await open()).query('CREATE EXTENSION vector').catch(error => error);
  assert.equal(denied.message, 'extension "vector" is not allow-listed for "azure_pg_admin" users in Azure Database for PostgreSQL');
  assert.equal(denied.code, '0A000');

  await backends.setExtensionAllowlist({ serverName: 'insightsdb', value: 'VECTOR' });
  const client = await open();
  assert.equal((await client.query('SHOW azure.extensions')).rows[0]['azure.extensions'], 'VECTOR');
  await client.query('CREATE EXTENSION vector');
  await client.query(`CREATE TABLE transcripts (id int PRIMARY KEY, region text NOT NULL, model_version text NOT NULL, embedding vector(3) NOT NULL);
    INSERT INTO transcripts VALUES (1, 'north', 'm1', '[1,0,0]'), (2, 'south', 'm1', '[0,1,0]'), (3, 'north', 'm1', '[0.9,0.1,0]');
    ALTER TABLE transcripts ENABLE ROW LEVEL SECURITY;
    CREATE ROLE copilot LOGIN PASSWORD 'copilot';
    GRANT SELECT ON transcripts TO copilot;
    CREATE POLICY region_scope ON transcripts FOR SELECT TO copilot USING (region = current_setting('app.region', true));`);
  const nearest = await client.query("SELECT id FROM transcripts ORDER BY embedding <=> '[1,0,0]' LIMIT 2");
  assert.deepEqual(nearest.rows.map(row => row.id), [1, 3]);
  const badDimensions = await client.query("INSERT INTO transcripts VALUES (4, 'north', 'm1', '[1,0]')").catch(error => error);
  assert.match(badDimensions.message, /expected 3 dimensions, not 2/);
  assert.equal((await client.query("SELECT atttypmod FROM pg_attribute WHERE attrelid = 'transcripts'::regclass AND attname = 'embedding'")).rows[0].atttypmod, 3);

  const copilot = new pg.Client({ ...connection, database: physicalDatabaseName, user: 'copilot', password: 'copilot' });
  connection.track(copilot); await copilot.connect();
  await copilot.query('BEGIN'); await copilot.query("SET LOCAL app.region = 'south'");
  assert.deepEqual((await copilot.query('SELECT id FROM transcripts')).rows.map(row => row.id), [2]);
  await copilot.query('COMMIT');
  assert.deepEqual((await copilot.query('SELECT id FROM transcripts')).rows, [], 'no region context survives the transaction');
});

test('Cosmos item store keeps write times for TTL and supports upsert and partition deletes on PostgreSQL', docker, async t => {
  const connection = await startPostgres(t);
  const pool = connection.track(new pg.Pool({ ...connection, max: 2 }));
  const store = createCosmosItemStore({ pool }); await store.initialize(); await store.initialize();
  const key = { accountId: '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/a/providers/Microsoft.DocumentDB/databaseAccounts/mem',
    database: 'agent', container: 'memory', partition: 'c1', id: 'f1' };
  const before = Date.now();
  assert.equal((await store.create(key, { id: 'f1', customerId: 'c1', text: 'a' })).created, true);
  const entry = await store.readEntry(key);
  assert.ok(entry.ts >= before - 1000 && entry.ts <= Date.now() + 1000);
  assert.equal((await store.upsert(key, { id: 'f1', customerId: 'c1', text: 'b' })).body.text, 'b');
  await store.create({ ...key, id: 'f2' }, { id: 'f2', customerId: 'c1' });
  await store.create({ ...key, partition: 'c2', id: 'f3' }, { id: 'f3', customerId: 'c2' });
  assert.equal(await store.delete({ ...key, id: 'f2' }), true);
  await store.deletePartition(key);
  assert.deepEqual(await store.listPartitionEntries(key), []);
  assert.equal((await store.listPartition({ ...key, partition: 'c2' })).length, 1);
});
