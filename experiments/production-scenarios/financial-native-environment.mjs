import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import pg from 'pg';
import { createLocalJWKSet } from 'jose';
import { ResourceStore } from '../../packages/core/src/resource-store.mjs';
import { createArmServer } from '../../packages/azure-control-plane/src/server.mjs';
import { createEmulatorRuntime } from '../../packages/azure-data-plane/src/emulator-runtime.mjs';
import { createManagedIdentityService } from '../../packages/azure-data-plane/src/managed-identity-service.mjs';
import { createDockerContainerAppProvisioner } from '../../packages/azure-data-plane/src/docker-container-app-provisioner.mjs';
import { createNativeContainerAppPlatform } from '../../packages/azure-data-plane/src/native-container-app-platform.mjs';
import { createCosmosItemHandler } from '../../packages/azure-data-plane/src/cosmos-item-router.mjs';
import { createCosmosItemStore } from '../../packages/azure-data-plane/src/cosmos-item-store.mjs';
import { createPolicyRuntime } from '../../packages/azure-data-plane/src/apim-policy.mjs';
import { createApiManagementRouterServer } from '../../packages/azure-data-plane/src/api-management-router.mjs';
import { createEdgeRouterServer } from '../../packages/azure-data-plane/src/edge-router.mjs';
import { createFlowRecorder } from '../../packages/azure-data-plane/src/flow-recorder.mjs';
import { createPortalServer } from '../../packages/azure-data-plane/src/portal-router.mjs';

// The scenarios keep the development-host disk floor.
process.env.GLOBALSTACK_MIN_FREE_DISK_GIB ??= '40';

const listen = server => new Promise((done, fail) => { server.once('error', fail); server.listen(0, '127.0.0.1', () => done(server.address().port)); });

