import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import pg from 'pg';
import { ResourceStore } from '../../../packages/core/src/resource-store.mjs';
import { createPostgresArmConnectionResolver } from '../../../packages/azure-data-plane/src/postgres-arm-connection.mjs';
import { createPostgresWireGateway } from '../../../packages/azure-data-plane/src/postgres-wire-gateway.mjs';
import { createDockerContainerAppProvisioner } from '../../../packages/azure-data-plane/src/docker-container-app-provisioner.mjs';
import { createNativeContainerAppPlatform } from '../../../packages/azure-data-plane/src/native-container-app-platform.mjs';
import { createNativeFunctionsPlatform } from '../../../packages/azure-data-plane/src/native-functions-platform.mjs';
import { installLocalPostgresPrincipalCatalog, createLocalPostgresAdministrator,
  createLocalPostgresPrincipalResolver } from
  '../../../packages/azure-data-plane/src/local-postgres-principals.mjs';
import { bootstrapDocumentDatabase } from './database-bootstrap.mjs';
import { registerDocumentAccess } from './access.mjs';
import { commitRevision, deliverNext, processingContext } from './repository.mjs';
import { createDatabaseDiagnostic } from './database-diagnostic.mjs';

const exec = promisify(execFile);

test('nonadmin Entra-shaped identities retain separate SQL permissions through the TLS gateway',
  { timeout: 90000, skip: process.env.GLOBALSTACK_TEST_DOCKER !== '1' && 'needs Docker: npm run test:docker' }, async t => {
    const container = `gs-pg-principal-${randomBytes(5).toString('hex')}`;
    const directory = await mkdtemp(join(tmpdir(), 'gs-pg-principal-'));
    const backendPassword = randomBytes(24).toString('hex');
    let gateway, admin, postgres;
    t.after(async () => {
      if (gateway) await new Promise(done => { gateway.closeAllConnections(); gateway.close(done); });
      await Promise.all([admin?.end(), postgres?.end()]);
      await exec('docker', ['rm', '-f', container]).catch(() => {});
      await rm(directory, { recursive: true, force: true });
    });
    await exec('docker', ['run', '-d', '--rm', '--name', container,
      '--label', 'globalstack.experiment=pg-principal', '--memory', '512m', '--cpus', '2', '--pids-limit', '128',
      '--tmpfs', '/var/lib/postgresql/data:rw,size=268435456', '-p', '127.0.0.1::5432',
      '-e', 'POSTGRES_PASSWORD', '-e', 'POSTGRES_USER=pilot', '-e', 'POSTGRES_DB=documents', 'postgres:16-alpine'],
    { env: { ...process.env, POSTGRES_PASSWORD: backendPassword } });
    const inspected = JSON.parse((await exec('docker', ['inspect', container])).stdout)[0];
    const backend = { host: '127.0.0.1', port: Number(inspected.NetworkSettings.Ports['5432/tcp'][0].HostPort),
      user: 'pilot', password: backendPassword };
    const deadline = Date.now() + 30000;
    while (true) {
      const check = new pg.Client({ ...backend, database: 'postgres' });
      try { await check.connect(); await check.end(); break; } catch (error) {
        await check.end().catch(() => {});
        if (Date.now() > deadline) throw error;
        await new Promise(done => setTimeout(done, 300));
      }
    }
    await installLocalPostgresPrincipalCatalog(backend);
    const delegated = await createLocalPostgresAdministrator(backend, {
      user: 'pilot-admin', password: randomBytes(32).toString('hex'), database: 'documents' });
    const tenant = randomUUID(), pilotId = randomUUID(), workerId = randomUUID(), ingressId = randomUUID();
    const store = new ResourceStore();
    const group = '/subscriptions/00000000-0000-0000-0000-000000000000/resourcegroups/pg-principal';
    const serverId = `${group}/providers/microsoft.dbforpostgresql/flexibleservers/gs-principal-db`;
    const host = 'gs-principal-db.postgres.database.azure.com';
    const put = (id, type, properties) => store.resources.set(id, { id, type, properties });
    put(serverId, 'Microsoft.DBforPostgreSQL/flexibleServers', {
      fullyQualifiedDomainName: host,
      authConfig: { activeDirectoryAuth: 'Enabled', passwordAuth: 'Disabled' },
      network: { publicNetworkAccess: 'Enabled' } });
    put(`${serverId}/administrators/${pilotId}`, 'Microsoft.DBforPostgreSQL/flexibleServers/administrators',
      { principalName: 'pilot', principalType: 'ServicePrincipal', tenantId: tenant });
    put(`${serverId}/databases/documents`, 'Microsoft.DBforPostgreSQL/flexibleServers/databases', {});
    put(`${serverId}/firewallrules/source`, 'Microsoft.DBforPostgreSQL/flexibleServers/firewallRules',
      { startIpAddress: '127.0.0.1', endIpAddress: '127.0.0.1' });
    await exec('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes',
      '-keyout', join(directory, 'key.pem'), '-out', join(directory, 'cert.pem'), '-days', '1',
      '-subj', `/CN=${host}`, '-addext', `subjectAltName=DNS:${host}`], { timeout: 10000 });
    const cert = await readFile(join(directory, 'cert.pem'));
    const key = await readFile(join(directory, 'key.pem'));
    const { publicKey, privateKey } = await generateKeyPair('RS256');
    const jwk = { ...await exportJWK(publicKey), alg: 'RS256', kid: randomUUID() };
    const issuer = 'https://identity.globalstack.test/';
    gateway = createPostgresWireGateway({ tls: { cert, key },
      trust: { jwks: { keys: [jwk] }, tenantId: tenant, issuer },
      resolveConnection: createPostgresArmConnectionResolver({ store, backend: delegated, serverHost: host,
        mapDatabase: (_, database) => database,
        resolvePrincipal: createLocalPostgresPrincipalResolver(backend) }) });
    await new Promise(done => gateway.listen(0, '127.0.0.1', done));
    const token = id => new SignJWT({ tid: tenant, oid: id, idtyp: 'app' })
      .setProtectedHeader({ alg: 'RS256', kid: jwk.kid }).setIssuer(issuer)
      .setAudience('https://ossrdbms-aad.database.windows.net').setIssuedAt().setExpirationTime('5m')
      .sign(privateKey);
    const adminConnection = { host: '127.0.0.1', port: gateway.address().port,
      user: 'pilot', password: () => token(pilotId),
      ssl: { ca: cert, rejectUnauthorized: true, servername: host }, connectionTimeoutMillis: 4000 };
    admin = new pg.Pool({ ...adminConnection, database: 'documents' });
    postgres = new pg.Pool({ ...adminConnection, database: 'postgres' });
    await bootstrapDocumentDatabase({ postgresPool: postgres, databasePool: admin,
      workerRole: 'worker-pilot', workerObjectId: workerId,
      ingressRole: 'ingress-pilot', ingressObjectId: ingressId });
    const listed = (await postgres.query('SELECT * FROM pg_catalog.pgaadauth_list_principals(false)')).rows;
    assert.deepEqual(listed.map(item => item.rolename).sort(), ['ingress-pilot', 'worker-pilot']);
    await assert.rejects(postgres.query('SELECT login_password FROM globalstack_auth.principals'), /permission denied/);
    const client = (user, password) => new pg.Client({ host: '127.0.0.1', port: gateway.address().port,
      user, database: 'documents', password,
      ssl: { ca: cert, rejectUnauthorized: true, servername: host }, connectionTimeoutMillis: 4000 });
    const worker = client('worker-pilot', await token(workerId));
    await worker.connect();
    assert.equal((await worker.query('SELECT current_user AS role')).rows[0].role, 'worker-pilot');
    await worker.query('RESET ROLE');
    assert.equal((await worker.query('SELECT current_user AS role')).rows[0].role, 'worker-pilot');
    await assert.rejects(worker.query('SET ROLE "pilot-admin"'), /permission denied/);
    await worker.query('SELECT * FROM document_access LIMIT 0');
    await worker.query('SELECT * FROM document_outbox LIMIT 0');
    await assert.rejects(worker.query('CREATE TABLE unexpected(id integer)'), /permission denied/);
    await assert.rejects(worker.query('SELECT * FROM globalstack_auth.principals'), /permission denied|does not exist/);
    await worker.end();
    const ingress = client('ingress-pilot', await token(ingressId));
    await ingress.connect();
    assert.equal((await ingress.query('SELECT current_user AS role')).rows[0].role, 'ingress-pilot');
    await ingress.query('SELECT * FROM scanned_documents LIMIT 0');
    await assert.rejects(ingress.query('SELECT * FROM document_outbox LIMIT 0'), /permission denied/);
    await ingress.end();
    const workerPool = new pg.Pool({ ...adminConnection, user: 'worker-pilot', password: () => token(workerId), database: 'documents' });
    const ingressPool = new pg.Pool({ ...adminConnection, user: 'ingress-pilot', password: () => token(ingressId), database: 'documents' });
    try {
      const input = { tenant: 'pilot', blobUrl: 'https://example.blob.core.windows.net/landing/pilot/report.txt',
        fileName: 'report.txt', version: 'version-1', sequence: '01', status: 'pending' };
      const principal = { tenant: 'pilot', subject: randomUUID(), groups: [] };
      const uploadKey = randomUUID();
      const access = await registerDocumentAccess(ingressPool, principal, { ...input, uploadKey, readGroups: [] });
      assert.equal((await processingContext(workerPool, input)).rootCorrelationId, uploadKey);
      const committed = await commitRevision(workerPool, { ...input, rootCorrelationId: uploadKey });
      assert.equal(committed.documentId, access.document_id);
      assert.equal((await ingressPool.query('SELECT scan_status FROM scanned_documents WHERE document_id=$1',
        [access.document_id])).rows[0].scan_status, 'PENDING');
      assert.equal((await workerPool.query('SELECT count(*)::integer AS count FROM document_outbox')).rows[0].count, 1);
      const delivered = await deliverNext(workerPool, ({ operation, document }) => {
        assert.equal(operation, 'delete');
        assert.equal(document.document_id, access.document_id);
        return { status: true, key: access.document_id };
      });
      assert.equal(delivered.state, 'delivered');
      await assert.rejects(ingressPool.query('SELECT * FROM document_outbox LIMIT 0'), /permission denied/);
      const diagnosticPool = new pg.Pool({ ...adminConnection, user: 'worker-pilot',
        password: () => token(workerId), database: 'documents' });
      const diagnostic = createDatabaseDiagnostic({ openPool: async () => diagnosticPool });
      assert.deepEqual(await diagnostic(), { status: 200,
        jsonBody: { database: 'ready', role: 'worker-pilot', documents: 1 } });
    } finally { await Promise.all([workerPool.end(), ingressPool.end()]); }
    const wrongIdentity = client('worker-pilot', await token(randomUUID()));
    await assert.rejects(wrongIdentity.connect());
    wrongIdentity.connection?.stream?.destroy();
    const wrongRole = client('ingress-pilot', await token(workerId));
    await assert.rejects(wrongRole.connect());
    wrongRole.connection?.stream?.destroy();
    const storage = `${group}/providers/Microsoft.Storage/storageAccounts/pgprincipalhost`;
    const storageRouter = { account: () => ({ resourceId: storage }),
      blobHandler: () => (_req, res) => res.end(), queueHandler: () => (_req, res) => res.end(),
      tableHandler: () => (_req, res) => res.end() };
    const identityService = { trust: { jwks: { keys: [jwk] }, tenantId: tenant, issuer },
      bind: () => ({ identityHeader: 'test-header', handler: (_req, res) => res.end(), revoke() {} }) };
    const prepare = createNativeFunctionsPlatform({ identityService, storageRouter: () => storageRouter,
      store, postgresBackend: () => ({ ...delegated, mapDatabase: (_, database) => database,
        resolvePrincipal: createLocalPostgresPrincipalResolver(backend) }) });
    const subscriptionId = group.split('/')[2], resourceGroupName = group.split('/')[4];
    store.putResourceGroup(subscriptionId, resourceGroupName, { location: 'westus2' });
    const putWeb = (typePath, body) => store.putResource({ subscriptionId, resourceGroupName,
      providerNamespace: 'Microsoft.Web', typePath, body, apiVersion: '2024-11-01',
      capability: { primaryModes: ['control-plane'] } }).resource;
    const plan = putWeb('serverfarms/native-test', { location: 'westus2', kind: 'elastic',
      sku: { name: 'EP1' }, properties: { reserved: true } });
    const workerResource = putWeb('sites/pg-role-worker', { location: 'westus2', kind: 'functionapp,linux,container',
      properties: { serverFarmId: plan.id, siteConfig: { appSettings: [
        { name: 'AzureWebJobsStorage__credential', value: 'managedidentity' },
        { name: 'AzureWebJobsStorage__accountName', value: 'pgprincipalhost' },
        { name: 'DB_HOST', value: host },
        { name: 'DB_PORT', value: '5432' },
      ] } } });
    for (const resource of [plan, workerResource]) {
      resource.properties.provisioningState = 'Succeeded';
      store.resources.get(resource.id.toLowerCase()).properties.provisioningState = 'Succeeded';
    }
    const platform = await prepare({ resource: workerResource, signal: new AbortController().signal, directory });
    try {
      const mapping = platform.extraHosts.find(item => item.startsWith(`${host}:`));
      assert.ok(mapping);
      const gatewayAddress = mapping.split(':')[1];
      platform.bindSource(gatewayAddress);
      const egressIp = workerResource.properties.outboundIpAddresses;
      put(`${serverId}/firewallrules/native-source`, 'Microsoft.DBforPostgreSQL/flexibleServers/firewallRules',
        { startIpAddress: egressIp, endIpAddress: egressIp });
      const native = new pg.Client({ host: gatewayAddress, port: Number(platform.env.DB_PORT),
        database: 'documents', user: 'worker-pilot', password: await token(workerId),
        ssl: { ca: await readFile(join(directory, 'platform-ca.pem')), rejectUnauthorized: true,
          servername: host }, connectionTimeoutMillis: 4000 });
      await native.connect();
      assert.equal((await native.query('SELECT current_user AS role')).rows[0].role, 'worker-pilot');
      await native.query('SELECT * FROM document_outbox LIMIT 0');
      await native.end();
    } finally { await platform.dispose(); store.resources.delete(`${serverId}/firewallrules/native-source`); }
    store.resources.delete(`${serverId}/firewallrules/source`);
    const denied = client('worker-pilot', await token(workerId));
    await assert.rejects(denied.connect());
    denied.connection?.stream?.destroy();
    const appId = `${group}/providers/microsoft.app/containerapps/pg-ingress`;
    const envId = `${group}/providers/microsoft.app/managedenvironments/pg-apps`;
    const netId = `${group}/providers/microsoft.network/virtualnetworks/pg-apps`;
    const natId = `${group}/providers/microsoft.network/natgateways/pg-egress`;
    const ipId = `${group}/providers/microsoft.network/publicipaddresses/pg-egress`;
    const graph = (id, type, properties, extra = {}) => store.resources.set(id, {
      id, type, name: id.split('/').at(-1), location: 'westus2',
      properties: { provisioningState: 'Succeeded', ...properties }, ...extra,
    });
    graph(ipId, 'Microsoft.Network/publicIPAddresses', {
      publicIPAllocationMethod: 'Static', ipAddress: '203.0.113.10',
    }, { sku: { name: 'Standard' } });
    graph(natId, 'Microsoft.Network/natGateways', { publicIpAddresses: [{ id: ipId }] },
      { sku: { name: 'Standard' } });
    const subnet = { name: 'apps', properties: { natGateway: { id: natId } } };
    graph(netId, 'Microsoft.Network/virtualNetworks', { subnets: [subnet] });
    graph(envId, 'Microsoft.App/managedEnvironments', {
      workloadProfiles: [{ name: 'Consumption', workloadProfileType: 'Consumption' }],
      vnetConfiguration: { infrastructureSubnetId: `${netId}/subnets/apps` },
    });
    graph(appId, 'Microsoft.App/containerApps', { environmentId: envId,
      template: { containers: [{ env: [{ name: 'DB_HOST', value: host }] }] } });
    put(`${serverId}/firewallrules/nat`, 'Microsoft.DBforPostgreSQL/flexibleServers/firewallRules',
      { startIpAddress: '203.0.113.10', endIpAddress: '203.0.113.10' });
    const prepareApp = createNativeContainerAppPlatform({ identityService,
      storageRouter: () => storageRouter, store,
      postgresBackend: () => ({ ...delegated, mapDatabase: (_, database) => database,
        resolvePrincipal: createLocalPostgresPrincipalResolver(backend) }) });
    const appPlatform = await prepareApp({ resource: store.resources.get(appId),
      signal: new AbortController().signal, directory, gateway: '127.0.0.1' });
    try {
      const ca = await readFile(join(directory, 'container-pg-ingress-ca.pem'));
      async function probe(allowed) {
        const connection = new pg.Client({ host: '127.0.0.1', port: Number(appPlatform.env.DB_PORT),
          user: 'ingress-pilot', password: await token(ingressId), database: 'documents',
          ssl: { ca, rejectUnauthorized: true, servername: host }, connectionTimeoutMillis: 4000 });
        try {
          if (allowed) {
            await connection.connect();
            assert.equal((await connection.query('SELECT current_user AS role')).rows[0].role, 'ingress-pilot');
          } else await assert.rejects(connection.connect());
        } finally { connection.connection?.stream?.destroy(); await connection.end().catch(() => {}); }
      }
      await probe(false); // No source binding exists yet.
      appPlatform.bindSource('127.0.0.1');
      await probe(true);
      delete subnet.properties.natGateway;
      await probe(false);
      subnet.properties.natGateway = { id: natId };
      store.resources.get(ipId).properties.ipAddress = '203.0.113.11';
      await probe(false);
      store.resources.get(ipId).properties.ipAddress = '203.0.113.10';
      await probe(true);
    } finally { await appPlatform.dispose(); }

    // A small native SQL client exercises Docker inspection and binding. It is
    // separate from the full document application and does not claim its flow.
    const probeTag = `ghcr.io/haawklabs/globalstack/egress-probe:${randomBytes(5).toString('hex')}`;
    let nativeApp;
    try {
      const base = (await exec('docker', ['image', 'inspect', 'ghcr.io/haawklabs/globalstack/document-ingress:local',
        '--format', '{{.Id}}'])).stdout.trim();
      await exec('docker', ['tag', base, `${probeTag}-base`]);
      await writeFile(join(directory, 'Dockerfile'), `FROM ${probeTag}-base\nCOPY --chown=node:node probe.mjs /app/probe.mjs\nCMD ["node", "probe.mjs"]\n`);
      await writeFile(join(directory, 'probe.mjs'), `
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import pg from 'pg';
createServer(async (req, res) => {
  if (req.url === '/health') { res.end('ready'); return; }
  const client = new pg.Client({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT),
    user: 'ingress-pilot', database: 'documents', password: process.env.PROBE_TOKEN,
    ssl: { ca: await readFile(process.env.PGSSLROOTCERT), rejectUnauthorized: true }, connectionTimeoutMillis: 3000 });
  try { await client.connect(); const result = await client.query('SELECT current_user AS role');
    res.end(JSON.stringify(result.rows[0])); }
  catch { res.writeHead(503); res.end('denied'); }
  finally { client.connection?.stream?.destroy(); await client.end().catch(() => {}); }
}).listen(8080, '0.0.0.0');
`);
      await writeFile(join(directory, '.dockerignore'), '*\n!Dockerfile\n!probe.mjs\n');
      await exec('docker', ['build', '--pull=false', '-t', probeTag, directory], { timeout: 30000 });
      const digest = (await exec('docker', ['image', 'inspect', probeTag, '--format', '{{.Id}}'])).stdout.trim();
      const app = store.resources.get(appId);
      app.properties.configuration = { activeRevisionsMode: 'Single', ingress: { targetPort: 8080 } };
      app.properties.template = { scale: { minReplicas: 1, maxReplicas: 1 }, containers: [{ image: probeTag,
        resources: { cpu: 0.5, memory: '0.5Gi' },
        probes: [{ type: 'Readiness', httpGet: { path: '/health', port: 8080 } }],
        env: [{ name: 'DB_HOST', value: host }, { name: 'PROBE_TOKEN', value: await token(ingressId) }],
      }] };
      const provision = createDockerContainerAppProvisioner({ images: new Map([[probeTag, digest]]),
        directory, preparePlatform: prepareApp });
      nativeApp = await provision({ resource: app, signal: new AbortController().signal });
      async function nativeProbe(status) {
        const result = await fetch(`${nativeApp.origin}/query`, { signal: AbortSignal.timeout(5000) });
        assert.equal(result.status, status);
        if (status === 200) assert.equal((await result.json()).role, 'ingress-pilot');
        else await result.body.cancel();
      }
      await nativeProbe(200);
      delete subnet.properties.natGateway;
      await nativeProbe(503);
      subnet.properties.natGateway = { id: natId };
      await nativeProbe(200);
    } finally {
      await nativeApp?.dispose();
      await exec('docker', ['image', 'rm', probeTag, `${probeTag}-base`]).catch(() => {});
    }

  });
