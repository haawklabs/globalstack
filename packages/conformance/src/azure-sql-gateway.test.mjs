import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AzureSqlEngines, createAzureSqlGateway, resolveExternalPrincipal, sqlFirewallAllows, sqlPrivateEndpointExists, sqlServerState } from '../../azure-data-plane/src/azure-sql-gateway.mjs';
import { microsoftEulaAccepted } from '../../azure-data-plane/src/microsoft-eula.mjs';
import { buildLogin7, clientLogin, parseLogin7, parseTokens } from '../../azure-data-plane/src/tds-protocol.mjs';
import { subscription, workloadIdentityFixture } from './workload-identity-fixture.mjs';

const docker = process.env.GLOBALSTACK_TEST_DOCKER === '1';
// tedious is not a workspace dependency: adding it bumps shared Azure SDK packages. Point GLOBALSTACK_TEDIOUS at an install of tedious@19.
const tedious = process.env.GLOBALSTACK_TEDIOUS ?? 'tedious';
const tediousClient = docker ? await import(tedious).catch(() => null) : null;
const host = 'sql1.database.windows.net';

async function armFixture(t, options = {}) {
  const f = await workloadIdentityFixture(t, { workloads: ['admin', 'agent', 'stranger'], audiences: ['https://database.windows.net/'], ...options });
  const serverId = `${f.groupId}/providers/Microsoft.Sql/servers/sql1`;
  const putServer = properties => f.arm('PUT', serverId, { location: 'swedencentral', properties: {
    administrators: { administratorType: 'ActiveDirectory', principalType: 'Application', login: 'admin', sid: f.principals.admin, tenantId: subscription, azureADOnlyAuthentication: true },
    minimalTlsVersion: '1.2', ...properties } }, '2023-08-01');
  return { ...f, serverId, putServer };
}

test('Azure SQL ARM resources keep Entra-only, serverless and network settings', async t => {
  const f = await armFixture(t);
  const server = await f.putServer({ publicNetworkAccess: 'Disabled', administratorLogin: 'sqladmin', administratorLoginPassword: 'Secret-Passw0rd' }); // gitleaks:allow Placeholder test password.
  assert.equal(server.status, 201, JSON.stringify(server.body));
  assert.equal(server.body.properties.fullyQualifiedDomainName, host);
  assert.equal(server.body.properties.administrators.azureADOnlyAuthentication, true);
  assert.equal(server.body.properties.administratorLoginPassword, undefined);
  const database = await f.arm('PUT', `${f.serverId}/databases/orders`, { location: 'swedencentral', sku: { name: 'GP_S_Gen5_1', tier: 'GeneralPurpose' },
    properties: { autoPauseDelay: 60, minCapacity: 0.5 } }, '2023-08-01');
  assert.equal(database.status, 201);
  assert.equal(database.body.properties.currentServiceObjectiveName, 'GP_S_Gen5_1');
  assert.equal(database.body.properties.autoPauseDelay, 60);
  assert.equal(database.body.properties.minCapacity, 0.5);
  assert.equal(database.body.properties.status, 'Online');
  assert.equal((await f.arm('PUT', `${f.groupId}/providers/Microsoft.Sql/servers/missing/databases/x`, { location: 'swedencentral' }, '2023-08-01')).status, 404);
  assert.equal((await f.arm('PUT', `${f.serverId}/firewallRules/local`, { properties: { startIpAddress: '127.0.0.1', endIpAddress: '127.0.0.1' } }, '2023-08-01')).status, 201);
  assert.equal((await f.arm('PUT', `${f.serverId}/azureADOnlyAuthentications/Default`, { properties: { azureADOnlyAuthentication: false } }, '2023-08-01')).status, 201);

  const state = sqlServerState(f.store, host);
  assert.equal(state.entraOnly, false);
  assert.equal(state.publicNetworkAccess, 'Disabled');
  assert.equal(state.admin.sid, f.principals.admin);
  assert.ok(sqlFirewallAllows(f.store, f.serverId, '::ffff:127.0.0.1'));
  assert.ok(!sqlFirewallAllows(f.store, f.serverId, '10.0.0.4'));
  assert.ok(!sqlPrivateEndpointExists(f.store, f.serverId));
  f.store.resources.set(`${f.groupId}/providers/microsoft.network/privateendpoints/pe`.toLowerCase(), { type: 'Microsoft.Network/privateEndpoints', id: `${f.groupId}/providers/Microsoft.Network/privateEndpoints/pe`,
    properties: { privateLinkServiceConnections: [{ properties: { privateLinkServiceId: f.serverId, groupIds: ['sqlServer'] } }] } });
  assert.ok(sqlPrivateEndpointExists(f.store, f.serverId));
  assert.equal(resolveExternalPrincipal(f.store, 'agent').objectId, f.principals.agent.toLowerCase());
  assert.equal(resolveExternalPrincipal(f.store, 'nobody'), null);
});

