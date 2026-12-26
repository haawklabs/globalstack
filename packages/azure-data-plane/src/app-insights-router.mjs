import { withHostAllowlist } from '../../core/src/host-allowlist.mjs';
import { createServer } from 'node:http';
import { gunzipSync } from 'node:zlib';
import { createWorkloadClaimsVerifier } from './workload-token-auth.mjs';
import { withoutTrailing } from '../../core/src/trim-run.mjs';
import { checkJsonShape, parseBoundedJson } from '../../core/src/json-limits.mjs';

const maxBodyBytes = 4 * 1024 * 1024;
const maxInflatedBytes = 16 * 1024 * 1024;
const lower = value => String(value ?? '').toLowerCase();
// Built-in roles that include Microsoft.Insights/components/query/read or Microsoft.OperationalInsights/workspaces/query/read:
// Owner, Contributor, Reader, Monitoring Reader/Contributor, Log Analytics Reader/Contributor.
const readerRoles = new Set(['8e3af657-a8ff-443c-a75c-2fe8c4bcb635', 'b24988ac-6180-42a0-ab88-20f7382dd24c', 'acdd72a7-3385-48ef-bd42-f606fba81ae7',
  '43d0d8ad-25c7-4714-9337-8ba259a9fe05', '749f88d5-cbae-40b8-bcfc-e573ddc772fa', '73c42c96-874c-492b-b04d-ab87d138a893', '92aaf0da-9dab-42b6-94a3-d43ce8d16293']);

function hasReaderRole(resourceStore, principal, resourceId) {
  const target = lower(resourceId), subscription = /^\/subscriptions\/([^/]+)/i.exec(resourceId)?.[1];
  for (const assignment of resourceStore.resources.values()) {
    if (lower(assignment.type) !== 'microsoft.authorization/roleassignments') continue;
    const properties = assignment.properties ?? {}, scope = lower(properties.scope);
    const role = /^\/subscriptions\/([^/]+)\/providers\/Microsoft.Authorization\/roleDefinitions\/([^/]+)$/i.exec(properties.roleDefinitionId ?? '');
    if (!scope || !(scope === target || target.startsWith(scope + '/')) || lower(properties.principalId) !== principal
      || properties.condition || properties.conditionVersion || lower(role?.[1]) !== lower(subscription)) continue;
    if (readerRoles.has(lower(role?.[2]))) return true;
  }
  return false;
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBodyBytes) throw Object.assign(new Error('Payload too large'), { status: 413 });
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks);
  if (String(req.headers['content-encoding'] ?? '').toLowerCase() !== 'gzip') return raw;
  try { return gunzipSync(raw, { maxOutputLength: maxInflatedBytes }); } catch (error) {
    if (error.code !== 'ERR_BUFFER_TOO_LARGE') throw error;
    throw Object.assign(new Error('Payload too large after decompression'), { status: 413 });
  }
}

function send(res, status, body) {
  const bytes = Buffer.from(JSON.stringify(body));
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': bytes.length });
  res.end(bytes);
}

/** Builds the connection string an Application Insights component exposes for a local ingestion endpoint. */
export function localConnectionString({ instrumentationKey, appId, ingestionEndpoint }) {
  const endpoint = ingestionEndpoint.endsWith('/') ? ingestionEndpoint : `${ingestionEndpoint}/`;
  return `InstrumentationKey=${instrumentationKey};IngestionEndpoint=${endpoint};LiveEndpoint=${endpoint};ApplicationId=${appId}`;
}

/**
 * HTTP handler for Breeze ingestion (`POST /v2/track`, `/v2.1/track`), the Application Insights query API
 * (`/v1/apps/{appId}/query`) and the Log Analytics query API (`/v1/workspaces/{id}/query`). Host names are not
 * checked so one listener can stand in for the ingestion, api.applicationinsights.io and api.loganalytics.io hosts.
 */
