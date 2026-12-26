import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { createServer as createTlsServer } from 'node:https';
import { withHostAllowlist } from '../../core/src/host-allowlist.mjs';
import { chmod, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { resolveNativeBlobEndpoints, resolveNativeSearchEndpoints, resolveNativeServiceEndpoints } from './native-functions-platform.mjs';
import { createPostgresArmConnectionResolver } from './postgres-arm-connection.mjs';
import { createContainerAppEgressResolver } from './container-app-egress.mjs';
import { isIP } from 'node:net';
import { createPostgresWireGateway } from './postgres-wire-gateway.mjs';
import { localizeConnectionString, resolveNativeAppInsightsEndpoint } from './native-app-insights-endpoint.mjs';
import { tagNetworkOrigin } from './private-link-access.mjs';

const exec = promisify(execFile);
const subscription = id => /^\/subscriptions\/([^/]+)\//i.exec(id ?? '')?.[1]?.toLowerCase();

// Container Apps use the same workload code and declared Azure origins on both
// targets. This local platform maps only deployed services in the app's subscription.
export function createNativeContainerAppPlatform({ identityService, storageRouter, searchRouter, store,
  blobEndpoints = [], searchEndpoints = [], serviceEndpoints = [], postgresBackend = null, entraJwks = null, appInsightsHandler = null, flow = null, observe = () => {},
  entraTokenHandler = null, tcpEndpoints = [] }) {
  // entraTokenHandler: () => (req, res) serves the tenant token endpoint (on-behalf-of) beside the mirrored keys.
  // tcpEndpoints: [{ setting, hostPattern, start: async ({ hostname, tls, host }) => ({ dispose }) }] for non-HTTP data
  // planes (Azure SQL TDS, Service Bus AMQP) whose setting holds a bare Azure host name; the listener binds the app's gateway.
  for (const item of tcpEndpoints) assert.ok(/^[A-Z][A-Z0-9_]{0,79}$/.test(item.setting) && item.hostPattern instanceof RegExp && typeof item.start === 'function');
  // appInsightsHandler: () => (req, res) serves ingestion for APPLICATIONINSIGHTS_CONNECTION_STRING.
  // serviceEndpoints: [{ setting, hostPattern, surface, handler: () => (req, res) }] for other Azure data planes
  // (OpenAI, Content Safety, Cosmos DB). The app keeps its declared Azure host; only the port is local.
  for (const item of serviceEndpoints) {
    assert.match(item.setting, /^[A-Z][A-Z0-9_]{0,79}$/); assert.ok(item.hostPattern instanceof RegExp && typeof item.handler === 'function');
  }
  if (entraJwks) {
    assert.match(entraJwks.tenantId ?? '', /^[a-f0-9-]{36}$/i);
    assert.ok(Array.isArray(entraJwks.keys) && entraJwks.keys.length > 0 && entraJwks.keys.length <= 32
      && entraJwks.keys.every(key => key.kty === 'RSA' && typeof key.kid === 'string'
        && typeof key.n === 'string' && typeof key.e === 'string' && !key.d),
    'Only bounded public Microsoft RSA signing keys may be mirrored');
  }
  return async ({ resource, signal, directory, gateway }) => {
    assert.equal(resource.type?.toLowerCase(), 'microsoft.app/containerapps');
    assert.ok(subscription(resource.id));
    assert.match(resource.name ?? '', /^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$/);
    assert.match(gateway, /^(?:\d{1,3}\.){3}\d{1,3}$/);
    const settings = Object.fromEntries((resource.properties?.template?.containers?.[0]?.env ?? [])
      .filter(item => typeof item.name === 'string' && typeof item.value === 'string')
      .map(item => [item.name, item.value]));
    const blobs = resolveNativeBlobEndpoints({ settings, names: blobEndpoints,
      router: storageRouter(), subscriptionId: subscription(resource.id) });
    const searches = resolveNativeSearchEndpoints({ settings, names: searchEndpoints,
      router: searchRouter?.(), store, subscriptionId: subscription(resource.id) });
    const services = resolveNativeServiceEndpoints({ settings, endpoints: serviceEndpoints });
    const insights = appInsightsHandler ? resolveNativeAppInsightsEndpoint(settings) : null;
    const tcpServices = tcpEndpoints.flatMap(item => {
      const hostname = settings[item.setting];
      if (hostname === undefined) return [];
      assert.ok(item.hostPattern.test(hostname), `${item.setting} must name a supported Azure endpoint`);
      return [{ ...item, hostname }];
    });
    const postgresHost = settings.DB_HOST;
    const backend = postgresHost && typeof postgresBackend === 'function' ? postgresBackend() : postgresBackend;
    if (postgresHost !== undefined) {
      assert.match(postgresHost, /^[a-z0-9][a-z0-9-]{2,62}\.postgres\.database\.azure\.com$/);
      assert.ok(backend?.host && backend?.port && backend?.user,
        'PostgreSQL transport requires an operator-configured local backend');
      assert.ok(settings.DB_PORT === undefined || settings.DB_PORT === '5432');
    }
    const hostnames = [...new Set([...blobs.map(item => item.hostname), ...searches.map(item => item.hostname),
      ...services.map(item => item.hostname), ...tcpServices.map(item => item.hostname), ...(insights ? [insights.hostname] : []),
      ...(postgresHost ? [postgresHost] : []), ...(entraJwks ? ['login.microsoftonline.com'] : [])])];
    const servers = [], tcpGateways = [];
    let binding, workloadSource;
    // Each call from the app to a platform-served Azure service becomes a hop in the portal's flow view.
    const appHost = String(resource.properties?.configuration?.ingress?.fqdn ?? resource.name).toLowerCase();
    const hopStarted = new WeakMap(), hopIds = new WeakMap();
    const hopOf = req => ({ from: appHost, to: String(req.headers.host ?? '').split(':')[0].toLowerCase(), kind: 'app-service',
      method: req.method, path: new URL(req.url, 'https://localhost').pathname });
    const beginHop = req => { hopStarted.set(req, Date.now()); if (flow) hopIds.set(req, flow.begin?.(hopOf(req))); };
    const recordHop = (req, res) => flow?.record({ ...hopOf(req), id: hopIds.get(req), status: res.statusCode, ms: Date.now() - (hopStarted.get(req) ?? Date.now()) });
    async function dispose() {
      workloadSource = undefined;
      binding?.revoke();
      for (const item of tcpGateways.splice(0)) await item.dispose();
      for (const server of servers) if (server.listening) {
        server.closeAllConnections();
        await new Promise(done => server.close(done));
      }
    }
    async function listen(server) {
      servers.push(server);
      // Everything the app sends through its platform listeners comes from this app's network.
      server.prependListener('request', req => tagNetworkOrigin(req, resource.id));
      await new Promise((done, fail) => { server.once('error', fail); server.listen(0, gateway, done); });
      return server.address().port;
    }
    try {
      signal.throwIfAborted();
      binding = identityService.bind(resource.id);
      const identityPort = await listen(createServer(withHostAllowlist(binding.handler)));
      const certificate = join(directory, `container-${resource.name}-ca.pem`);
      const keyFile = join(directory, `container-${resource.name}-key.pem`);
      if (hostnames.length) await exec('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes',
        '-keyout', keyFile, '-out', certificate, '-days', '1', '-subj', '/CN=GlobalStack local workload',
        '-addext', `subjectAltName=${hostnames.map(hostname => `DNS:${hostname}`).join(',')}`],
      { signal, timeout: 10000 });
      // The read-only mount crosses UIDs. Only the public certificate is shared.
      if (hostnames.length) await chmod(certificate, 0o644);
      const tls = hostnames.length ? { key: await readFile(keyFile), cert: await readFile(certificate) } : null;
      const env = { IDENTITY_ENDPOINT: `http://${gateway}:${identityPort}/MSI/token`,
        IDENTITY_HEADER: binding.identityHeader };
      if (tls) {
        env.SSL_CERT_FILE = '/globalstack-platform-ca.pem';
        env.NODE_EXTRA_CA_CERTS = '/globalstack-platform-ca.pem';
      }
      for (const item of blobs) {
        const handler = storageRouter().blobHandler();
        const port = await listen(createTlsServer(tls, (req, res) => {
          beginHop(req); res.once('close', () => recordHop(req, res));
          if (String(req.headers.host ?? '').split(':')[0].toLowerCase() !== item.hostname) { res.writeHead(404); res.end(); return; }
          res.once('finish', () => observe({ surface: 'blob-app', method: req.method,
            path: new URL(req.url, 'https://localhost').pathname,
            bearer: /^Bearer /i.test(req.headers.authorization ?? ''), status: res.statusCode }));
          Promise.resolve(handler(req, res)).catch(() => { if (!res.headersSent) res.writeHead(500); res.end(); });
        }));
        env[item.setting] = `https://${item.hostname}:${port}`;
      }
      for (const item of searches) {
        const handler = searchRouter().handler();
        const port = await listen(createTlsServer(tls, (req, res) => {
          beginHop(req); res.once('close', () => recordHop(req, res));
          if (String(req.headers.host ?? '').split(':')[0].toLowerCase() !== item.hostname) { res.writeHead(404); res.end(); return; }
          res.once('finish', () => observe({ surface: 'search', method: req.method,
            path: new URL(req.url, 'https://localhost').pathname,
            bearer: /^Bearer /i.test(req.headers.authorization ?? ''), status: res.statusCode }));
          Promise.resolve(handler(req, res)).catch(() => { if (!res.headersSent) res.writeHead(500); res.end(); });
        }));
        env[item.setting] = `https://${item.hostname}:${port}`;
      }
      for (const item of services) {
        const handler = item.handler();
        const port = await listen(createTlsServer(tls, (req, res) => {
          beginHop(req); res.once('close', () => recordHop(req, res));
          if (String(req.headers.host ?? '').split(':')[0].toLowerCase() !== item.hostname) { res.writeHead(404); res.end(); return; }
          res.once('finish', () => {
            let authorization = req.headers.authorization ?? '';
            try { authorization = decodeURIComponent(authorization); } catch {}
            observe({ surface: item.surface ?? item.setting.toLowerCase(), method: req.method, path: new URL(req.url, 'https://localhost').pathname,
              bearer: /^Bearer /i.test(authorization) || /type=aad/i.test(authorization), status: res.statusCode });
          });
          Promise.resolve(handler(req, res)).catch(() => { if (!res.headersSent) res.writeHead(500); res.end(); });
        }));
        env[item.setting] = `https://${item.hostname}:${port}${item.pathname}`;
      }
      if (insights) {
        const handler = appInsightsHandler();
        const port = await listen(createTlsServer(tls, (req, res) => {
          beginHop(req); res.once('close', () => recordHop(req, res));
          if (String(req.headers.host ?? '').split(':')[0].toLowerCase() !== insights.hostname) { res.writeHead(404); res.end(); return; }
          res.once('finish', () => observe({ surface: 'app-insights', method: req.method, path: new URL(req.url, 'https://localhost').pathname, status: res.statusCode }));
          Promise.resolve(handler(req, res)).catch(() => { if (!res.headersSent) res.writeHead(500); res.end(); });
        }));
        env.APPLICATIONINSIGHTS_CONNECTION_STRING = localizeConnectionString(insights.connectionString, insights.hostname, port);
      }
      if (entraJwks) {
        const path = `/${entraJwks.tenantId}/discovery/v2.0/keys`;
        const payload = Buffer.from(JSON.stringify({ keys: entraJwks.keys }));
        const tokenHandler = entraTokenHandler?.();
        const port = await listen(createTlsServer(tls, (req, res) => {
          beginHop(req); res.once('close', () => recordHop(req, res));
          if (tokenHandler && String(req.headers.host ?? '').split(':')[0].toLowerCase() === 'login.microsoftonline.com'
            && req.method === 'POST' && /^\/[a-f0-9-]{36}\/oauth2\/v2\.0\/token$/i.test(req.url)) {
            res.once('finish', () => observe({ surface: 'entra-token', method: 'POST', status: res.statusCode }));
            tokenHandler(req, res); return;
          }
          if (String(req.headers.host ?? '').split(':')[0].toLowerCase() !== 'login.microsoftonline.com'
            || req.method !== 'GET' || req.url !== path) { res.writeHead(404); res.end(); return; }
          res.writeHead(200, { 'content-type': 'application/json', 'content-length': payload.length,
            'cache-control': 'public, max-age=300' });
          res.end(payload);
          observe({ surface: 'entra-public-keys', method: 'GET', path, status: 200 });
        }));
        env.ENTRA_JWKS_URI = `https://login.microsoftonline.com:${port}${path}`;
        if (tokenHandler) env.ENTRA_AUTHORITY_HOST = `https://login.microsoftonline.com:${port}`;
        // Lets a workload accept tokens the local identity broker issues for platform-made calls (APIM managed identity).
        env.GLOBALSTACK_IDENTITY_ISSUER = identityService.trust.issuer;
      }
      for (const item of tcpServices) {
        tcpGateways.push(await item.start({ hostname: item.hostname, tls, host: gateway, caller: resource.id }));
        observe({ surface: 'tcp-endpoint', setting: item.setting, hostname: item.hostname });
      }
      if (postgresHost) {
        const server = createPostgresWireGateway({ tls, trust: identityService.trust,
          resolveConnection: createPostgresArmConnectionResolver({ store, backend,
            serverHost: postgresHost,
            resolveSource: createContainerAppEgressResolver({ store, resourceId: resource.id,
              boundSource: () => workloadSource }),
            ...(backend.mapDatabase ? { mapDatabase: backend.mapDatabase } : {}),
            resolvePrincipal: backend.resolvePrincipal ?? null, platformWorkload: true, caller: resource.id }),
          observe: event => observe({ surface: 'postgres', ...event }) });
        env.DB_PORT = String(await listen(server));
        env.PGSSLROOTCERT = '/globalstack-platform-ca.pem';
      }
      signal.throwIfAborted();
      return { env, bindSource(source) {
        assert.equal(isIP(source), 4);
        assert.equal(workloadSource, undefined, 'Workload source is already bound');
        workloadSource = source;
      }, extraHosts: hostnames.map(hostname => `${hostname}:${gateway}`),
        mounts: tls ? [`${certificate}:/globalstack-platform-ca.pem:ro`] : [], dispose };
    } catch (error) {
      try { await dispose(); } catch { throw Object.assign(new Error('Container App platform cleanup failed'), { cause: error }); }
      throw error;
    }
  };
}
