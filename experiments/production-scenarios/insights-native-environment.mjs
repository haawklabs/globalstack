import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer, request } from 'node:http';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import pg from 'pg';
import { ResourceStore } from '../../packages/core/src/resource-store.mjs';
import { createArmServer } from '../../packages/azure-control-plane/src/server.mjs';
import { createEmulatorRuntime } from '../../packages/azure-data-plane/src/emulator-runtime.mjs';
import { createManagedIdentityService } from '../../packages/azure-data-plane/src/managed-identity-service.mjs';
import { createDockerFunctionsProvisioner } from '../../packages/azure-data-plane/src/docker-functions-provisioner.mjs';
import { createNativeFunctionsPlatform } from '../../packages/azure-data-plane/src/native-functions-platform.mjs';
import { createDockerContainerAppProvisioner } from '../../packages/azure-data-plane/src/docker-container-app-provisioner.mjs';
import { createNativeContainerAppPlatform } from '../../packages/azure-data-plane/src/native-container-app-platform.mjs';
import { createFlowRecorder } from '../../packages/azure-data-plane/src/flow-recorder.mjs';
import { createPortalServer } from '../../packages/azure-data-plane/src/portal-router.mjs';
import { installLocalPostgresPrincipalCatalog, createLocalPostgresAdministrator,
  createLocalPostgresPrincipalResolver } from '../../packages/azure-data-plane/src/local-postgres-principals.mjs';
import { createAppInsightsHandler } from '../../packages/azure-data-plane/src/app-insights-router.mjs';
import { startPresidioAnalyzer } from '../../packages/azure-data-plane/src/language-pii.mjs';
import { applyExtensionAllowlist, parseAzureExtensions } from '../../packages/azure-data-plane/src/postgres-extension-allowlist.mjs';
import { tagNetworkOrigin } from '../../packages/azure-data-plane/src/private-link-access.mjs';
import { createPostgresArmConnectionResolver } from '../../packages/azure-data-plane/src/postgres-arm-connection.mjs';

// The scenarios keep the development-host disk floor.
process.env.GLOBALSTACK_MIN_FREE_DISK_GIB ??= '40';

const listen = server => new Promise((done, fail) => { server.once('error', fail); server.listen(0, '127.0.0.1', () => done(server.address().port)); });
// pgvector is required by the schema; the plain postgres image the other scenarios use lacks it.
export const pgvectorImage = process.env.INSIGHTS_PGVECTOR_IMAGE ?? 'pgvector/pgvector:0.8.7-pg16@sha256:484e838076e04939d27d3e176e91c86eea96236126023be8d3059761122e579f';

