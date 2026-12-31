import { recordOnFinish } from './flow-recorder.mjs';
import assert from 'node:assert/strict';
import { connect } from 'node:net';
import { nativeWorkerOrigin, forwardNativeFunction } from './native-functions-worker.mjs';
import { createNativeWorkloadLifecycle } from './native-workload-lifecycle.mjs';
import { createContainerAppAuthorizer } from './container-app-auth.mjs';
import { networkOriginOf, sameVirtualNetwork } from './private-link-access.mjs';

const lower = value => String(value ?? '').toLowerCase();
const pattern = /^\/subscriptions\/([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\/resourceGroups\/[^/]+\/providers\/Microsoft\.App\/containerApps\/[^/]+$/i;
function send(res, status, code) {
  const body = JSON.stringify({ error: { code } });
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), connection: 'close' });
  res.end(body);
}

// Azure Container Apps ingress allows a request up to 240 seconds before it times out.
export const containerAppIngressTimeoutMs = 240000;

export function createContainerAppRouter({ store, provision, trusts = [], flow = null, ingressTimeoutMs = containerAppIngressTimeoutMs }) {
  const apps = new Map(), ingressHosts = new Map(), nativeWorkers = new Map();
  const authorize = createContainerAppAuthorizer({ trusts });
  flow?.coverage.add(source => (source === 'client' ? [...ingressHosts.values()].filter(([host]) => host) : []));
  const lifecycle = provision ? createNativeWorkloadLifecycle({
    router: { nativeWorkers }, provision,
    accepts: resource => lower(resource.type) === 'microsoft.app/containerapps',
    configuration: resource => ({ identity: resource.identity, template: resource.properties?.template,
      configuration: resource.properties?.configuration, managedEnvironmentId: resource.properties?.managedEnvironmentId ?? resource.properties?.environmentId,
      workloadProfileName: resource.properties?.workloadProfileName }),
    bind: values => new Map(values.map(value => {
      assert.match(value.appResourceId, pattern);
      return [lower(value.appResourceId), { origin: nativeWorkerOrigin(value.origin) }];
    })),
  }) : null;
  return {
    lifecycle,
    sync(resource) {
      assert.match(resource.id, pattern);
      apps.set(lower(resource.id), structuredClone(resource));
      const host = lower(resource.properties?.configuration?.ingress?.fqdn);
      if (ingressHosts.get(lower(resource.id))?.[0] !== host) ingressHosts.set(lower(resource.id), [host, flow?.now()]);
      const secrets = store?.appSecrets?.get(lower(resource.id));
      const properties = resource.properties;
      lifecycle?.sync(secrets ? { ...resource, properties: { ...properties,
        configuration: { ...properties.configuration, secrets } } } : resource);
    },
    remove(resource) { apps.delete(lower(resource.id)); ingressHosts.delete(lower(resource.id)); lifecycle?.remove(resource); },
    async dispose() { apps.clear(); await lifecycle?.dispose(); },
    // WebSocket upgrades for external HTTP ingress without Easy Auth, tunnelled to the native worker.
    upgradeHandler() {
      return async (req, socket, head) => {
        socket.on('error', () => socket.destroy());
        const host = lower(req.headers.host).split(':')[0];
        const matches = [...apps.values()].filter(app => lower(app.properties?.configuration?.ingress?.fqdn) === host && host);
        const app = matches.length === 1 ? matches[0] : null;
        const network = app && store.resources.get(lower(app.properties?.managedEnvironmentId ?? app.properties?.environmentId))?.properties?.vnetConfiguration;
        if (network?.internal === true && !sameVirtualNetwork(store, networkOriginOf(req), network.infrastructureSubnetId)) { socket.destroy(); return; }
        const ingress = app?.properties?.configuration?.ingress;
        const binding = app && nativeWorkers.get(lower(app.id));
        if (!app || store.resources.get(`${lower(app.id)}/authconfigs/current`) || ingress.external !== true || ingress.transport !== 'http'
          || ingress.ipSecurityRestrictions?.length || !binding || binding.ready && !await binding.ready()) {
          socket.end('HTTP/1.1 404 Not Found\r\ncontent-length: 0\r\nconnection: close\r\n\r\n');
          return;
        }
        const origin = new URL(binding.origin);
        const upstream = connect({ host: origin.hostname, port: Number(origin.port || 80) }, () => {
          const headers = Object.entries(req.headers).filter(([name]) => !name.startsWith('x-ms-client-') && !name.startsWith('x-ms-token-'))
            .map(([name, value]) => `${name}: ${[value].flat().join(', ')}`);
          upstream.write(`GET ${req.url} HTTP/1.1\r\n${headers.join('\r\n')}\r\n\r\n`);
          if (head?.length) upstream.write(head);
          upstream.pipe(socket); socket.pipe(upstream);
        });
        const close = () => { upstream.destroy(); socket.destroy(); };
        upstream.on('error', close); socket.on('close', close); upstream.on('close', close);
      };
    },
    handler() {
      return async (req, res) => {
        try {
          const host = lower(req.headers.host).split(':')[0];
          // The workload listener already recorded this in-process call with the real caller.
          if (flow && !networkOriginOf(req)) recordOnFinish(flow, res, { from: 'client', to: host, kind: 'client-app', method: req.method, path: req.url });
          const matches = [...apps.values()].filter(app => lower(app.properties?.configuration?.ingress?.fqdn) === host && host);
          if (matches.length !== 1) return send(res, 404, 'ContainerAppNotFound');
          const app = matches[0], id = lower(app.id);
          // An internal environment has no public ingress: only callers in its virtual network can connect.
          const network = store.resources.get(lower(app.properties?.managedEnvironmentId ?? app.properties?.environmentId))?.properties?.vnetConfiguration;
          if (network?.internal === true && !sameVirtualNetwork(store, networkOriginOf(req), network.infrastructureSubnetId)) {
            req.socket.destroy();
            return;
          }
          const configuration = store.resources.get(`${id}/authconfigs/current`);
          const denied = await authorize({ authorization: req.headers.authorization, configuration,
            subscription: pattern.exec(app.id)[1], secure: req.socket.encrypted === true });
          if (denied) {
            // Captured Entra ingress denials carry no JSON error document.
            if (denied.status === 401 || denied.status === 403) {
              res.writeHead(denied.status, { 'content-length': '0', connection: 'close' });
              return res.end();
            }
            return send(res, denied.status, denied.code);
          }
          // Multi-revision routing and private-network admission need separate
          // implementation. Do not bypass those policies by forwarding directly.
          const ingress = app.properties.configuration.ingress;
          if (ingress.external !== true || ingress.transport !== 'http'
            || app.properties.configuration.activeRevisionsMode !== 'Single'
            || ingress.ipSecurityRestrictions?.length || ingress.customDomains?.length || ingress.traffic?.length || ingress.corsPolicy
            || ingress.clientCertificateMode && ingress.clientCertificateMode !== 'Ignore') {
            return send(res, 501, 'ContainerAppIngressNotImplemented');
          }
          const binding = nativeWorkers.get(id);
          if (!binding || binding.ready && !await binding.ready()) return send(res, 503, 'NativeContainerAppWorkerUnavailable');
          if (nativeWorkers.get(id) !== binding || !apps.has(id)
            || store.resources.get(`${id}/authconfigs/current`) !== configuration) return send(res, 503, 'ContainerAppConfigurationChanged');
          // Caller-supplied platform identity headers must not reach the app.
          for (const name of Object.keys(req.headers)) if (name.startsWith('x-ms-client-') || name.startsWith('x-ms-token-')) delete req.headers[name];
          return await forwardNativeFunction(req, res, binding.origin, { kind: 'ContainerApp', timeoutMs: ingressTimeoutMs });
        } catch { if (!res.headersSent) send(res, 503, 'ContainerAppRequestFailed'); else res.destroy(); }
      };
    },
  };
}
