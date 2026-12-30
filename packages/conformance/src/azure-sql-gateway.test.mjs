import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createReplayTransport } from './arm-replay-transport.mjs';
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
  const patch = body => f.arm('PATCH', database.body.id, body, '2023-08-01-preview');
  const changed = await patch({ sku: { name: 'GP_S_Gen5_2' }, properties: { autoPauseDelay: 90, elasticPoolId: '' } });
  assert.deepEqual(changed.body.sku, { name: 'GP_S_Gen5', family: 'Gen5', tier: 'GeneralPurpose', capacity: 2 });
  assert.equal(changed.body.properties.elasticPoolId, null);
  assert.equal(changed.body.properties.autoPauseDelay, 90);
  assert.equal((await patch({ properties: { elasticPoolId: 'missing', autoPauseDelay: 30 } })).status, 400);
  assert.deepEqual((await f.arm('GET', database.body.id, undefined, '2023-08-01')).body, changed.body);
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

test('SQL database PATCH keeps what is not sent and replaces a SKU by name', async () => {
  const send = createReplayTransport();
  const call = (method, path, body) => send(method, path + '?api-version=2023-08-01', body);
  const group = `/subscriptions/${subscription}/resourceGroups/g`;
  const server = group + '/providers/Microsoft.Sql/servers/sql1', db = server + '/databases/orders';
  const location = 'swedencentral';
  for (const path of [group, server]) await call('PUT', path, { location });
  await call('PUT', db, { location, sku: { name: 'Basic', tier: 'Basic' }, properties: { maxSizeBytes: 104857600, readScale: 'Disabled' } });
  const tagged = await call('PATCH', db, { properties: {}, tags: { team: 'core' } });
  assert.equal(tagged.status, 200);
  assert.deepEqual(tagged.body.tags, { team: 'core' });
  assert.equal(tagged.body.properties.maxSizeBytes, 104857600);
  assert.equal(tagged.body.properties.readScale, 'Disabled');
  assert.deepEqual(tagged.body.sku, { name: 'Basic', tier: 'Basic', capacity: 5 });
  const scaled = await call('PATCH', db, { sku: { name: 'GP_S_Gen5_2' } });
  assert.equal(scaled.status, 200);
  assert.deepEqual(scaled.body.sku, { name: 'GP_S_Gen5', family: 'Gen5', tier: 'GeneralPurpose', capacity: 2 });
  for (const [sku, objective, expected] of [
    [{ name: 'GP_Gen5_4', capacity: 2 }, 'GP_Gen5_4', { name: 'GP_Gen5', family: 'Gen5', tier: 'GeneralPurpose', capacity: 4 }],
    [{ name: 'S0', capacity: 20 }, 'S0', { name: 'Standard', tier: 'Standard', capacity: 10 }],
    [{ name: 'Standard', tier: 'Standard', capacity: 20 }, 'S1', { name: 'Standard', tier: 'Standard', capacity: 20 }],
    [{ name: 'P15' }, 'P15', { name: 'Premium', tier: 'Premium', capacity: 4000 }],
    [{ name: 'GP_Gen5_1000' }, 'GP_Gen5_1000', { name: 'GP_Gen5_1000' }], [{ name: 'GP_Gen5', capacity: 1000 }, 'GP_Gen5', { name: 'GP_Gen5', capacity: 1000 }], [{ name: 'Other' }, 'Other', { name: 'Other' }],
  ]) {
    for (const change of [{ sku }, { tags: {} }]) assert.equal((await call('PATCH', db, change)).status, 200);
    const { body } = await call('GET', db);
    assert.deepEqual(body.sku, expected);
    assert.deepEqual(body.properties.currentSku, expected);
    assert.deepEqual([body.properties.requestedServiceObjectiveName, body.properties.currentServiceObjectiveName], [objective, objective]);
    const replaced = await call('PUT', db, { location: body.location, tags: scaled.body.tags });
    assert.deepEqual([replaced.body.sku, replaced.body.properties.currentServiceObjectiveName], [expected, objective]);
  }
  await call('PATCH', db, { sku: { name: 'GP_Gen5_2', size: '2' } });
  const same = await call('PATCH', db, { sku: { name: 'GP_Gen5_2' } });
  assert.deepEqual(same.body.sku, { name: 'GP_Gen5', tier: 'GeneralPurpose', family: 'Gen5', capacity: 2, size: '2' });
  assert.deepEqual(same.body.properties.currentSku, same.body.sku);
  for (const [method, change] of [['PUT', { location, sku: { name: ['S0'] } }], ['PATCH', { tags: {} }]]) {
    const { body } = await call(method, db, change);
    assert.deepEqual([body.sku, body.properties.currentServiceObjectiveName], [{ name: ['S0'] }, ['S0']]);
  }
  await call('PATCH', db, { sku: { name: 'S0' } });
  assert.deepEqual((await call('PATCH', db, { sku: { name: 'Standard' } })).body.sku, { name: 'Standard', tier: 'Standard', capacity: 10 });
  assert.deepEqual(scaled.body.tags, { team: 'core' });
  assert.equal((await call('PATCH', db, { sku: { name: 42 } })).status, 400);
  assert.equal((await call('PATCH', db, { sku: { bogus: true } })).status, 501);
  const pool = await call('PUT', server + '/elasticPools/pool', { location, sku: { name: 'StandardPool', tier: 'Standard', capacity: 50 } });
  const elasticPoolId = pool.body.id, leave = { properties: { elasticPoolId: '' } };
  await call('PUT', server + '/databases/plain', { location, properties: { elasticPoolId } });
  assert.equal((await call('PATCH', server + '/databases/plain', leave)).body.properties.elasticPoolId, null);
  await call('PUT', server + '/databases/pooled', { location, sku: { name: 'ElasticPool' }, properties: { elasticPoolId } });
  assert.equal((await call('PATCH', server + '/databases/pooled', leave)).status, 400);
  assert.equal((await call('PUT', server + '/databases/pooled', { location, ...leave })).body.error.code, 'InvalidElasticPoolId');
  assert.equal((await call('GET', server + '/databases/pooled')).body.properties.elasticPoolId, elasticPoolId);
  assert.equal((await call('PUT', server + '/databases/pooled', { location, sku: { name: 'S0' }, ...leave })).status, 200);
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
  const db = f.serverId + '/databases/orders';
  const version = '2023-08-01-preview';
  const setting = db + '/transparentDataEncryption/current';
  assert.equal((await f.arm('PUT', setting, { properties: { state: 'Disabled' } }, version)).status, 200);
  const patched = await f.arm('PATCH', db, { properties: {}, tags: { team: 'core' } }, version);
  assert.equal(patched.status, 200);
  assert.deepEqual(patched.body.tags, { team: 'core' });
  assert.equal(patched.body.properties.autoPauseDelay, 60);
  assert.equal((await f.arm('GET', setting, undefined, version)).body.properties.state, 'Disabled');
  await Promise.all(pending);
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

test('SQL settings follow the database lifetime', async t => {
  const f = await armFixture(t);
  await f.putServer({});
  const db = f.serverId + '/databases/orders';
  const call = (method, path, body) => f.arm(method, db + path, body, '2023-08-01');
  const create = () => call('PUT', '', { location: 'swedencentral', properties: {} });
  const short = '/backupShortTermRetentionPolicies/default';
  assert.equal((await call('GET', short)).status, 404);
  await create();
  assert.equal((await call('GET', '/transparentDataEncryption/other')).status, 404);
  for (const [path, defaults, change] of [
    ['/transparentDataEncryption/current', { state: 'Enabled' }, { state: 'Disabled' }],
    [short, { retentionDays: 7, diffBackupIntervalInHours: 12 }, { retentionDays: 14 }],
    ['/backupLongTermRetentionPolicies/default', { weeklyRetention: 'PT0S', monthlyRetention: 'PT0S', yearlyRetention: 'PT0S', weekOfYear: 0 }, { weeklyRetention: 'P2W' }],
    ['/geoBackupPolicies/Default', { state: 'Enabled' }, { state: 'Disabled' }],
    ['/securityAlertPolicies/default', { state: 'Disabled' }, { state: 'Enabled' }],
  ]) {
    assert.deepEqual((await call('GET', path)).body.properties, defaults);
    assert.equal((await call('PUT', path, { properties: { ...defaults, ...change } })).status, 200);
    assert.deepEqual((await call('GET', path)).body.properties, { ...defaults, ...change });
    if (!defaults.state) assert.equal((await call('PATCH', path, { properties: defaults })).status, 200);
  }
  assert.equal((await call('PATCH', short, { properties: { retentionDays: 99 } })).status, 400);
  assert.equal((await call('GET', short)).body.properties.retentionDays, 7);
  const alerts = (method, properties) => f.arm(method, db + '/securityAlertPolicies/default',
    properties && { properties }, '2023-08-01-preview');
  const policy = { disabledAlerts: [], emailAccountAdmins: false, emailAddresses: [], retentionDays: 0, state: 'Disabled' };
  assert.equal((await alerts('PUT', policy)).status, 200);
  const saved = { ...policy, retentionDays: 3650, storageEndpoint: '' };
  assert.deepEqual((await alerts('PUT', { ...saved, storageAccountAccessKey: 'ignored' })).body.properties, saved);
  assert.equal((await alerts('PUT', { retentionDays: 3651 })).status, 400);
  assert.equal((await alerts('PUT', { storageAccountAccessKey: 'ignored' })).status, 400);
  assert.deepEqual((await alerts('GET')).body.properties, saved);
  await call('DELETE', '');
  await create();
  assert.equal((await call('GET', '/transparentDataEncryption/current')).body.properties.state, 'Enabled');
});

test('database settings deploy as dependent resources', async () => {
  const call = createReplayTransport(), group = `/subscriptions/${subscription}/resourceGroups/g`;
  const location = 'swedencentral', apiVersion = '2023-08-01', version = '?api-version=2022-09-01';
  const server = group + '/providers/Microsoft.Sql/servers/sql1', db = server + '/databases/orders';
  await call('PUT', group + version, { location });
  const parent = { type: 'Microsoft.Sql/servers', name: 'sql1', location, apiVersion };
  const database = { type: 'Microsoft.Sql/servers/databases', name: 'sql1/orders', apiVersion, location, dependsOn: [server] };
  const settings = [
    ['backupShortTermRetentionPolicies', 'default', { retentionDays: 14 }],
    ['transparentDataEncryption', 'current', { state: 'Disabled' }],
    ['geoBackupPolicies', 'Default', { state: 'Disabled' }],
    ['backupLongTermRetentionPolicies', 'default', { weeklyRetention: 'P2W' }],
    ['securityAlertPolicies', 'default', { state: 'Enabled' }],
  ].map(([type, name, properties]) => ({ type: database.type + '/' + type, name: database.name + '/' + name,
    apiVersion, dependsOn: [db], properties }));
  const [retention] = settings;
  const id = db + '/backupShortTermRetentionPolicies/default';
  const template = { $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#',
    contentVersion: '1.0.0.0', resources: [...settings, database, parent], outputs: {
      days: { type: 'int', value: `[reference('${id}', '${apiVersion}', 'Full').properties.retentionDays]` } } };
  const path = group + '/providers/Microsoft.Resources/deployments/settings';
  const body = { properties: { mode: 'Incremental', template } };
  const validate = async () => (await call('POST', path + '/validate' + version, body)).status;
  assert.equal(await validate(), 200);
  const result = await call('PUT', path + version, body);
  assert.equal(result.body.properties.outputs.days.value, 14);
  for (const { type, name, properties } of settings) {
    const path = db + '/' + type.split('/').at(-1) + '/' + name.split('/').at(-1);
    assert.deepEqual((await call('GET', path + '?api-version=' + apiVersion)).body.properties, properties);
  }
  template.resources = [{ ...database, dependsOn: [], resources: [{ ...retention, type: 'backupShortTermRetentionPolicies', name: 'default' }] }];
  assert.equal(await validate(), 501);
  assert.equal((await call('PUT', path + version, body)).status, 400);
  template.resources = [retention];
  delete retention.dependsOn;
  retention.properties.retentionDays = `[reference('${db}', '${apiVersion}').days]`;
  assert.equal(await validate(), 200);
  retention.properties.diffBackupIntervalInHours = 13;
  assert.equal(await validate(), 400);
  delete retention.properties.diffBackupIntervalInHours;
  retention.name = 'sql1/orders/wrong';
  assert.equal(await validate(), 400);
  retention.name = 'sql1/orders/default';
  retention.properties.retentionDays = '[[literal]';
  assert.equal(await validate(), 200);
  assert.equal((await call('PUT', path + version, body)).body.properties.provisioningState, 'Accepted');
  assert.equal((await call('GET', path + version)).body.properties.provisioningState, 'Failed');
  retention.properties = { retentionDays: 36, diffBackupIntervalInHours: '[[literal]' };
  assert.equal(await validate(), 400);
  template.resources = [{ ...settings[4], dependsOn: [], properties: { state: 'Bogus', storageAccountAccessKey: '[[literal]' } }];
  assert.equal(await validate(), 400);
  template.resources = [retention];
  retention.properties = { retentionDays: 36 };
  assert.equal(await validate(), 400);
  assert.equal((await call('PUT', path + version, body)).body.properties.provisioningState, 'Accepted');
  assert.equal((await call('GET', path + version)).body.properties.provisioningState, 'Failed');
  assert.equal((await call('GET', id + '?api-version=' + apiVersion)).body.properties.retentionDays, 14);
});

for (const scope of ['server', 'database']) test(`${scope} audit settings store separate records and omit the storage key`, async () => {
  const call = createReplayTransport(), group = `/subscriptions/${subscription}/resourceGroups/g`;
  const server = group + '/providers/Microsoft.Sql/servers/sql1', location = 'eastus', apiVersion = '2023-08-01';
  const version = '?api-version=' + apiVersion, arm = '?api-version=2022-09-01';
  await call('PUT', group + arm, { location });
  const database = scope === 'database', parent = database ? server + '/databases/orders' : server;
  const create = () => call('PUT', parent + version, { location, properties: {} });
  const kinds = ['auditingSettings', 'extendedAuditingSettings'];
  if (database) {
    assert.equal((await call('GET', parent + '/auditingSettings/default' + version)).status, 404);
    await call('PUT', server + version, { location, properties: {} });
  }
  for (const kind of kinds) {
    const collection = parent + '/' + kind, id = collection + '/default' + version;
    assert.equal((await call('GET', id)).status, 404);
    const missing = await call('PUT', id, { properties: { state: 'Enabled' } });
    assert.equal(missing.status, 404);
    assert.equal((await call('GET', collection + version)).status, 404);
  }
  await create();
  for (const kind of kinds) {
    const collection = parent + '/' + kind, id = collection + '/default';
    const get = () => call('GET', id + version);
    const put = (properties, name = 'default') => call('PUT', collection + '/' + name + version, { properties });
    if (kind === 'auditingSettings') assert.equal((await put({ state: 'Enabled', predicateExpression: '' })).status, 400);
    if (kind === 'extendedAuditingSettings' && !database) {
      for (const old of ['2014-04-01', '2015-05-01-preview']) {
        const refused = await call('PUT', id + '?api-version=' + old, { properties: { state: 'Enabled' } });
        assert.equal(refused.status, 400);
        assert.equal(refused.body.error.code, 'NoRegisteredProviderFound');
      }
    }
    assert.deepEqual((await get()).body.properties, { state: 'Disabled' });
    assert.deepEqual((await call('GET', collection + version)).body.value, []);
    const properties = { state: 'Enabled', storageEndpoint: 'https://unused.invalid/', storageAccountSubscriptionId: subscription,
      isStorageSecondaryKeyInUse: false, isAzureMonitorTargetEnabled: true, isManagedIdentityInUse: false,
      retentionDays: 3285, auditActionsAndGroups: ['BATCH_COMPLETED_GROUP'], queueDelayMs: 1000,
      ...(kind === 'extendedAuditingSettings' && { predicateExpression: 'duration > 100' }) };
    const sent = { ...properties, storageAccountAccessKey: 'private' };
    const saved = await put(sent);
    assert.equal(saved.status, 200);
    assert.deepEqual(saved.body.properties, { ...properties, provisioningState: 'Succeeded' });
    assert.equal((await call('PUT', id + version, { properties: { state: 'Disabled' }, tags: { team: 'ops' } })).status, 400);
    assert.deepEqual((await get()).body, saved.body);
    assert.equal((await call('PATCH', id + version, { properties: { state: 'Disabled' } })).status, 405);
    assert.equal((await call('DELETE', id + version)).status, 405);
    assert.deepEqual((await get()).body, saved.body);
    assert.equal((await put({})).status, 400);
    for (const invalid of [{ state: 'Other' }, { storageEndpoint: 1 }, { storageAccountSubscriptionId: false },
      { isStorageSecondaryKeyInUse: 0 }, { isAzureMonitorTargetEnabled: 'true' }, { isManagedIdentityInUse: null }, { predicateExpression: 1 }, { retentionDays: -1 }, { retentionDays: 3286 }, { retentionDays: 1.5 },
      { auditActionsAndGroups: [1] }, { queueDelayMs: '1' }, { storageAccountAccessKey: false }, { extra: true }]) {
      assert.equal((await put({ state: 'Disabled', ...invalid })).status, 400);
    }
    assert.equal((await put({ state: 'Disabled' }, 'other')).status, 400);
    assert.deepEqual((await get()).body, saved.body);
    assert.deepEqual((await call('GET', collection + version)).body.value, [saved.body]);
    const inventory = await call('GET', group + '/resources' + arm);
    assert.deepEqual(inventory.body.value.find(item => item.id === id), saved.body);
    const type = 'Microsoft.Sql/servers/' + (database ? 'databases/' : '') + kind;
    const template = { $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#',
      contentVersion: '1.0.0.0', resources: [{ type, name: database ? 'sql1/orders/default' : 'sql1/default', apiVersion,
        properties: { ...sent, retentionDays: 0 } }], outputs: {
        audit: { type: 'object', value: `[reference('${id}', '${apiVersion}')]` },
        full: { type: 'object', value: `[reference('${id}', '${apiVersion}', 'Full').properties]` } } };
    const deployment = group + '/providers/Microsoft.Resources/deployments/' + kind;
    const body = { properties: { mode: 'Incremental', template } };
    const result = await call('PUT', deployment + arm, body);
    for (const key of ['audit', 'full']) assert.deepEqual(result.body.properties.outputs[key].value, { ...saved.body.properties, retentionDays: 0 });
    template.resources[0].properties.queueDelayMs = '1';
    assert.equal((await call('POST', deployment + '/validate' + arm, body)).status, 400);
    assert.equal((await get()).body.properties.queueDelayMs, 1000);
  }
  await call('DELETE', parent + version);
  await create();
  for (const kind of kinds) {
    assert.deepEqual((await call('GET', parent + '/' + kind + '/default' + version)).body.properties, { state: 'Disabled' });
  }
});

test('SQL virtual network rules check the subnet only on write', async () => {
  const call = createReplayTransport(), group = `/subscriptions/${subscription}/resourceGroups/g`;
  const server = group + '/providers/Microsoft.Sql/servers/sql1', collection = server + '/virtualNetworkRules';
  const apiVersion = '2023-08-01', version = '?api-version=' + apiVersion, arm = '?api-version=2022-09-01';
  const id = collection + '/app' + version, location = 'eastus';
  const network = group + '/providers/Microsoft.Network/virtualNetworks/net', subnet = network + '/subnets/app';
  const put = properties => call('PUT', id, { properties });
  const rule = { virtualNetworkSubnetId: subnet };
  await call('PUT', group + arm, { location });
  assert.equal((await put(rule)).status, 404);
  await call('PUT', server + version, { location, properties: {} });
  assert.equal((await put({ ...rule, ignoreMissingVnetServiceEndpoint: true })).status, 400);
  assert.equal((await call('GET', id)).status, 404);

  const properties = { addressPrefix: '10.0.0.0/24', serviceEndpoints: [{ service: 'Microsoft.Sql' }] };
  const net = { type: 'Microsoft.Network/virtualNetworks', name: 'net', location, apiVersion: '2023-09-01',
    properties: { addressSpace: { addressPrefixes: ['10.0.0.0/16'] }, subnets: [{ name: 'app', properties }] } };
  const template = { $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#',
    contentVersion: '1.0.0.0', resources: [{ type: 'Microsoft.Sql/servers/virtualNetworkRules', name: 'sql1/app',
      apiVersion, dependsOn: [network], properties: rule }, net] };
  const path = group + '/providers/Microsoft.Resources/deployments/net' + arm;
  const deploy = () => call('PUT', path,
    { properties: { mode: 'Incremental', template } });
  await deploy();
  const saved = (await call('GET', id)).body;
  assert.deepEqual(saved.properties, { ...rule, ignoreMissingVnetServiceEndpoint: false, state: 'Ready', provisioningState: 'Succeeded' });
  assert.deepEqual((await call('GET', collection + version)).body.value, [saved]);
  properties.serviceEndpoints = [];
  await deploy();
  assert.equal((await call('GET', path)).body.properties.error.details[0].code, 'VirtualNetworkRuleBadRequest');
  const rejected = await put(rule);
  assert.equal(rejected.status, 400);
  assert.equal(rejected.body.error.code, 'VirtualNetworkRuleBadRequest');
  assert.deepEqual((await call('GET', id)).body, saved);
  const bypass = { ...rule, ignoreMissingVnetServiceEndpoint: true };
  assert.equal((await put(bypass)).status, 200);
  const before = (await call('GET', id)).body;
  for (const serviceEndpoints of [{ service: 'Microsoft.Sql' }, [{ service: ['Microsoft.Sql'] }], [{ service: { toString: null } }], [null]]) {
    assert.equal((await call('PUT', subnet + '?api-version=' + net.apiVersion, { properties: { ...properties, serviceEndpoints } })).status, 200);
    const update = await put(rule);
    assert.deepEqual([update.status, update.body.error.code], [400, 'VirtualNetworkRuleBadRequest']);
    assert.deepEqual((await call('GET', id)).body, before);
  }
  assert.equal((await call('PUT', id, { properties: bypass, extra: true })).status, 400);
  for (const bad of [{ virtualNetworkSubnetId: undefined }, { virtualNetworkSubnetId: 1 }, { virtualNetworkSubnetId: network },
    { ignoreMissingVnetServiceEndpoint: 'true' }, { extra: true }]) {
    assert.equal((await put({ ...bypass, ...bad })).status, 400);
  }
  assert.deepEqual((await call('GET', id)).body.properties, { ...bypass, state: 'Ready', provisioningState: 'Succeeded' });
  assert.equal((await call('DELETE', id)).status, 200);
  assert.equal((await call('DELETE', id)).status, 204);
  assert.equal((await put(bypass)).status, 201);
  await call('DELETE', server + version);
  await call('PUT', server + version, { location, properties: {} });
  assert.equal((await call('GET', id)).status, 404);
});