// Local GlobalStack stack for the insights scenario. The compiled templates and images are the same as on
// Azure; only transport (ports, mirrored signing keys, local database principals) is adapted here.
// Language PII is served by a local Presidio analyzer; telemetry lands in the runtime's Application Insights store.
export async function createInsightsNativeEnvironment({ tenantId, subscriptionId = '00000000-0000-0000-0000-000000000000', directory, images, callerTrust,
  modelsUrl, observe = () => {} }) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const store = new ResourceStore();
  const identity = await createManagedIdentityService({ store, tenantId, subscriptionIds: [subscriptionId], tokenLifetimeSeconds: 900,
    audiences: ['https://storage.azure.com', 'https://storage.azure.com/', 'https://cognitiveservices.azure.com', 'https://cognitiveservices.azure.com/',
      'https://ossrdbms-aad.database.windows.net', 'https://monitor.azure.com', 'https://monitor.azure.com/'] });
  const flow = createFlowRecorder({ limit: 5000 });
  const servers = [], ports = {};
  let runtime, databaseContainer, backend, delegated, presidio;
  const postgresBackend = () => ({ ...delegated, mapDatabase: (_, name) => name, resolvePrincipal: createLocalPostgresPrincipalResolver(backend) });
  const dispose = async () => {
    const failures = [];
    try { await runtime?.dispose(); } catch (error) { failures.push(error); }
    try { identity.dispose(); } catch (error) { failures.push(error); }
    for (const server of servers) if (server.listening) { server.closeAllConnections(); await new Promise(done => server.close(done)); }
    presidio?.stop();
    if (databaseContainer) try { execFileSync('docker', ['rm', '-f', databaseContainer], { stdio: 'ignore', timeout: 30000 }); } catch (error) { failures.push(error); }
    if (failures.length) throw new AggregateError(failures, 'Insights native environment cleanup incomplete');
  };
  try {
    observe({ surface: 'native-setup', stage: 'language-pii' });
    presidio = await startPresidioAnalyzer({ label: 'globalstack.experiment=insights-pii' });
    process.env.GLOBALSTACK_LANGUAGE_PII_URL = presidio.url;
    const appInsightsHandler = () => createAppInsightsHandler({ store: runtime.appInsightsStore });
    const cognitive = () => runtime.cognitiveServicesRouter.handler();
    const serviceEndpoints = [
      { setting: 'OPENAI_ENDPOINT', surface: 'openai', hostPattern: /^[a-z0-9-]+\.openai\.azure\.com$/, handler: cognitive },
      { setting: 'LANGUAGE_ENDPOINT', surface: 'language', hostPattern: /^[a-z0-9-]+\.cognitiveservices\.azure\.com$/, handler: cognitive },
    ];
    const appPlatform = createNativeContainerAppPlatform({ identityService: identity, store, storageRouter: () => runtime.storageRouter, searchRouter: () => runtime.searchRouter,
      blobEndpoints: ['BLOB_ENDPOINT'], serviceEndpoints, postgresBackend, entraJwks: { tenantId, keys: callerTrust.jwks.keys }, appInsightsHandler, flow, observe });
    const functionsPlatform = createNativeFunctionsPlatform({ identityService: identity, store, storageRouter: () => runtime.storageRouter, searchRouter: () => runtime.searchRouter,
      containerAppRouter: () => runtime.containerAppRouter, blobEndpoints: ['BLOB_ENDPOINT'], serviceEndpoints, postgresBackend, appInsightsHandler, flow, observe });
    runtime = createEmulatorRuntime({ store, flow, localModelsUrl: modelsUrl, storageTokenTrusts: [identity.trust, callerTrust.storageTrust].filter(Boolean),
      cognitiveTokenTrusts: [identity.trust], containerAppTokenTrusts: [identity.trust], language: { analyzerUrl: presidio.url },
      nativeFunctionsProvisioner: input => createDockerFunctionsProvisioner({ images, directory: resolve(directory, 'workers.private'), preparePlatform: functionsPlatform })(input),
      nativeContainerAppProvisioner: input => createDockerContainerAppProvisioner({ images, directory: resolve(directory, 'container-apps.private'), preparePlatform: appPlatform })(input) });
    const arm = createArmServer({ store, onResourcePut: runtime.syncResource, onResourceDelete: runtime.unsyncResource, functionsRouter: runtime.functionsRouter });
    // Plain listeners stand for the public internet; blobInside is an operator console inside the Container Apps
    // environment, the way the harness reaches private landing storage.
    const blob = createServer(runtime.storageRouter.blobHandler());
    const containerApps = createServer(runtime.containerAppRouter.handler());
    const cognitivePublic = createServer(runtime.cognitiveServicesRouter.handler());
    const environmentId = () => [...store.resources.values()].find(item => item.type?.toLowerCase() === 'microsoft.app/managedenvironments')?.id ?? null;
    const blobInside = createServer((req, res) => runtime.storageRouter.blobHandler()(tagNetworkOrigin(req, environmentId()), res));
    const portal = createPortalServer({ store, activityLogStore: runtime.activityLogStore, flow });
    for (const [name, server] of Object.entries({ arm, blob, blobInside, containerApps, cognitive: cognitivePublic, portal })) { servers.push(server); ports[name] = await listen(server); }

    observe({ surface: 'native-setup', stage: 'database' });
    databaseContainer = `gs-insights-db-${randomBytes(4).toString('hex')}`;
    const password = randomBytes(24).toString('hex');
    execFileSync('docker', ['run', '-d', '--rm', '--name', databaseContainer, '--label', 'globalstack.experiment=insights', '--memory', '768m',
      '--tmpfs', '/var/lib/postgresql/data:rw,size=536870912', '-p', '127.0.0.1::5432', '-e', 'POSTGRES_PASSWORD', '-e', 'POSTGRES_USER=pilot', '-e', 'POSTGRES_DB=insights', pgvectorImage],
    { env: { ...process.env, POSTGRES_PASSWORD: password }, stdio: 'ignore', timeout: 120000 });
    const info = JSON.parse(execFileSync('docker', ['inspect', databaseContainer], { encoding: 'utf8' }))[0];
    backend = { host: '127.0.0.1', port: Number(info.NetworkSettings.Ports['5432/tcp'][0].HostPort), user: 'pilot', password };
    for (let attempt = 0; ; attempt++) {
      const client = new pg.Client({ ...backend, database: 'insights', connectionTimeoutMillis: 2000 });
      try { await client.connect(); await client.query('SELECT 1'); break; } catch (error) { if (attempt > 120) throw error; await new Promise(done => setTimeout(done, 500)); }
      finally { await client.end().catch(() => {}); }
    }
    runtime.relationalBackends.postgresEndpoint = { protocol: 'postgres:', ...backend, database: 'postgres' };
    await installLocalPostgresPrincipalCatalog(backend);
    delegated = await createLocalPostgresAdministrator(backend, { user: 'pilot-admin', password: randomBytes(24).toString('hex'), database: 'insights' });
    observe({ surface: 'native-setup', stage: 'ready', ports });
    // An internet client's view of the private data planes: Blob and Language over their public endpoints with a valid
    // caller token, and PostgreSQL admission for a public connection from the server's own Entra administrator, so only
    // the network can refuse it.
    const publicProbe = async ({ storageToken, blobHost, languageHost, postgresHost, administratorId }) => {
      const status = (port, host, path, method, headers = {}, body) => new Promise(resolve => {
        const req = request({ host: '127.0.0.1', port, path, method, headers: { host, ...headers } }, res => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
        req.on('error', () => resolve(0)); req.end(body);
      });
      const storage = await status(ports.blob, blobHost, '/landing/public-probe.json', 'GET', { authorization: `Bearer ${storageToken}`, 'x-ms-version': '2023-11-03' });
      const language = await status(ports.cognitive, languageHost, '/language/:analyze-text?api-version=2024-11-01', 'POST', { 'content-type': 'application/json' },
        JSON.stringify({ kind: 'PiiEntityRecognition', analysisInput: { documents: [{ id: '1', language: 'en', text: 'public probe' }] } }));
      const administrator = [...store.resources.values()].find(item => item.type?.toLowerCase() === 'microsoft.dbforpostgresql/flexibleservers/administrators'
        && item.id.toLowerCase().endsWith(`/administrators/${String(administratorId).toLowerCase()}`));
      let postgres, reason = null;
      try {
        await createPostgresArmConnectionResolver({ store, backend: delegated, serverHost: postgresHost, resolveSource: source => source })({ user: administrator?.properties?.principalName,
          database: 'postgres', serverName: postgresHost, sourceIp: '203.0.113.10', principalId: administratorId, tenantId });
        postgres = 'admitted';
      } catch (error) { reason = error.message.split('\n')[0]; postgres = /public network access is disabled/.test(error.message) ? 'refused' : 'error'; }
      return { storage, language, postgres, postgresReason: reason };
    };
    return { store, runtime, identity, ports, flow, dispose, backend, delegated, publicProbe,
      // The operator's view of the database, for bootstrap and faults GlobalStack cannot yet drive through a job.
      adminPool: database => new pg.Pool({ ...delegated, database, max: 1 }),
      // Azure lets azure_pg_admin create extensions listed in azure.extensions; the local delegated administrator is not
      // a superuser, so the backend superuser enforces the same list and installs the allowed extensions.
      async applyAzureExtensions(value, database = 'insights') {
        const client = new pg.Client({ ...backend, database });
        await client.connect();
        try {
          const names = await applyExtensionAllowlist(client, value);
          for (const name of names) await client.query(`CREATE EXTENSION IF NOT EXISTS "${name}"`);
          return names;
        } finally { await client.end(); }
      },
      parseAzureExtensions };
  } catch (error) {
    try { await dispose(); } catch (cleanup) { throw new AggregateError([error, cleanup], 'Insights environment setup failed'); }
    throw error;
  }
}
