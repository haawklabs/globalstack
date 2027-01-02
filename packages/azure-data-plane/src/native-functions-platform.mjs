import { isNativeFunction } from './native-functions-lifecycle.mjs';
import { checkBridgePolicy } from './bridge-policy.mjs';
import { internalBridgeArgs, workloadOwnerArgs } from './workload-owner.mjs';
import { hostKeyVaultSetting, resolveNativeKeyVaultEndpoints, keyVaultHostMasterKeys } from './native-key-vault-endpoints.mjs';
import { createFunctionsEgressResolver } from './functions-egress.mjs';
import { isIP } from 'node:net';
import { resolveNativeServiceBusEndpoints } from './native-service-bus-endpoints.mjs';
import { createServiceBusAmqpGateway } from './service-bus-amqp-gateway.mjs';
import { createDurableTaskSchedulerGateway, deployedTaskHubs, durableTaskSchedulerAudiences, resolveNativeDurableTaskSchedulerEndpoints,
  rewriteDurableTaskSchedulerConnectionString } from './durable-task-scheduler.mjs';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { createServer as createTlsServer } from 'node:https';
import { withHostAllowlist } from '../../core/src/host-allowlist.mjs';
import { chmod, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { resolveNativeContainerAppEndpoints } from './native-container-app-endpoints.mjs';
import { createPostgresArmConnectionResolver } from './postgres-arm-connection.mjs';
import { createPostgresWireGateway } from './postgres-wire-gateway.mjs';
import { DockerWorkloadsDisabledError, dockerWorkloadsEnabled } from './docker-workloads.mjs';
import { localizeConnectionString, resolveNativeAppInsightsEndpoint } from './native-app-insights-endpoint.mjs';
import { tagNetworkOrigin } from './private-link-access.mjs';
import { coverApp, recordOnFinish } from './flow-recorder.mjs';
import { resolveNativeStorageConnections } from './native-functions-triggers.mjs';

const exec = promisify(execFile);

export function blobHostMasterKeys(account) {
  const keys = [];
  for (const [name, blob] of account.blobs) {
    if (!name.startsWith('azure-webjobs-secrets\0') || !name.endsWith('/host.json')
      || !Buffer.isBuffer(blob.body) || blob.body.length > 65536) continue;
    try {
      const data = JSON.parse(blob.body.toString('utf8').replace(/^\uFEFF/, ''));
      if (data.masterKey?.encrypted === false && /^[A-Za-z0-9_+/=-]{16,256}$/.test(data.masterKey.value)) {
        keys.push(data.masterKey.value);
      }
    } catch { /* A partially written or unrelated blob is not a usable host key. */ }
  }
  return keys;
}

export function resolveNativeBlobEndpoints({ settings, names, router, subscriptionId }) {
  assert.ok(Array.isArray(names) && names.length <= 8 && new Set(names).size === names.length);
  return names.flatMap(setting => {
    assert.match(setting, /^[A-Z][A-Z0-9_]{0,79}$/);
    if (settings[setting] === undefined) return [];
    const endpoint = new URL(settings[setting]);
    assert.ok(endpoint.protocol === 'https:' && !endpoint.username && !endpoint.password
      && !endpoint.port && !endpoint.search && !endpoint.hash && endpoint.pathname === '/');
    const match = /^([a-z0-9]{3,24})\.blob\.core\.windows\.net$/.exec(endpoint.hostname);
    assert.ok(match, `${setting} must name an Azure Blob account endpoint`);
    const deployed = router.account(match[1]);
    assert.ok(deployed && /^\/subscriptions\/([^/]+)\//i.exec(deployed.resourceId)?.[1]?.toLowerCase() === subscriptionId,
      `${setting} must refer to a deployed account in the workload subscription`);
    return [{ setting, hostname: endpoint.hostname }];
  });
}

export function resolveNativeSearchEndpoints({ settings, names, router, store, subscriptionId }) {
  assert.ok(Array.isArray(names) && names.length <= 8 && new Set(names).size === names.length);
  return names.flatMap(setting => {
    assert.match(setting, /^[A-Z][A-Z0-9_]{0,79}$/);
    if (settings[setting] === undefined) return [];
    const endpoint = new URL(settings[setting]);
    assert.ok(endpoint.protocol === 'https:' && !endpoint.username && !endpoint.password
      && !endpoint.port && !endpoint.search && !endpoint.hash && endpoint.pathname === '/');
    const match = /^([a-z0-9][a-z0-9-]{1,59})\.search\.windows\.net$/.exec(endpoint.hostname);
    assert.ok(match, `${setting} must name an Azure AI Search endpoint`);
    const service = router.services.get(match[1]);
    assert.ok(service && service.resourceId
      && /^\/subscriptions\/([^/]+)\//i.exec(service.resourceId)?.[1]?.toLowerCase() === subscriptionId
      && store?.resources.get(service.resourceId.toLowerCase())?.type?.toLowerCase() === 'microsoft.search/searchservices',
    `${setting} must refer to a deployed Search service in the workload subscription`);
    return [{ setting, hostname: endpoint.hostname, resourceId: service.resourceId }];
  });
}

/**
 * Maps app settings that name an Azure data-plane host onto operator-provided local handlers.
 * A host under the reserved .invalid TLD (RFC 6761) never resolves, on Azure or here, so it is left unmapped.
 */
export function resolveNativeServiceEndpoints({ settings, endpoints }) {
  return endpoints.flatMap(item => {
    if (settings[item.setting] === undefined) return [];
    const endpoint = new URL(settings[item.setting]);
    const wellFormed = endpoint.protocol === 'https:' && !endpoint.username && !endpoint.password && !endpoint.search && !endpoint.hash
      && ['', '443'].includes(endpoint.port);
    if (wellFormed && /^[a-z0-9.-]+\.invalid$/.test(endpoint.hostname)) return [];
    assert.ok(wellFormed && item.hostPattern.test(endpoint.hostname), `${item.setting} must name a supported Azure endpoint`);
    return [{ ...item, hostname: endpoint.hostname, pathname: endpoint.pathname }];
  });
}

// Resolve transport from deployed resources. Application code and the declared
// identity credential remain unchanged; endpoint and CA wiring belongs to the
// local platform. Additional service origins must resolve to deployed apps.
// Settings App Service injects into every site. The per-site encryption key protects platform state such as
// the Functions MCP extension's client session state; without it MCP initialize fails.
export function appServicePlatformSettings(resource) {
  return { WEBSITE_HOSTNAME: resource.properties?.defaultHostName ?? `${resource.name}.azurewebsites.net`,
    WEBSITE_AUTH_ENCRYPTION_KEY: randomBytes(32).toString('hex').toUpperCase() };
}

export function createNativeFunctionsPlatform({ checkBridge = checkBridgePolicy, identityService, storageRouter, store, containerAppRouter, searchRouter, keyVaultRouter,
  containerAppEndpoints = [], blobEndpoints = [], searchEndpoints = [], keyVaultEndpoints = [], serviceBusEndpoints = [], serviceBusBackend = null, postgresBackend = null,
  durableTaskSchedulerEndpoints = [], durableTaskSchedulerBackend = null, watchSchedulerAccess, appInsightsHandler = null, flow = null, observe = () => {},
  serviceEndpoints = [], tcpEndpoints = [], dockerWorkloads = dockerWorkloadsEnabled(), recordConnection }) {
  // serviceEndpoints: [{ setting, hostPattern, surface, handler: () => (req, res) }] HTTPS data planes (Cosmos DB and others).
  // tcpEndpoints: [{ setting, hostPattern, start: async ({ hostname, tls, host }) => ({ dispose }) }] for settings holding a
  // bare Azure host name served over TCP (Azure SQL TDS); the listener binds the app's gateway on the Azure port.
  for (const item of serviceEndpoints) assert.ok(/^[A-Z][A-Za-z0-9_]{0,79}$/.test(item.setting) && item.hostPattern instanceof RegExp && typeof item.handler === 'function');
  for (const item of tcpEndpoints) assert.ok(/^[A-Z][A-Za-z0-9_]{0,79}$/.test(item.setting) && item.hostPattern instanceof RegExp && typeof item.start === 'function');
  return async ({ resource, signal, directory }) => {
    if (!dockerWorkloads) throw new DockerWorkloadsDisabledError('The native Azure Functions platform');
    // Calls from the Functions app to platform-served services become hops in the portal's flow view.
    const appHost = `${String(resource.name).toLowerCase()}.azurewebsites.net`;
    const trackHop = (req, res) => recordOnFinish(flow, res, { from: appHost, to: String(req.headers.host ?? '').split(':')[0].toLowerCase(), kind: 'app-service',
      method: req.method, path: req.url });
    const settings = Object.fromEntries((resource.properties?.siteConfig?.appSettings ?? []).map(item => [item.name, item.value]));
    assert.equal(settings.AzureWebJobsStorage__credential, 'managedidentity');
    assert.ok(!settings.AzureWebJobsStorage, 'Shared-key host storage is outside this platform mode');
    const account = settings.AzureWebJobsStorage__accountName;
    assert.match(account ?? '', /^[a-z0-9]{3,24}$/);
    const router = storageRouter();
    const deployed = router.account(account);
    const subscription = id => /^\/subscriptions\/([^/]+)\//i.exec(id ?? '')?.[1]?.toLowerCase();
    assert.ok(deployed && subscription(resource.id) && subscription(deployed.resourceId) === subscription(resource.id), 'Host storage must be deployed in the workload subscription');
    const applicationBlobs = resolveNativeBlobEndpoints({ settings, names: blobEndpoints, router, subscriptionId: subscription(resource.id) });
    const storageConnections = resolveNativeStorageConnections({ settings, router, subscriptionId: subscription(resource.id) });
    const services = resolveNativeContainerAppEndpoints({ resource, store, settings, names: containerAppEndpoints });
    const searches = resolveNativeSearchEndpoints({ settings, names: searchEndpoints,
      router: searchRouter?.(), store, subscriptionId: subscription(resource.id) });
    const vaults = resolveNativeKeyVaultEndpoints({ settings, names: keyVaultEndpoints, router: keyVaultRouter?.(), store, subscriptionId: subscription(resource.id) });
    const buses = resolveNativeServiceBusEndpoints({ resource, store, settings, names: serviceBusEndpoints });
    if (buses.length) assert.equal(typeof serviceBusBackend, 'function', 'Service Bus transport requires an operator-configured backend');
    const insights = appInsightsHandler ? resolveNativeAppInsightsEndpoint(settings) : null;
    const extraServices = resolveNativeServiceEndpoints({ settings, endpoints: serviceEndpoints });
    const tcpServices = tcpEndpoints.flatMap(item => {
      const hostname = settings[item.setting];
      if (hostname === undefined) return [];
      assert.ok(item.hostPattern.test(hostname), `${item.setting} must name a supported Azure endpoint`);
      return [{ ...item, hostname }];
    });
    const schedulers = resolveNativeDurableTaskSchedulerEndpoints({ settings, names: durableTaskSchedulerEndpoints, store, subscriptionId: subscription(resource.id) });
    if (schedulers.length) assert.equal(typeof durableTaskSchedulerBackend, 'function', 'Durable Task Scheduler transport requires an operator-configured backend');
    const postgresHost = settings.DB_HOST;
    const backend = postgresHost && typeof postgresBackend === 'function' ? postgresBackend() : postgresBackend;
    if (postgresHost !== undefined) {
      assert.match(postgresHost, /^[a-z0-9][a-z0-9-]{2,62}\.postgres\.database\.azure\.com$/);
      assert.ok(backend?.host && backend?.port && backend?.user,
        'PostgreSQL transport requires an operator-configured local backend');
      assert.ok(settings.DB_PORT === undefined || settings.DB_PORT === '5432', 'The declared PostgreSQL port must be the Azure default');
    }
    const appHandler = services.length ? containerAppRouter().handler() : null;
    const name = `gs-functions-net-${randomUUID()}`, servers = [], busGateways = [], schedulerGateways = [];
    let binding, workloadSource, covers, networkCreated = false;
    async function dispose() {
      flow?.coverage.delete(covers);
      workloadSource = undefined;
      await disposeNativeFunctionsPlatform({ binding, gateways: [...busGateways, ...schedulerGateways], servers,
        removeNetwork: async () => {
          if (!networkCreated) return;
          try { await exec('docker', ['network', 'rm', name], { timeout: 15000 }); }
          catch (error) { if (!String(error.stderr ?? '').includes(`network ${name} not found`)) throw error; }
          networkCreated = false;
        } });
    }

    async function listen(server, gateway) {
      servers.push(server);
      // Everything the app sends through its platform listeners comes from this app's network.
      server.prependListener('request', req => tagNetworkOrigin(req, resource.id));
      await new Promise((done, fail) => { server.once('error', fail); server.listen(0, gateway, done); });
      return server.address().port;
    }
    try {
      signal.throwIfAborted();
      await checkBridge({ platform: true });
      await exec('docker', ['network', 'create', ...internalBridgeArgs({ platform: true }), '--label', 'globalstack.managed=functions', ...workloadOwnerArgs(), name], { signal, timeout: 15000 });
      networkCreated = true;
      const network = JSON.parse((await exec('docker', ['network', 'inspect', name], { signal, timeout: 10000 })).stdout)[0];
      const gateway = network.IPAM.Config[0].Gateway;
      binding = identityService.bind(resource.id, schedulers.length ? {
        allowsAudience: (current, audience, identity) => durableTaskSchedulerAudiences.includes(audience)
          && isNativeFunction(current) && Boolean(identity) && schedulers.some(({ setting, schedulerId, parsed }) =>
            store.resources.has(schedulerId.toLowerCase())
            && current.properties.siteConfig.appSettings?.findLast(item => item?.name === setting)?.value === settings[setting]
            && (parsed.clientId ? identity.clientId.toLowerCase() === parsed.clientId.toLowerCase() : !identity.resourceId)),
      } : undefined);
      const identityPort = await listen(createServer(withHostAllowlist(binding.handler)), gateway);
      const certificate = join(directory, 'platform-ca.pem'), keyFile = join(directory, 'platform-key.pem');
      const hostnames = [...new Set([...['blob', 'queue', 'table'].map(surface => `${account}.${surface}.core.windows.net`),
        ...applicationBlobs.map(item => item.hostname), ...storageConnections.map(item => `${item.account}.${item.surface}.core.windows.net`), ...services.map(service => service.hostname),
        ...searches.map(service => service.hostname), ...vaults.map(service => service.hostname), ...buses.map(service => service.hostname), ...schedulers.map(item => item.hostname), ...extraServices.map(item => item.hostname), ...tcpServices.map(item => item.hostname),
        ...(postgresHost ? [postgresHost] : []), ...(insights ? [insights.hostname] : [])])];
      await exec('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyFile, '-out', certificate,
        '-days', '1', '-subj', '/CN=GlobalStack local storage', '-addext', `subjectAltName=${hostnames.map(hostname => `DNS:${hostname}`).join(',')}`], { signal, timeout: 10000 });
      // The read-only mount crosses UIDs. Only the public certificate is shared.
      await chmod(certificate, 0o644);
      const tls = { key: await readFile(keyFile), cert: await readFile(certificate) };
      const env = { IDENTITY_ENDPOINT: `http://${gateway}:${identityPort}/MSI/token`, IDENTITY_HEADER: binding.identityHeader,
        SSL_CERT_FILE: '/globalstack-platform-ca.pem', NODE_EXTRA_CA_CERTS: '/globalstack-platform-ca.pem', ...appServicePlatformSettings(resource) };
      const blobPorts = new Map();
      for (const surface of ['blob', 'queue', 'table']) {
        const handler = router[`${surface}Handler`]();
        const served = new Set([`${account}.${surface}.core.windows.net`,
          ...storageConnections.filter(item => item.surface === surface).map(item => `${item.account}.${surface}.core.windows.net`)]);
        const port = await listen(createTlsServer(tls, (req, res) => {
          trackHop(req, res);
          if (!served.has(String(req.headers.host ?? '').split(':')[0].toLowerCase())) { res.writeHead(404); res.end(); return; }
          res.once('finish', () => observe({ surface, method: req.method, path: new URL(req.url, 'https://localhost').pathname,
            bearer: /^Bearer /i.test(req.headers.authorization ?? ''), status: res.statusCode }));
          Promise.resolve(handler(req, res)).catch(() => { if (!res.headersSent) res.writeHead(500); res.end(); });
        }), gateway);
        env[`AzureWebJobsStorage__${surface}ServiceUri`] = `https://${account}.${surface}.core.windows.net:${port}`;
        for (const hostname of served) if (surface === 'blob') blobPorts.set(hostname, port);
        // Trigger and output bindings on these connections reach their account through this listener.
        for (const item of storageConnections.filter(connection => connection.surface === surface)) {
          for (const setting of item.settings) env[setting] = `https://${item.account}.${surface}.core.windows.net:${port}`;
        }
      }
      for (const item of applicationBlobs) {
        let port = blobPorts.get(item.hostname);
        if (!port) {
          port = await listen(createTlsServer(tls, (req, res) => {
          trackHop(req, res);
            if (String(req.headers.host ?? '').split(':')[0].toLowerCase() !== item.hostname) { res.writeHead(404); res.end(); return; }
            res.once('finish', () => observe({ surface: 'blob-app', method: req.method,
              path: new URL(req.url, 'https://localhost').pathname,
              bearer: /^Bearer /i.test(req.headers.authorization ?? ''), status: res.statusCode }));
            Promise.resolve(router.blobHandler()(req, res)).catch(() => { if (!res.headersSent) res.writeHead(500); res.end(); });
          }), gateway);
          blobPorts.set(item.hostname, port);
        }
        env[item.setting] = `https://${item.hostname}:${port}`;
      }
      for (const service of services) {
        const port = await listen(createTlsServer(tls, (req, res) => {
          trackHop(req, res);
          if (String(req.headers.host ?? '').split(':')[0].toLowerCase() !== service.hostname) { res.writeHead(404); res.end(); return; }
          res.once('finish', () => observe({ surface: 'container-app', resourceId: service.resourceId,
            method: req.method, path: new URL(req.url, 'https://localhost').pathname,
            bearer: /^Bearer /i.test(req.headers.authorization ?? ''), status: res.statusCode }));
          Promise.resolve(appHandler(req, res)).catch(() => { if (!res.headersSent) res.writeHead(500); res.end(); });
        }), gateway);
        env[service.setting] = `https://${service.hostname}:${port}`;
      }
      for (const service of searches) {
        const port = await listen(createTlsServer(tls, (req, res) => {
          trackHop(req, res);
          if (String(req.headers.host ?? '').split(':')[0].toLowerCase() !== service.hostname) { res.writeHead(404); res.end(); return; }
          res.once('finish', () => observe({ surface: 'search', resourceId: service.resourceId,
            method: req.method, path: new URL(req.url, 'https://localhost').pathname,
            bearer: /^Bearer /i.test(req.headers.authorization ?? ''), status: res.statusCode }));
          Promise.resolve(searchRouter().handler()(req, res)).catch(() => { if (!res.headersSent) res.writeHead(500); res.end(); });
        }), gateway);
        env[service.setting] = `https://${service.hostname}:${port}`;
      }
      for (const service of vaults) {
        const handler = keyVaultRouter().handler();
        const port = await listen(createTlsServer(tls, (req, res) => {
          trackHop(req, res);
          if (String(req.headers.host ?? '').split(':')[0].toLowerCase() !== service.hostname) { res.writeHead(404); res.end(); return; }
          // Secret names and values stay out of the transport event stream.
          res.once('finish', () => observe({ surface: 'key-vault', resourceId: service.resourceId,
            method: req.method, bearer: /^Bearer /i.test(req.headers.authorization ?? ''), status: res.statusCode }));
          Promise.resolve(handler(req, res)).catch(() => { if (!res.headersSent) res.writeHead(500); res.end(); });
        }), gateway);
        env[service.setting] = `https://${service.hostname}:${port}`;
      }
      for (const service of [...new Map(buses.map(item => [item.resourceId.toLowerCase(), item])).values()]) {
        const backend = await serviceBusBackend({ namespaceId: service.resourceId });
        assert.equal(typeof backend?.send, 'function', 'The selected Service Bus backend must support acknowledged sends');
        assert.equal(typeof backend.validateQueue, 'function', 'The selected backend must validate the deployed queue configuration');
        busGateways.push(await createServiceBusAmqpGateway({ store, trusts: [identityService.trust],
          namespaceId: service.resourceId, tls, host: gateway, port: 5671, caller: resource.id, recordConnection,
          send: input => backend.send(input), ...(typeof backend.receive === 'function' ? { receive: input => backend.receive(input) } : {}), validateQueue: queue => backend.validateQueue(queue), ...(backend.sessions ? { sessions: backend.sessions } : {}), observe: event => observe({ surface: 'service-bus', ...event }) }));
      }
      for (const item of extraServices) {
        const handler = item.handler();
        const port = await listen(createTlsServer(tls, (req, res) => {
          trackHop(req, res);
          if (String(req.headers.host ?? '').split(':')[0].toLowerCase() !== item.hostname) { res.writeHead(404); res.end(); return; }
          res.once('finish', () => observe({ surface: item.surface ?? item.setting.toLowerCase(), method: req.method,
            path: new URL(req.url, 'https://localhost').pathname, bearer: /^Bearer /i.test(req.headers.authorization ?? ''), status: res.statusCode }));
          Promise.resolve(handler(req, res)).catch(() => { if (!res.headersSent) res.writeHead(500); res.end(); });
        }), gateway);
        env[item.setting] = `https://${item.hostname}:${port}${item.pathname}`;
      }
      for (const item of tcpServices) busGateways.push(await item.start({ hostname: item.hostname, tls, host: gateway, caller: resource.id }));
      if (insights) {
        const handler = appInsightsHandler();
        const port = await listen(createTlsServer(tls, (req, res) => {
          trackHop(req, res);
          if (String(req.headers.host ?? '').split(':')[0].toLowerCase() !== insights.hostname) { res.writeHead(404); res.end(); return; }
          res.once('finish', () => observe({ surface: 'app-insights', method: req.method, path: new URL(req.url, 'https://localhost').pathname, status: res.statusCode }));
          Promise.resolve(handler(req, res)).catch(() => { if (!res.headersSent) res.writeHead(500); res.end(); });
        }), gateway);
        env.APPLICATIONINSIGHTS_CONNECTION_STRING = localizeConnectionString(insights.connectionString, insights.hostname, port);
      }
      for (const item of schedulers) {
        const taskHub = String(settings.TASKHUB_NAME ?? item.parsed.taskHub ?? '').toLowerCase();
        const backend = await durableTaskSchedulerBackend({ schedulerId: item.schedulerId,
          ...(watchSchedulerAccess ? { taskHub } : { taskHubs: deployedTaskHubs(store, item.schedulerId) }) });
        assert.match(backend?.upstream ?? '', /^http:\/\//, 'The Durable Task Scheduler backend must expose an h2c upstream');
        const schedulerGateway = await createDurableTaskSchedulerGateway({ store, trusts: [identityService.trust], schedulerId: item.schedulerId,
          tls, host: gateway, upstream: backend.upstream, observe, ...(watchSchedulerAccess && {
            taskHub, signal: backend.signal, watch: watchSchedulerAccess, acceptsSource: source => source === workloadSource,
            acceptsPrincipal: claims => {
              const identity = store.resources.get(resource.id.toLowerCase())?.identity;
              if (claims.applicationType !== 'app') return false;
              if (!item.parsed.clientId) return identity?.principalId?.toLowerCase() === claims.principal;
              if (item.parsed.clientId.toLowerCase() !== String(claims.client).toLowerCase()) return false;
              return Object.keys(identity?.userAssignedIdentities ?? {}).some(id => {
                const assigned = store.resources.get(id.toLowerCase());
                return assigned?.type.toLowerCase() === 'microsoft.managedidentity/userassignedidentities'
                  && assigned.properties?.principalId?.toLowerCase() === claims.principal
                  && assigned.properties?.clientId?.toLowerCase() === item.parsed.clientId.toLowerCase();
              });
            },
          }) });
        schedulerGateways.push(schedulerGateway);
        env[item.setting] = rewriteDurableTaskSchedulerConnectionString(settings[item.setting], schedulerGateway.port);
      }
      if (postgresHost) {
        const gatewayServer = createPostgresWireGateway({ tls, trust: identityService.trust,
          resolveConnection: createPostgresArmConnectionResolver({ store, backend,
            serverHost: postgresHost,
            resolveSource: createFunctionsEgressResolver({ store, resourceId: resource.id, boundSource: () => workloadSource }),
            ...(backend.mapDatabase ? { mapDatabase: backend.mapDatabase } : {}),
            resolvePrincipal: backend.resolvePrincipal ?? null, platformWorkload: true, caller: resource.id }),
          observe: event => observe({ surface: 'postgres', ...event }) });
        env.DB_PORT = String(await listen(gatewayServer, gateway));
      }
      signal.throwIfAborted();
      // Service Bus, Durable Task and database connections do not pass trackHop.
      const untracked = [...buses, ...schedulers, ...tcpServices].map(item => item.hostname).concat(postgresHost ?? []);
      covers = coverApp(flow, appHost, hostnames, untracked);
      return { network: name, env, bindSource(source) {
        assert.equal(isIP(source), 4); assert.equal(workloadSource, undefined, 'Functions source is already bound');
        workloadSource = source;
      }, readHostMasterKeys: () => settings.AzureWebJobsSecretStorageType?.toLowerCase() === 'keyvault'
        ? keyVaultHostMasterKeys({ router: keyVaultRouter(), endpoint: vaults.find(item => item.setting === hostKeyVaultSetting) })
        : blobHostMasterKeys(router.account(account)),
        extraHosts: hostnames.map(hostname => `${hostname}:${gateway}`),
        // An account name sends the storage extensions to port 443, which no listener here owns; the service URIs replace it.
        unsetEnv: ['AzureWebJobsStorage__accountName', ...storageConnections.flatMap(item => item.unset)],
        triggerConnections: { blob: ['AzureWebJobsStorage', ...storageConnections.filter(item => item.surface === 'blob').map(item => item.prefix)],
          queue: ['AzureWebJobsStorage', ...storageConnections.filter(item => item.surface === 'queue').map(item => item.prefix)],
          serviceBus: buses.map(item => item.setting.replace(/__fullyQualifiedNamespace$/i, '')) },
        mounts: [`${certificate}:/globalstack-platform-ca.pem:ro`], dispose };
    } catch (error) {
      try { await dispose(); } catch { throw Object.assign(new Error('Native platform cleanup failed', { cause: error }), { cleanup: dispose }); }
      // The cause message is operator diagnostics only (no tokens or secrets are part of it).
      throw new Error(`Native platform preparation failed: ${String(error?.message ?? error).slice(0, 300)}`, { cause: error });
    }
  };
}

export async function disposeNativeFunctionsPlatform({ binding, gateways, servers, removeNetwork }) {
  const errors = [];
  try { binding?.revoke(); } catch (error) { errors.push(error); }
  for (const gateway of gateways) try { await gateway.dispose(); } catch (error) { errors.push(error); }
  for (const server of servers) try {
    if (server.listening) { server.closeAllConnections(); await new Promise(done => server.close(done)); }
  } catch (error) { errors.push(error); }
  try { await removeNetwork(); } catch (error) { errors.push(error); }
  if (errors.length) throw new AggregateError(errors, 'Native platform cleanup incomplete');
}
