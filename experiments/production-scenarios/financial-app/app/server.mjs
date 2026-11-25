import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { WebSocketServer } from 'ws';
import { AccessError } from './auth.mjs';
import { ServiceError } from '../rag/http.mjs';
import { searchDiagnostics } from '../rag/diagnostics.mjs';
import { createAnswerPipeline, dashboard, deleteFiling, ingestFiling, listFilingChunks, PipelineError } from '../rag/pipeline.mjs';

const json = (res, status, body, headers = {}) => {
  const payload = Buffer.from(JSON.stringify(body));
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': payload.length, 'cache-control': 'no-store', ...headers });
  res.end(payload);
};
const readJson = async (req, limit = 256 * 1024) => {
  const chunks = []; let size = 0;
  for await (const chunk of req) { size += chunk.length; if (size > limit) throw new AccessError(413, 'payload_too_large'); chunks.push(chunk); }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { throw new AccessError(400, 'invalid_json'); }
};
const errorBody = (error, correlationId) => error instanceof AccessError ? [error.status, { error: error.code, correlationId }]
  : error instanceof PipelineError ? [error.status, { error: error.outcome, message: error.message, correlationId }]
    // Dependency failures are visible to the caller with the service and its status, never with credentials.
    : error instanceof ServiceError ? [503, { error: 'dependency-unavailable', service: error.service, status: error.status, code: error.code, correlationId }]
      : [500, { error: 'internal_error', correlationId }];