test('LOGIN7 rewriting replaces FEDAUTH with mapped SQL credentials', () => {
  const login = parseLogin7(clientLogin({ userName: 'u', password: 'p@ss', database: 'orders', serverName: host }));
  assert.equal(login.userName, 'u'); assert.equal(login.password, 'p@ss'); assert.equal(login.database, 'orders'); assert.equal(login.serverName, host);
  const withToken = { ...login, features: [{ id: 0x02, data: Buffer.concat([Buffer.from([0x02]), Buffer.from([4, 0, 0, 0]), Buffer.from('ab', 'utf16le')]) }, { id: 0x0a, data: Buffer.from([1]) }], optionFlags3: 0x10 };
  const rebuilt = parseLogin7(buildLogin7(withToken, { userName: 'entra_x', password: 'secret', database: 'orders' }));
  assert.equal(rebuilt.userName, 'entra_x'); assert.equal(rebuilt.password, 'secret');
  assert.deepEqual(rebuilt.features.map(feature => feature.id), [0x0a]);
  assert.equal(rebuilt.fedAuth, undefined);
  assert.deepEqual(parseTokens(Buffer.from([0xfd, ...Buffer.alloc(12)])).tokens.map(token => token.type), [0xfd]);
});

function certificate(t) {
  const directory = mkdtempSync(join(tmpdir(), 'gs-sql-tls-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', join(directory, 'key.pem'), '-out', join(directory, 'cert.pem'),
    '-days', '1', '-subj', '/CN=GlobalStack local SQL', '-addext', `subjectAltName=DNS:${host}`], { stdio: 'ignore' });
  return { key: readFileSync(join(directory, 'key.pem')), cert: readFileSync(join(directory, 'cert.pem')) };
}

