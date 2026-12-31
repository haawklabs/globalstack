import { createServer } from 'node:http';
import { withoutTrailing } from '../../core/src/trim-run.mjs';

export const imdsApiVersions = ['2017-03-01', '2017-04-02', '2017-08-01', '2017-10-01', '2017-12-01', '2018-02-01', '2018-04-02', '2018-10-01',
  '2019-02-01', '2019-03-11', '2019-04-30', '2019-06-01', '2019-06-04', '2019-08-01', '2019-08-15', '2019-11-01', '2020-06-01', '2020-07-15',
  '2020-09-01', '2020-10-01', '2020-12-01', '2021-01-01', '2021-02-01', '2021-03-01', '2021-05-01', '2021-10-01', '2021-11-01', '2021-11-15',
  '2021-12-13', '2023-07-01'];
const newest = imdsApiVersions.slice(-3).reverse();
const identitySelectors = { client_id: 'client_id', object_id: 'object_id', principal_id: 'principal_id', msi_res_id: 'mi_res_id', mi_res_id: 'mi_res_id' };
const lower = value => String(value ?? '').toLowerCase();
const loopback = address => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(address);

function reply(res, status, body, type = 'application/json; charset=utf-8') {
  const bytes = Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  res.writeHead(status, { 'content-type': type, 'content-length': bytes.length });
  res.end(bytes);
}

/**
 * Azure Instance Metadata Service at a local port. The calling machine is resolved from the request's source
 * address (a VM container), or from the x-globalstack-imds-caller header on loopback for host-side testing.
 */
export function createImdsHandler({ compute, identity = null, callerFor = () => null, headerAllowed = () => true }) {
  // The signing trust for issued tokens, so local data planes can be configured to accept them. Loopback only.
  const trust = identity?.trust ?? null;
  return async (req, res) => {
    let url;
    try { url = new URL(req.url, 'http://169.254.169.254'); } catch { return reply(res, 400, { error: 'Bad request' }); }
    const path = withoutTrailing(url.pathname, '/');
    const isIdentity = path === '/metadata/identity/oauth2/token';
    const badRequest = message => isIdentity ? reply(res, 400, { error: 'invalid_request', error_description: message }) : reply(res, 400, { error: `Bad request. ${message}` });
    if (req.headers['x-forwarded-for'] !== undefined) return badRequest('X-Forwarded-For header is not allowed');
    if (path === '/metadata/versions' && req.method === 'GET') return reply(res, 200, { apiVersions: imdsApiVersions });
    if (path === '/_globalstack/trust' && req.method === 'GET' && trust && loopback(req.socket.remoteAddress)) return reply(res, 200, trust);
    if (!isIdentity && !(path === '/metadata/instance' || path.startsWith('/metadata/instance/'))) return reply(res, 404, { error: 'Not found' });
    if (req.method !== 'GET' && !(isIdentity && req.method === 'POST')) return reply(res, 405, { error: 'Method not allowed' });
    if (lower(req.headers.metadata) !== 'true') return badRequest('Required metadata header not specified');
    const apiVersion = url.searchParams.get('api-version');
    if (isIdentity && !apiVersion) return badRequest("Required query variable 'api-version' is missing");
    if (!isIdentity && !apiVersion) return reply(res, 400, { error: 'Bad request. api-version was not specified in the request. For more information refer to aka.ms/azureimds', 'newest-versions': newest });
    if (!imdsApiVersions.includes(apiVersion)) {
      return isIdentity ? badRequest('Invalid api-version')
        : reply(res, 400, { error: 'Bad request. api-version is invalid or was not specified in the request. For more information refer to aka.ms/azureimds', 'newest-versions': newest });
    }
    const caller = callerFor(req.socket.remoteAddress)
      ?? (loopback(req.socket.remoteAddress) && headerAllowed(req) && typeof req.headers['x-globalstack-imds-caller'] === 'string' ? req.headers['x-globalstack-imds-caller'] : null);
    const document = caller ? compute.instanceMetadata(caller) : null;
    if (!document) {
      return reply(res, 404, { error: 'Not found', globalstack: 'The caller is not a GlobalStack VM. Requests must come from a VM container, or from loopback with x-globalstack-imds-caller set to a VM resource ID.' });
    }

    if (isIdentity) {
      if (!identity) return reply(res, 400, { error: 'invalid_request', error_description: 'Identity not found' });
      const params = new URLSearchParams();
      if (url.searchParams.has('resource')) params.set('resource', url.searchParams.get('resource'));
      const selected = Object.keys(identitySelectors).filter(name => url.searchParams.has(name));
      if (selected.length > 1) return badRequest('Only one of client_id, object_id or msi_res_id may be specified');
      for (const name of selected) params.set(identitySelectors[name], url.searchParams.get(name));
      const result = await identity.issueComputeToken(compute.identityResource(caller), params);
      return reply(res, result.status, result.body);
    }

    let value = document;
    for (const segment of path.split('/').slice(3).filter(Boolean)) {
      const key = Array.isArray(value) ? Number(segment) : segment;
      if (value === null || typeof value !== 'object' || !Object.hasOwn(value, key)) return reply(res, 404, { error: 'Not found' });
      value = value[key];
    }
    const format = url.searchParams.get('format') ?? 'json';
    if (!['json', 'text'].includes(format)) return badRequest(`Invalid format: ${format}`);
    if (format === 'text') {
      const text = value !== null && typeof value === 'object'
        ? (Array.isArray(value) ? value.map((_, index) => `${index}/`) : Object.entries(value).map(([key, item]) => item !== null && typeof item === 'object' ? `${key}/` : key)).join('\n')
        : String(value);
      return reply(res, 200, text, 'text/plain; charset=utf-8');
    }
    if (value === null || typeof value !== 'object') return badRequest('Invalid output format: json is not supported for leaf nodes, use format=text');
    return reply(res, 200, value);
  };
}

export function createImdsServer(options) {
  const handler = createImdsHandler(options);
  return createServer((req, res) => handler(req, res).catch(() => { if (!res.headersSent) reply(res, 500, { error: 'Internal error' }); }));
}