// The app is reachable only through APIM on Azure (internal ingress); it still verifies every token
// itself, so a direct call without a valid token is denied. Secrets never enter responses or logs.
export function createApp({ verify, services, revision = 'unknown', maxSessionMs = 120000, log = entry => console.log(JSON.stringify(entry)) }) {
  const { openai, safety, search, filings, auditFor } = services;
  const pipelineFor = principal => createAnswerPipeline({ openai, safety, search, audit: auditFor(principal.tenant), log });
  const authenticate = req => verify(req.headers.authorization);

  const server = createServer(async (req, res) => {
    const correlationId = /^[A-Za-z0-9-]{8,64}$/.test(req.headers['x-correlation-id'] ?? '') ? req.headers['x-correlation-id'] : randomUUID();
    const url = new URL(req.url, 'http://app');
    const started = Date.now();
    try {
      if (req.method === 'GET' && url.pathname === '/healthz') return json(res, 200, { status: 'ok', revision });
      const principal = await authenticate(req);
      if (req.method === 'POST' && url.pathname === '/api/answers') {
        const body = await readJson(req);
        const key = req.headers['idempotency-key'];
        if (key !== undefined && !/^[A-Za-z0-9_-]{1,64}$/.test(key)) throw new AccessError(400, 'invalid_idempotency_key');
        const result = await pipelineFor(principal)({ question: body.question, principal, idempotencyKey: key, correlationId });
        return json(res, 200, result, { 'x-correlation-id': correlationId });
      }
      if (req.method === 'GET' && url.pathname === '/api/dashboard') {
        try { return json(res, 200, await dashboard({ audit: auditFor(principal.tenant), tenant: principal.tenant })); }
        catch (error) { log({ event: 'audit.failed', correlationId, message: String(error.message).slice(0, 200) }); throw new PipelineError(503, 'audit-unavailable', 'The audit store is unavailable.'); }
      }
      if (req.method === 'POST' && url.pathname === '/api/diagnostics/search') {
        if (!principal.admin) throw new AccessError(403, 'admin_required');
        const body = await readJson(req);
        return json(res, 200, await searchDiagnostics({ search, openai, tenant: principal.tenant, groups: principal.groups, query: String(body.query ?? '') }));
      }
      const chunkList = /^\/api\/filings\/([a-z0-9-]{1,80})\/chunks$/.exec(url.pathname);
      if (chunkList && req.method === 'GET') {
        if (!principal.admin) throw new AccessError(403, 'admin_required');
        return json(res, 200, { documentId: chunkList[1], chunks: await listFilingChunks({ documentId: chunkList[1], tenant: principal.tenant, search }) });
      }
      const filing = /^\/api\/filings\/([a-z0-9-]{1,80})$/.exec(url.pathname);
      if (filing) {
        if (!principal.admin) throw new AccessError(403, 'admin_required');
        const documentId = filing[1];
        if (!documentId.startsWith(`${principal.tenant.slice('tenant-'.length)}-`)) throw new AccessError(403, 'tenant_mismatch');
        if (req.method === 'PUT') {
          const body = await readJson(req);
          const bytes = Buffer.from(String(body.contentBase64 ?? ''), 'base64');
          const stored = await filings.put({ documentId, tenant: principal.tenant, revision: Number(body.revision), acl: body.acl, bytes });
          const indexed = await ingestFiling({ bytes: stored.bytes, acl: body.acl, ocrPages: body.ocrPages, openai, search,
            trace: (event, data) => log({ event, correlationId, ...data }) });
          if (indexed.documentId !== documentId) throw new AccessError(400, 'document_id_mismatch');
          return json(res, 200, { ...indexed, sha256: stored.sha256, versionId: stored.versionId });
        }
        if (req.method === 'DELETE') {
          const chunks = await deleteFiling({ documentId, tenant: principal.tenant, search, trace: (event, data) => log({ event, correlationId, ...data }) });
          return json(res, 200, { documentId, blobDeleted: await filings.remove({ documentId, tenant: principal.tenant }), chunksDeleted: chunks });
        }
      }
      throw new AccessError(404, 'not_found');
    } catch (error) {
      const [status, body] = errorBody(error, correlationId);
      if (status >= 500) log({ event: 'request.failed', correlationId, status, error: error.message });
      return json(res, status, body, { 'x-correlation-id': correlationId });
    } finally { log({ event: 'request', correlationId, method: req.method, path: url.pathname, status: res.statusCode, ms: Date.now() - started }); }
  });

  // WebSocket: authenticated at the handshake; streams pipeline events; supports cancel; closes at token expiry.
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 });
  server.on('upgrade', async (req, socket, head) => {
    if (new URL(req.url, 'http://app').pathname !== '/api/stream') return socket.destroy();
    let principal;
    try { principal = await authenticate(req); } catch (error) {
      const status = error.status ?? 401;
      socket.end(`HTTP/1.1 ${status} ${status === 403 ? 'Forbidden' : 'Unauthorized'}\r\ncontent-length: 0\r\nconnection: close\r\n\r\n`);
      return;
    }
    sockets.handleUpgrade(req, socket, head, ws => {
      const running = new Map();
      const send = message => ws.readyState === ws.OPEN && ws.send(JSON.stringify(message));
      // Sessions end at token expiry or at the configured maximum, whichever comes first.
      const tokenLeft = Math.max(0, principal.expiresAt - Date.now());
      const expiry = setTimeout(() => ws.close(4401, tokenLeft <= maxSessionMs ? 'token expired' : 'session expired'), Math.min(tokenLeft, maxSessionMs));
      ws.on('close', () => { clearTimeout(expiry); for (const controller of running.values()) controller.abort(); });
      ws.on('message', async data => {
        let message;
        try { message = JSON.parse(data.toString('utf8')); } catch { return send({ type: 'error', error: 'invalid_json' }); }
        const id = String(message.id ?? '');
        if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) return send({ type: 'error', error: 'invalid_id' });
        if (message.type === 'cancel') { running.get(id)?.abort(); return; }
        if (message.type !== 'ask' || running.has(id) || running.size >= 2) return send({ type: 'error', id, error: 'rejected' });
        const controller = new AbortController(); running.set(id, controller);
        const correlationId = randomUUID();
        try {
          const result = await pipelineFor(principal)({ question: message.question, principal, idempotencyKey: id, correlationId, signal: controller.signal,
            onEvent: entry => send({ type: 'event', id, event: entry.event, at: entry.at }) });
          send({ type: 'answer', id, result });
        } catch (error) {
          const [status, body] = errorBody(error, correlationId);
          send({ type: 'error', id, status, ...body });
        } finally { running.delete(id); }
      });
      send({ type: 'ready', expiresAt: new Date(Math.min(principal.expiresAt, Date.now() + maxSessionMs)).toISOString() });
    });
  });
  return server;
}