test('Azure SQL gateway serves Entra-only TDS logins from a real SQL Server engine', { skip: !docker ? true : !microsoftEulaAccepted() ? 'set GLOBALSTACK_ACCEPT_MICROSOFT_EULA=Y to accept the SQL Server license' : !tediousClient && 'tedious is not installed; set GLOBALSTACK_TEDIOUS', timeout: 600000 }, async t => {
  const { Connection, Request } = tediousClient.default ?? tediousClient;
  const engines = new AzureSqlEngines({ label: 'globalstack.test=azure-sql' });
  t.after(() => engines.dispose());
  const pending = [];
  const f = await armFixture(t, { onResourcePut: ({ resource }) => { if (resource) pending.push(engines.sync(resource)); } });
  const tls = certificate(t);
  const listeners = {};
  const worker = `${f.groupId}/providers/Microsoft.Web/sites/worker`;
  for (const access of ['public', 'private', 'workload']) {
    const gateway = createAzureSqlGateway({ store: f.store, engines, tls, trust: f.identity.trust,
      ...(access === 'workload' ? { access: 'public', caller: worker } : { access }) });
    await new Promise(done => gateway.listen(0, '127.0.0.1', done));
    t.after(() => new Promise(done => { gateway.closeAllConnections(); gateway.close(done); }));
    listeners[access] = gateway.address().port;
  }
  assert.equal((await f.putServer({ publicNetworkAccess: 'Enabled' })).status, 201);
  await f.arm('PUT', `${f.serverId}/firewallRules/local`, { properties: { startIpAddress: '127.0.0.1', endIpAddress: '127.0.0.1' } }, '2023-08-01');
  await f.arm('PUT', `${f.serverId}/databases/orders`, { location: 'swedencentral', sku: { name: 'GP_S_Gen5_1', tier: 'GeneralPurpose' }, properties: { autoPauseDelay: 60 } }, '2023-08-01');
  await Promise.all(pending);

  const open = (authentication, { access = 'public', database = 'orders', encrypt = true } = {}) => new Promise((resolve, reject) => {
    const connection = new Connection({ server: host, authentication, options: { database, encrypt, port: 1433, connectTimeout: 30000,
      cryptoCredentialsDetails: { ca: tls.cert }, connector: async () => connect(listeners[access], '127.0.0.1') } });
    connection.on('connect', error => error ? reject(error) : resolve(connection));
    connection.connect();
  });
  const tokenAuth = async name => ({ type: 'azure-active-directory-access-token', options: { token: await f.token(name, 'https://database.windows.net/') } });
  const query = (connection, sql) => new Promise((resolve, reject) => {
    const rows = [];
    const request = new Request(sql, error => error ? reject(error) : resolve(rows));
    request.on('row', columns => rows.push(columns.map(column => column.value)));
    connection.execSql(request);
  });
  const close = connection => new Promise(done => { connection.on('end', done); connection.close(); });

  const admin = await open(await tokenAuth('admin'));
  await query(admin, `CREATE TABLE dbo.customers (id int PRIMARY KEY, name nvarchar(50));
    CREATE TABLE dbo.refunds (id int IDENTITY PRIMARY KEY, customer_id int, idempotency_key nvarchar(64) NOT NULL UNIQUE);
    INSERT dbo.customers VALUES (1, N'Ada'), (2, N'Grace');`);
  await query(admin, 'CREATE USER [agent] FROM EXTERNAL PROVIDER');
  await query(admin, 'ALTER ROLE db_datareader ADD MEMBER [agent]; GRANT INSERT ON dbo.refunds TO [agent];');
  await assert.rejects(query(admin, 'CREATE USER [nobody] FROM EXTERNAL PROVIDER'), /Principal 'nobody' could not be found/);
  await close(admin);

  const agent = await open(await tokenAuth('agent'));
  assert.deepEqual(await query(agent, 'SELECT USER_NAME(), COUNT(*) FROM dbo.customers'), [['agent', 2]]);
  await query(agent, "INSERT dbo.refunds (customer_id, idempotency_key) VALUES (1, N'refund-1')");
  await assert.rejects(query(agent, "INSERT dbo.refunds (customer_id, idempotency_key) VALUES (1, N'refund-1')"), error => error.number === 2627);
  const revoker = await open(await tokenAuth('admin'));
  await query(revoker, 'ALTER ROLE db_datareader DROP MEMBER [agent]');
  await close(revoker);
  await assert.rejects(query(agent, 'SELECT COUNT(*) FROM dbo.customers'), error => error.number === 229);
  await close(agent);

  const credential = { getToken: async () => ({ token: await f.token('agent', 'https://database.windows.net/'), expiresOnTimestamp: Date.now() + 600000 }) };
  const viaCredential = await open({ type: 'token-credential', options: { credential } });
  assert.deepEqual(await query(viaCredential, 'SELECT USER_NAME()'), [['agent']]);
  await close(viaCredential);
  const strict = await open(await tokenAuth('agent'), { encrypt: 'strict' });
  assert.deepEqual(await query(strict, 'SELECT USER_NAME()'), [['agent']]);
  await close(strict);

  await assert.rejects(open(await tokenAuth('stranger')), /Login failed for user '<token-identified principal>'/);
  await assert.rejects(open({ type: 'default', options: { userName: 'sa', password: 'anything' } }), /Azure Active Directory only authentication is enabled/);
  await assert.rejects(open(await tokenAuth('admin'), { database: 'missing' }), /Cannot open database "missing"/);

  assert.equal((await f.putServer({ publicNetworkAccess: 'Disabled' })).status, 200);
  await assert.rejects(open(await tokenAuth('agent')), error => /Deny Public Network Access is set to Yes/.test(error.message));
  await assert.rejects(open(await tokenAuth('admin'), { access: 'private' }));
  f.store.resources.set(`${f.groupId}/providers/microsoft.network/privateendpoints/sql-pe`.toLowerCase(), { type: 'Microsoft.Network/privateEndpoints',
    id: `${f.groupId}/providers/Microsoft.Network/privateEndpoints/sql-pe`, properties: { privateLinkServiceConnections: [{ properties: { privateLinkServiceId: f.serverId, groupIds: ['sqlServer'] } }] } });
  const privateAdmin = await open(await tokenAuth('admin'), { access: 'private' });
  assert.deepEqual(await query(privateAdmin, 'SELECT COUNT(*) FROM dbo.refunds'), [[1]]);
  await close(privateAdmin);

  // A workload's own gateway: public until the workload's network holds the endpoint and its linked DNS zone.
  await assert.rejects(open(await tokenAuth('agent'), { access: 'workload' }), error => /Deny Public Network Access is set to Yes/.test(error.message));
  const put = (id, type, properties = {}) => f.store.resources.set(id.toLowerCase(), { id, name: id.split('/').at(-1), type, properties });
  const vnet = `${f.groupId}/providers/Microsoft.Network/virtualNetworks/net`, zone = `${f.groupId}/providers/Microsoft.Network/privateDnsZones/privatelink.database.windows.net`;
  const endpoint = `${f.groupId}/providers/Microsoft.Network/privateEndpoints/sql-pe`;
  put(vnet, 'Microsoft.Network/virtualNetworks'); put(worker, 'Microsoft.Web/sites', { virtualNetworkSubnetId: `${vnet}/subnets/functions` });
  f.store.resources.get(endpoint.toLowerCase()).properties.subnet = { id: `${vnet}/subnets/endpoints` };
  put(zone, 'Microsoft.Network/privateDnsZones');
  put(`${zone}/virtualNetworkLinks/link`, 'Microsoft.Network/privateDnsZones/virtualNetworkLinks', { virtualNetwork: { id: vnet } });
  put(`${endpoint}/privateDnsZoneGroups/default`, 'Microsoft.Network/privateEndpoints/privateDnsZoneGroups', { privateDnsZoneConfigs: [{ name: 'sql', properties: { privateDnsZoneId: zone } }] });
  const workload = await open(await tokenAuth('agent'), { access: 'workload' });
  assert.deepEqual(await query(workload, 'SELECT USER_NAME()'), [['agent']]);
  await close(workload);
  await assert.rejects(open(await tokenAuth('agent')), error => /Deny Public Network Access is set to Yes/.test(error.message));
});

