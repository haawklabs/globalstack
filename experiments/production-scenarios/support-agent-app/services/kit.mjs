import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { AccessError } from './auth.mjs';
import { ServiceError } from './http.mjs';
import { AuditUnavailable } from '../lib/audit.mjs';
import { log } from '../lib/redact.mjs';

export const env = name => { const value = process.env[name]; if (!value) throw new Error(`${name} is required`); return value; };
export const json = (res, status, body, headers = {}) => {
  const payload = Buffer.from(JSON.stringify(body));
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': payload.length, 'cache-control': 'no-store', ...headers });
  res.end(payload);
};
export class HttpError extends Error {
  constructor(status, body) { super(body?.error ?? String(status)); Object.assign(this, { status, body }); }
}
export const readJson = async (req, limit = 256 * 1024) => {
  const chunks = []; let size = 0;
  for await (const chunk of req) { size += chunk.length; if (size > limit) throw new AccessError(413, 'payload_too_large'); chunks.push(chunk); }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { throw new AccessError(400, 'invalid_json'); }
};
const errorBody = (error, correlationId) => error instanceof AccessError ? [error.status, { error: error.code, correlationId }]
  : error instanceof HttpError ? [error.status, { ...error.body, correlationId }]
    : error instanceof AuditUnavailable ? [503, { error: 'audit-unavailable', correlationId }]
      : error instanceof ServiceError ? [503, { error: 'dependency-unavailable', service: error.service, status: error.status, code: error.code ?? null, correlationId }]
        : [500, { error: 'internal_error', correlationId }];

// Routes: [method, /pattern/ with named groups, handler({ req, url, params, caller, correlationId, body })].
// Every route except /healthz requires a verified token.
export function serve({ name, routes, verify, revision, port = Number(process.env.PORT ?? 8080), health = async () => ({}) }) {
  const server = createServer(async (req, res) => {
    const correlationId = /^[0-9a-f-]{36}$/.test(req.headers['x-correlation-id'] ?? '') ? req.headers['x-correlation-id'] : randomUUID();
    const url = new URL(req.url, 'http://app');
    const started = Date.now();
    let status = 500;
    try {
      if (req.method === 'GET' && url.pathname === '/healthz') { status = 200; return json(res, 200, { status: 'ok', service: name, revision, ...(await health()) }); }
      const route = routes.find(([method, pattern]) => method === req.method && pattern.test(url.pathname));
      if (!route) { status = 404; return json(res, 404, { error: 'not_found', correlationId }); }
      const caller = await verify(req.headers.authorization);
      const body = ['POST', 'PUT', 'PATCH'].includes(req.method) ? await readJson(req) : undefined;
      const result = await route[2]({ req, url, params: route[1].exec(url.pathname).groups ?? {}, caller, correlationId, body });
      // A handler returns either a plain body or an explicit { status, body } envelope.
      const envelope = result && typeof result.status === 'number' && 'body' in result;
      status = envelope ? result.status : 200;
      return json(res, status, envelope ? result.body : result, { 'x-correlation-id': correlationId });
    } catch (error) {
      const [code, body] = errorBody(error, correlationId);
      status = code;
      if (code >= 500) log(`${name}.error`, { correlationId, message: error.message, service: error.service ?? null });
      return json(res, code, body, { 'x-correlation-id': correlationId });
    } finally {
      log('request', { service: name, method: req.method, path: url.pathname, status, ms: Date.now() - started, correlationId });
    }
  });
  server.listen(port, '0.0.0.0', () => log('started', { service: name, port, revision }));
  for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => server.close(() => process.exit(0)));
  return server;
}
