import { readableResource } from '../../azure-control-plane/src/arm-response.mjs';
import { withHostAllowlist } from '../../core/src/host-allowlist.mjs';
import { securityFindings, severities } from '../../core/src/security-rules.mjs';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { portalPage } from './portal-page.mjs';
import { explainPage } from './portal-explain.mjs';

const lower = value => String(value ?? '').toLowerCase();

// Host names a resource answers on, so data-plane hops can be attributed to resources.
export function resourceHosts(resource) {
  const type = lower(resource.type), name = lower(resource.name), p = resource.properties ?? {};
  if (type === 'microsoft.app/containerapps') return [lower(p.configuration?.ingress?.fqdn)].filter(Boolean);
  if (type === 'microsoft.apimanagement/service') return [`${name}.azure-api.net`];
  if (type === 'microsoft.cdn/profiles/afdendpoints') return [lower(p.hostName)].filter(Boolean);
  if (type === 'microsoft.search/searchservices') return [`${name}.search.windows.net`];
  if (type === 'microsoft.cognitiveservices/accounts') {
    const sub = lower(p.customSubDomainName || name);
    return lower(resource.kind) === 'openai' ? [`${sub}.openai.azure.com`] : [`${sub}.cognitiveservices.azure.com`];
  }
  if (type === 'microsoft.documentdb/databaseaccounts') return [`${name}.documents.azure.com`];
  if (type === 'microsoft.storage/storageaccounts') return ['blob', 'queue', 'table'].map(service => `${name}.${service}.core.windows.net`);
  if (type === 'microsoft.web/sites') return [`${name}.azurewebsites.net`];
  if (type === 'microsoft.eventgrid/systemtopics') return [`${name}.eventgrid.azure.net`];
  if (type === 'microsoft.dbforpostgresql/flexibleservers') return [`${name}.postgres.database.azure.com`];
  if (type === 'microsoft.keyvault/vaults') return [`${name}.vault.azure.net`];
  if (type === 'microsoft.servicebus/namespaces') return [`${name}.servicebus.windows.net`];
  return [];
}