// Local GlobalStack stack for the financial scenario. The compiled template and app image are the
// same as on Azure; only transport (ports, CA, mirrored signing keys) is adapted here.
// callerTrust: { tenantId, jwks } for the test tenant's API tokens (mirrored as Entra keys).
export async function createFinancialNativeEnvironment({ tenantId, subscriptionId = '00000000-0000-0000-0000-000000000000', directory, images,
  callerTrust, modelsUrl, observe = () => {} }) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const store = new ResourceStore();
  const identity = await createManagedIdentityService({ store, tenantId, subscriptionIds: [subscriptionId], tokenLifetimeSeconds: 900,
    audiences: ['https://storage.azure.com', 'https://storage.azure.com/', 'https://search.azure.com', 'https://search.azure.com/',
      'https://cognitiveservices.azure.com', 'https://cognitiveservices.azure.com/', 'https://cosmos.azure.com', 'https://cosmos.azure.com/'] });
  const servers = [], ports = {}, flow = createFlowRecorder();
  let runtime, database, pool;
  const fqdnPorts = () => new Map([...store.resources.values()].filter(item => item.type?.toLowerCase() === 'microsoft.app/containerapps')
    .map(item => [String(item.properties?.configuration?.ingress?.fqdn ?? '').toLowerCase(), ports.containerApps]));
  const dispose = async () => {
    const failures = [];
    try { await runtime?.dispose(); } catch (error) { failures.push(error); }
    try { identity.dispose(); } catch (error) { failures.push(error); }
    for (const server of servers) if (server.listening) { server.closeAllConnections(); await new Promise(done => server.close(done)); }
    try { await pool?.end(); } catch (error) { failures.push(error); }
    if (database) try { execFileSync('docker', ['rm', '-f', database], { stdio: 'ignore', timeout: 30000 }); } catch (error) { failures.push(error); }
    if (failures.length) throw new AggregateError(failures, 'Financial native environment cleanup incomplete');
  };
  try {
    observe({ surface: 'native-setup', stage: 'cosmos-backend' });
    database = `gs-financial-cosmos-${randomBytes(4).toString('hex')}`;
    const password = randomBytes(24).toString('hex');
    execFileSync('docker', ['run', '-d', '--rm', '--name', database, '--label', 'globalstack.experiment=financial', '--memory', '512m',
      '--tmpfs', '/var/lib/postgresql/data:rw,size=268435456', '-p', '127.0.0.1::5432', '-e', 'POSTGRES_PASSWORD', '-e', 'POSTGRES_USER=cosmos',
      '-e', 'POSTGRES_DB=cosmos', 'postgres:16-alpine'], { env: { ...process.env, POSTGRES_PASSWORD: password }, stdio: 'ignore', timeout: 60000 });
    const port = Number(JSON.parse(execFileSync('docker', ['inspect', database], { encoding: 'utf8' }))[0].NetworkSettings.Ports['5432/tcp'][0].HostPort);
    pool = new pg.Pool({ host: '127.0.0.1', port, user: 'cosmos', password, database: 'cosmos', max: 8 });
    const itemStore = createCosmosItemStore({ pool });
    for (let attempt = 0; ; attempt++) {
      try { await itemStore.initialize(); break; } catch (error) { if (attempt > 60) throw error; await new Promise(done => setTimeout(done, 500)); }
    }
    const cosmosHandler = createCosmosItemHandler({ resourceStore: store, itemStore, trusts: [identity.trust] });
    const callerKeys = createLocalJWKSet(callerTrust.jwks);
    const platform = createNativeContainerAppPlatform({ identityService: identity, store,
      storageRouter: () => runtime.storageRouter, searchRouter: () => runtime.searchRouter,
      blobEndpoints: ['BLOB_ENDPOINT'], searchEndpoints: ['SEARCH_ENDPOINT'],
      serviceEndpoints: [
        { setting: 'OPENAI_ENDPOINT', surface: 'openai', hostPattern: /^[a-z0-9-]+\.openai\.azure\.com$/, handler: () => runtime.cognitiveServicesRouter.handler() },
        { setting: 'CONTENT_SAFETY_ENDPOINT', surface: 'content-safety', hostPattern: /^[a-z0-9-]+\.cognitiveservices\.azure\.com$/, handler: () => runtime.cognitiveServicesRouter.handler() },
        { setting: 'COSMOS_ENDPOINT', surface: 'cosmos', hostPattern: /^[a-z0-9-]+\.documents\.azure\.com$/, handler: () => cosmosHandler },
      ],
      entraJwks: { tenantId, keys: callerTrust.jwks.keys }, flow, observe });
    runtime = createEmulatorRuntime({ store, flow, localModelsUrl: modelsUrl, storageTokenTrusts: [identity.trust], searchTokenTrusts: [identity.trust],
      cognitiveTokenTrusts: [identity.trust], containerAppTokenTrusts: [identity.trust],
      apiManagementOptions: {
        policyRuntime: createPolicyRuntime({ resolveKeys: async url => {
          assert.equal(url, `https://login.microsoftonline.com/${tenantId}/v2.0/.well-known/openid-configuration`, 'Unexpected OpenID configuration URL');
          return { keys: callerKeys };
        } }),
        resolveBackend: target => fqdnPorts().has(target.hostname.toLowerCase())
          ? new URL(`http://127.0.0.1:${ports.containerApps}${target.pathname}${target.search}`) : null,
      },
      resolveEdgeOrigin: ({ hostName }) => /\.azure-api\.net$/i.test(hostName) ? { protocol: 'http', hostname: '127.0.0.1', port: ports.apim } : null,
      nativeContainerAppProvisioner: input => createDockerContainerAppProvisioner({ images, directory: resolve(directory, 'container-apps.private'),
        preparePlatform: platform })(input) });
    const arm = createArmServer({ store, onResourcePut: runtime.syncResource, onResourceDelete: runtime.unsyncResource, searchRouter: runtime.searchRouter });
    const apim = createApiManagementRouterServer(runtime.apiManagementRouter);
    const edge = createEdgeRouterServer(runtime.edgeRouter);
    const containerApps = createServer(runtime.containerAppRouter.handler());
    containerApps.on('upgrade', runtime.containerAppRouter.upgradeHandler());
    const portal = createPortalServer({ store, activityLogStore: runtime.activityLogStore, flow });
    for (const [name, server] of Object.entries({ arm, apim, edge, containerApps, portal })) { servers.push(server); ports[name] = await listen(server); }
    observe({ surface: 'native-setup', stage: 'ready', ports });
    return { store, runtime, identity, ports, flow, cosmosPool: pool, dispose };
  } catch (error) {
    try { await dispose(); } catch (cleanup) { throw new AggregateError([error, cleanup], 'Financial environment setup failed'); }
    throw error;
  }
}