export function createAppInsightsHandler({ store, trusts = null, resourceStore = null }) {
  // With trusts configured, queries need an Entra token for the API's audience (and, with a resource store,
  // a reader role on the component or workspace). Without trusts only a credential header is required.
  const verifiers = trusts ? {
    apps: createWorkloadClaimsVerifier({ trusts, audiences: ['https://api.applicationinsights.io', 'https://api.applicationinsights.io/'] }),
    workspaces: createWorkloadClaimsVerifier({ trusts, audiences: ['https://api.loganalytics.io', 'https://api.loganalytics.io/'] }),
  } : null;
  const authorize = async (kind, id, authorization) => {
    if (!verifiers) return null;
    const resourceId = kind === 'apps' ? store.resolveAppResource(id) : store.resolveWorkspaceResource(id);
    if (!resourceId) return null;
    const principal = await verifiers[kind]({ authorization, subscription: /^\/subscriptions\/([^/]+)/i.exec(resourceId)?.[1] });
    if (!principal) return [401, { error: { code: 'InvalidTokenError', message: 'The provided authentication is not valid for this resource' } }];
    if (resourceStore && !hasReaderRole(resourceStore, principal.principal, resourceId)) {
      return [403, { error: { code: 'InsufficientAccessError', message: 'The provided credentials have insufficient access to perform the requested operation' } }];
    }
    return null;
  };
  return async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      const path = withoutTrailing(url.pathname, '/');
      if (/^\/v2(?:\.1)?\/track$/i.test(path)) {
        if (req.method !== 'POST') return send(res, 405, { error: 'Method not allowed' });
        const text = (await readBody(req)).toString('utf8').trim();
        checkJsonShape(text);
        let envelopes = [];
        try {
          if (text.startsWith('[')) envelopes = JSON.parse(text);
          // Read line by line: a body of line breaks would otherwise become an array of millions of empty lines.
          else for (const [line] of text.matchAll(/[^\n]+/g)) envelopes.push(JSON.parse(line));
        } catch { return send(res, 400, { itemsReceived: 0, itemsAccepted: 0, errors: [{ index: 0, statusCode: 400, message: 'Invalid JSON payload' }] }); }
        if (!Array.isArray(envelopes)) envelopes = [envelopes];
        const result = store.track(envelopes);
        return send(res, result.status, result.body);
      }
      const query = /^\/v1\/(apps|workspaces)\/([^/]+)\/query$/i.exec(path);
      if (query) {
        if (!req.headers.authorization && (verifiers || !req.headers['x-api-key'])) {
          return send(res, 403, { error: { code: 'InvalidAuthenticationTokenAudience', message: 'Valid authentication was not provided' } });
        }
        const denied = await authorize(query[1].toLowerCase(), decodeURIComponent(query[2]), req.headers.authorization);
        if (denied) return send(res, ...denied);
        let text;
        if (req.method === 'GET') text = url.searchParams.get('query');
        else if (req.method === 'POST') {
          try { text = parseBoundedJson((await readBody(req)).toString('utf8') || '{}').query; }
          catch (error) {
            if (error.status === 413) throw error;
            return send(res, 400, { error: { code: 'BadArgumentError', message: 'The request body is not valid JSON.' } });
          }
        } else return send(res, 405, { error: { code: 'MethodNotAllowed', message: 'Use GET or POST.' } });
        const id = decodeURIComponent(query[2]);
        const result = query[1].toLowerCase() === 'apps' ? store.queryApp({ appId: id, query: text }) : store.queryWorkspace({ workspaceId: id, query: text });
        return send(res, result.status, result.body);
      }
      return send(res, 404, { error: { code: 'PathNotFoundError', message: `The requested path does not exist: ${path}` } });
    } catch (error) {
      if (!res.headersSent) send(res, error.status ?? 400, { error: { code: error.status === 413 ? 'PayloadTooLarge' : 'BadRequest', message: error.message } });
      else res.end();
    }
  };
}

export function createAppInsightsServer(options) {
  return createServer(withHostAllowlist(createAppInsightsHandler(options)));
}