// Read-only snapshot for the local portal: resources by group, deployments, ARM activity and data-plane hops.
export function portalState({ store, activityLogStore, flow, after = 0 }) {
  store.settleHeldProvisioning();
  const resources = [...store.resources.values()].filter(item => !/\/providers\/microsoft\.authorization\//i.test(item.id));
  const groups = [...store.resourceGroups.values()].map(group => {
    const prefix = `${lower(group.id)}/`;
    const members = resources.filter(item => lower(item.id).startsWith(prefix)).map(item => ({
      id: item.id, name: item.name.split('/').at(-1), type: item.type, kind: item.kind ?? null, location: item.location ?? null,
      state: item.properties?.provisioningState ?? 'Succeeded', tags: item.tags ?? {}, hosts: resourceHosts(item),
      revision: item.properties?.template?.revisionSuffix ?? null, image: item.properties?.template?.containers?.[0]?.image ?? null,
    })).sort((a, b) => a.type.localeCompare(b.type) || a.name.localeCompare(b.name));
    return { id: group.id, name: group.name, location: group.location, resources: members };
  }).sort((a, b) => a.name.localeCompare(b.name));
  const deployments = [...store.deployments.values()].map(item => ({ name: item.name, group: /\/resourceGroups\/([^/]+)/i.exec(item.id)?.[1] ?? null,
    state: item.properties?.provisioningState ?? null, timestamp: item.properties?.timestamp ?? null, duration: item.properties?.duration ?? null,
    outputs: Object.keys(item.properties?.outputs ?? {}).length }))
    .sort((a, b) => String(b.timestamp).localeCompare(String(a.timestamp)));
  const activity = (activityLogStore?.records ?? []).slice(-200).map(item => ({ at: item.eventTimestamp, operation: item.operationName,
    status: item.status, group: item.resourceGroup, resource: String(item.resourceId ?? '').split('/').slice(-1)[0] })).reverse();
  return { generatedAt: new Date().toISOString(), subscriptionId: store.subscriptionId, groups, deployments, activity, hops: flow ? flow.list({ after }) : [] };
}

// The 300 most severe security findings and the number of all of them. The fix of a rule is given once.
function portalFindings(store) {
  const findings = securityFindings(store), rank = ({ severity }) => severities.indexOf(severity);
  const shown = findings.sort((a, b) => rank(b) - rank(a)).slice(0, 300);
  return { count: findings.length, findings: shown.map(({ fix, ...finding }) => finding), fixes: Object.fromEntries(shown.map(({ ruleId, fix }) => [ruleId, fix])) };
}

// Full record of one resource: its ARM body, change history from the activity log, and its recent hops.
export function portalResource({ store, activityLogStore, flow, id }) {
  const resource = store.resources.get(lower(id));
  if (!resource) return null;
  const history = (activityLogStore?.records ?? []).filter(item => lower(item.resourceId) === lower(id))
    .map(item => ({ at: item.eventTimestamp, operation: item.operationName, status: item.status, caller: item.caller, correlationId: item.correlationId }));
  const hosts = resourceHosts(resource);
  const hops = flow ? flow.list().filter(hop => hosts.includes(hop.from) || hosts.includes(hop.to)).slice(-100) : [];
  return { resource: readableResource(store.linked()({ ...resource })), hosts, history, hops };
}

// Milliseconds between two snapshots on one stream. The first change after a pause is sent at once.
const snapshotInterval = 250;

// The page shows names and values that others wrote: no page of another site can frame it, and only its own script runs.
const pageScript = createHash('sha256').update(portalPage.split('<script>')[1].split('</script>')[0]).digest('base64');
const pageHeaders = { 'x-frame-options': 'DENY', 'x-content-type-options': 'nosniff', 'cross-origin-resource-policy': 'same-origin', 'referrer-policy': 'no-referrer',
  'content-security-policy': `default-src 'none'; script-src 'sha256-${pageScript}'; style-src 'unsafe-inline'; img-src data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'` };

export function createPortalServer({ store, activityLogStore, flow, explained = false }) {
  const page = explained ? portalPage.replace('<span class="live">', '<a class="sub" href="/explain">Error codes</a>$&') : portalPage;
  return createServer(withHostAllowlist((req, res) => {
    for (const [name, value] of Object.entries(pageHeaders)) res.setHeader(name, value);
    const url = new URL(req.url, 'http://portal');
    if (req.method !== 'GET') { res.writeHead(405).end(); return; }
    if (url.pathname === '/api/state') {
      const body = JSON.stringify(portalState({ store, activityLogStore, flow, after: Number(url.searchParams.get('after') ?? 0) }));
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(body);
      return;
    }
    if (url.pathname === '/api/check') {
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(portalFindings(store)));
      return;
    }
    // Push stream: a snapshot on connect, every hop as it is recorded, and a fresh snapshot after each ARM change.
    if (url.pathname === '/api/stream') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive', 'x-accel-buffering': 'no' });
      res.socket?.setNoDelay(true);
      const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      send('snapshot', portalState({ store, activityLogStore, flow }));
      let dirty = false, timer = null;
      const push = () => {
        timer = null;
        if (!dirty || res.writableNeedDrain) return;
        dirty = false;
        timer = setTimeout(push, snapshotInterval);
        send('snapshot', { ...portalState({ store, activityLogStore, flow: null }), hops: [] });
      };
      const changed = () => { dirty = true; timer ??= setTimeout(push, 0); };
      // A reader that was behind gets the last state once it has caught up.
      res.on('drain', () => { if (dirty) changed(); });
      const offHop = flow?.subscribe(hop => send('hop', hop)) ?? (() => {});
      const offChange = activityLogStore?.subscribe?.(changed) ?? (() => {});
      const keepAlive = setInterval(() => res.write(': keep-alive\n\n'), 15000);
      req.on('close', () => { offHop(); offChange(); clearInterval(keepAlive); clearTimeout(timer); });
      return;
    }
    if (url.pathname === '/api/resource') {
      const found = portalResource({ store, activityLogStore, flow, id: url.searchParams.get('id') ?? '' });
      res.writeHead(found ? 200 : 404, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(found ?? { error: 'not found' }));
      return;
    }
    if (explained && url.pathname === '/explain') {
      const { status, page } = explainPage(url.searchParams.get('code'));
      res.writeHead(status, { 'content-type': 'text/html; charset=utf-8' }).end(page);
      return;
    }
    if (url.pathname === '/') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(page); return; }
    res.writeHead(404).end();
  }));
}
