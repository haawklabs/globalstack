import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createLocalJWKSet } from 'jose';
import { ResourceStore } from '../../packages/core/src/resource-store.mjs';
import { createArmServer } from '../../packages/azure-control-plane/src/server.mjs';
import { createEmulatorRuntime } from '../../packages/azure-data-plane/src/emulator-runtime.mjs';
import { tagNetworkOrigin } from '../../packages/azure-data-plane/src/private-link-access.mjs';
import { createManagedIdentityService } from '../../packages/azure-data-plane/src/managed-identity-service.mjs';
import { createDockerContainerAppProvisioner } from '../../packages/azure-data-plane/src/docker-container-app-provisioner.mjs';
import { createNativeContainerAppPlatform } from '../../packages/azure-data-plane/src/native-container-app-platform.mjs';
import { createPolicyRuntime } from '../../packages/azure-data-plane/src/apim-policy.mjs';
import { createApiManagementRouterServer } from '../../packages/azure-data-plane/src/api-management-router.mjs';
import { createFlowRecorder } from '../../packages/azure-data-plane/src/flow-recorder.mjs';
import { createPortalServer } from '../../packages/azure-data-plane/src/portal-router.mjs';

// The scenarios keep the development-host disk floor.
process.env.GLOBALSTACK_MIN_FREE_DISK_GIB ??= '40';

const listen = server => new Promise((done, fail) => { server.once('error', fail); server.listen(0, '127.0.0.1', () => done(server.address().port)); });

// Local GlobalStack stack for the AI gateway scenario. The compiled template and stub image are the same as on
// Azure; only transport (ports, mirrored signing keys) is adapted. Redis, Application Insights, the APIM AI
// policies and MCP exposure come from the emulator runtime; where it lacks them the checks fail and say so.
// callerTrust: { tenantId, jwks } for the test tenant's team tokens (mirrored as Entra keys).
export async function createGatewayNativeEnvironment({ tenantId, subscriptionId = '00000000-0000-0000-0000-000000000000', directory, images, callerTrust, modelsUrl, observe = () => {} }) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const store = new ResourceStore();
  const identity = await createManagedIdentityService({ store, tenantId, subscriptionIds: [subscriptionId], tokenLifetimeSeconds: 900,
    audiences: ['https://cognitiveservices.azure.com', 'https://cognitiveservices.azure.com/', 'https://storage.azure.com', 'https://storage.azure.com/'] });
  const servers = [], ports = {}, flow = createFlowRecorder();
  let runtime;
  const containerAppHosts = () => new Set([...store.resources.values()].filter(item => item.type?.toLowerCase() === 'microsoft.app/containerapps')
    .map(item => String(item.properties?.configuration?.ingress?.fqdn ?? '').toLowerCase()));
  const dispose = async () => {
    const failures = [];
    try { await runtime?.dispose(); } catch (error) { failures.push(error); }
    try { identity.dispose(); } catch (error) { failures.push(error); }
    for (const server of servers) if (server.listening) { server.closeAllConnections(); await new Promise(done => server.close(done)); }
    if (failures.length) throw new AggregateError(failures, 'Gateway native environment cleanup incomplete');
  };
  try {
    const callerKeys = createLocalJWKSet(callerTrust.jwks);
    // Stubs verify the gateway's managed-identity token, so the mirrored key set carries the local identity keys too.
    const platform = createNativeContainerAppPlatform({ identityService: identity, store, storageRouter: () => runtime.storageRouter, searchRouter: () => runtime.searchRouter,
      blobEndpoints: [], searchEndpoints: [], serviceEndpoints: [],
      entraJwks: { tenantId, keys: [...callerTrust.jwks.keys, ...identity.trust.jwks.keys.map(key => ({ ...key, kid: key.kid ?? 'globalstack-identity' }))] }, flow, observe });
    runtime = createEmulatorRuntime({ store, flow, localModelsUrl: modelsUrl, cognitiveTokenTrusts: [identity.trust], containerAppTokenTrusts: [identity.trust],
      apiManagementOptions: {
        policyRuntime: createPolicyRuntime({ resolveKeys: async url => {
          assert.equal(url, `https://login.microsoftonline.com/${tenantId}/v2.0/.well-known/openid-configuration`, 'Unexpected OpenID configuration URL');
          return { keys: callerKeys };
        } }),
        resolveBackend: target => {
          const host = target.hostname.toLowerCase();
          // The gateway's own egress: requests leave from API Management's network (its VNet when injected).
          const port = containerAppHosts().has(host) ? ports.gatewayToContainerApps : /\.(openai|cognitiveservices)\.azure\.com$/.test(host) ? ports.gatewayToCognitive : null;
          return port ? new URL(`http://127.0.0.1:${port}${target.pathname}${target.search}`) : null;
        },
        // Policy calls (Content Safety, cache embeddings) reach CPU-served local models, which can swap models first.
        policyCallTimeoutMs: 180000,
        // APIM calls models, Content Safety and stubs with its system-assigned identity, issued by the local broker.
        managedIdentityToken: async ({ resource, serviceName }) => {
          const service = [...store.resources.values()].find(item => item.type?.toLowerCase() === 'microsoft.apimanagement/service' && item.name.toLowerCase() === String(serviceName).toLowerCase());
          return identity.issueSystemAssigned(service.id, resource);
        },
      },
      nativeContainerAppProvisioner: input => createDockerContainerAppProvisioner({ images, directory: resolve(directory, 'container-apps.private'), preparePlatform: platform })(input) });
    const arm = createArmServer({ store, onResourcePut: runtime.syncResource, onResourceDelete: runtime.unsyncResource, searchRouter: runtime.searchRouter });
    const apim = createApiManagementRouterServer(runtime.apiManagementRouter);
    const containerApps = createServer(runtime.containerAppRouter.handler());
    const cognitive = createServer(runtime.cognitiveServicesRouter.handler());
    const portal = createPortalServer({ store, activityLogStore: runtime.activityLogStore, flow });
    // Listeners for traffic that originates inside Azure: the gateway's egress, and an operator console in the
    // Container Apps environment (stub control). Plain listeners above stand for the public internet.
    const resourceOfType = type => () => [...store.resources.values()].find(item => item.type?.toLowerCase() === type)?.id ?? null;
    const from = (origin, handler) => createServer((req, res) => handler(tagNetworkOrigin(req, origin()), res));
    const gatewayToContainerApps = from(resourceOfType('microsoft.apimanagement/service'), runtime.containerAppRouter.handler());
    const gatewayToCognitive = from(resourceOfType('microsoft.apimanagement/service'), runtime.cognitiveServicesRouter.handler());
    const environmentConsole = from(resourceOfType('microsoft.app/managedenvironments'), runtime.containerAppRouter.handler());
    for (const [name, server] of Object.entries({ arm, apim, containerApps, cognitive, portal, gatewayToContainerApps, gatewayToCognitive, environmentConsole })) {
      servers.push(server); ports[name] = await listen(server);
    }
    observe({ surface: 'native-setup', stage: 'ready', ports });
    return { store, runtime, identity, ports, flow, dispose,
      logQuery: ({ query, appId, workspaceId }) => appId ? runtime.appInsightsStore.queryApp({ appId, query }) : runtime.appInsightsStore.queryWorkspace({ workspaceId, query }) };
  } catch (error) {
    try { await dispose(); } catch (cleanup) { throw new AggregateError([error, cleanup], 'Gateway environment setup failed'); }
    throw error;
  }
}