test('only the default connection policy is stored with the server', async t => {
  const f = await armFixture(t);
  const path = f.serverId + '/connectionPolicies/';
  const get = () => f.arm('GET', path + 'default', undefined, '2023-08-01');
  const put = (connectionType, name = 'default') => f.arm('PUT', path + name, { properties: { connectionType } }, '2023-08-01');
  assert.equal((await get()).status, 404);
  assert.equal((await put('Proxy')).status, 404);
  await f.putServer({});
  const policies = await f.arm('GET', f.serverId + '/connectionPolicies', undefined, '2023-08-01');
  assert.equal(policies.status, 200);
  assert.deepEqual(policies.body, { value: [] });
  assert.equal((await get()).body.properties.connectionType, 'Default');
  for (const type of ['Default', 'Proxy', 'Redirect']) assert.equal((await put(type)).status, 200);
  assert.equal((await f.arm('DELETE', path + 'default', undefined, '2023-08-01')).status, 405);
  assert.equal((await put('Other')).status, 400);
  assert.equal((await f.arm('PUT', path + 'default', null, '2023-08-01')).status, 400);
  assert.equal((await put('Proxy', 'other')).status, 404);
  assert.equal((await get()).body.properties.connectionType, 'Redirect');
  await f.arm('DELETE', f.serverId, undefined, '2023-08-01');
  await f.putServer({});
  assert.equal((await get()).body.properties.connectionType, 'Default');
});

test('SQL assessment state defaults to Disabled and resets on delete', async t => {
  const f = await armFixture(t);
  const call = (method, state) => f.arm(method, f.serverId + '/sqlVulnerabilityAssessments/default',
    state && { properties: { state } }, '2023-08-01');
  assert.equal((await call('GET')).status, 404);
  await f.putServer({});
  assert.equal((await call('GET')).body.properties.state, 'Disabled');
  for (const state of ['Disabled', 'Enabled']) assert.equal((await call('PUT', state)).status, 200);
  assert.equal((await call('PUT', 'Other')).status, 400);
  assert.equal((await call('GET')).body.properties.state, 'Enabled');
  assert.equal((await call('DELETE')).status, 200);
  assert.equal((await call('GET')).body.properties.state, 'Disabled');
});
