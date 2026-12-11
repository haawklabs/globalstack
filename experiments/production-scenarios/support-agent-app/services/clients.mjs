import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { ManagedIdentityCredential } from '@azure/identity';
import { context as otelContext, propagation } from '@opentelemetry/api';
import { embeddingDimensions } from '../lib/memory.mjs';
import { expectOk, jsonExchange, ServiceError, withRetries } from './http.mjs';

// Every dependency is called with the workload's own user-assigned managed identity. Tokens are never logged.
export const credential = new ManagedIdentityCredential({ clientId: process.env.AZURE_CLIENT_ID });
export const tokenFor = async scope => (await credential.getToken(scope)).token;
const traceHeaders = () => { const carrier = {}; propagation.inject(otelContext.active(), carrier); return carrier; };
// `<PREFIX>_HOST` is set only when an endpoint is a local address that routes by Azure host name.
const hostFor = url => Object.entries(process.env).find(([key, value]) => key.endsWith('_ENDPOINT') && value && url.startsWith(value))?.[0]?.replace(/_ENDPOINT$/, '_HOST');

export function call(service, base, path, { scope, method = 'POST', body, headers = {}, timeoutMs = 30000, retry = { attempts: 1 }, correlationId } = {}) {
  const url = new URL(path, base).href;
  return withRetries(service, async () => jsonExchange({ service, url, host: process.env[hostFor(base)] ?? undefined, method, body, timeoutMs,
    headers: { ...headers, ...traceHeaders(), ...(correlationId ? { 'x-correlation-id': correlationId } : {}), ...(scope ? { authorization: `Bearer ${await tokenFor(scope)}` } : {}) } }), retry);
}
const cognitive = 'https://cognitiveservices.azure.com/.default';

// Azure OpenAI v1 Responses API; `model` is the deployment name.
// A token rate limit asks for waits of up to a minute; the cap keeps three attempts inside the caller's timeout.
export function createResponsesClient({ endpoint, model, timeoutMs = 60000, attempts = 3, retryAfterCapMs = Number(process.env.MODEL_RETRY_AFTER_CAP_MS ?? 30000) }) {
  const send = (method, path, body, retry) => call('openai', endpoint, path, { scope: cognitive, method, body, timeoutMs, retry });
  return {
    model,
    async create(body) { return expectOk('openai', await send('POST', 'openai/v1/responses', { model, ...body }, { attempts, baseDelayMs: 500, maxDelayMs: 4000, retryAfterCapMs })); },
    raw: body => send('POST', 'openai/v1/responses', body, { attempts: 1 }),
    get: id => send('GET', `openai/v1/responses/${encodeURIComponent(id)}`, undefined, { attempts: 1 }),
    remove: id => send('DELETE', `openai/v1/responses/${encodeURIComponent(id)}`, undefined, { attempts: 1 }),
  };
}

export function createEmbeddingClient({ endpoint, model, timeoutMs = 30000 }) {
  return {
    async embed(inputs) {
      const body = expectOk('openai', await call('openai', endpoint, 'openai/v1/embeddings', { scope: cognitive, timeoutMs, retry: { attempts: 3 },
        body: { model, input: inputs, dimensions: embeddingDimensions } }));
      const vectors = body.data.sort((a, b) => a.index - b.index).map(item => item.embedding);
      if (vectors.length !== inputs.length || vectors.some(vector => vector.length !== embeddingDimensions)) throw new ServiceError('openai', 200, 'DimensionMismatch', 'embedding dimensions differ');
      return vectors;
    },
  };
}

// Prompt Shields (user prompt and documents) and text moderation. Failures surface as ServiceError, and
// callers fail closed.
export function createSafetyClient({ endpoint, apiVersion = '2024-09-01', severityLimit = 2 }) {
  const timeoutMs = Number(process.env.SAFETY_TIMEOUT_MS ?? process.env.MODEL_TIMEOUT_MS ?? 30000);
  const post = async (path, body) => expectOk('contentsafety', await call('contentsafety', endpoint, `contentsafety/${path}?api-version=${apiVersion}`, { scope: cognitive, body, timeoutMs, retry: { attempts: 2 } }));
  return {
    severityLimit,
    async user(text) { const body = await post('text:shieldPrompt', { userPrompt: text.slice(0, 10000), documents: [] }); return { attack: body.userPromptAnalysis?.attackDetected === true }; },
    async documents(userPrompt, documents) {
      const body = await post('text:shieldPrompt', { userPrompt: userPrompt.slice(0, 10000), documents: documents.map(doc => doc.slice(0, 10000)) });
      return { user: body.userPromptAnalysis?.attackDetected === true, documents: (body.documentsAnalysis ?? []).map(item => item.attackDetected === true) };
    },
    async moderate(text) {
      const body = await post('text:analyze', { text: text.slice(0, 10000), outputType: 'FourSeverityLevels' });
      const severities = Object.fromEntries((body.categoriesAnalysis ?? []).map(item => [item.category, item.severity]));
      return { severities, blocked: Object.values(severities).some(value => value >= severityLimit) };
    },
  };
}

// Key Vault secret read with a cache TTL: a rotated secret is picked up within the TTL without a redeploy.
export function createSecretCache({ vaultUri, name, ttlMs, now = Date.now }) {
  let cached = null;
  return {
    ttlMs,
    async get() {
      if (cached && now() - cached.at < ttlMs) return cached;
      const body = expectOk('keyvault', await call('keyvault', vaultUri, `secrets/${name}?api-version=7.4`, { scope: 'https://vault.azure.net/.default', method: 'GET', retry: { attempts: 2 } }));
      cached = { value: body.value, version: body.id.split('/').pop(), at: now() };
      return cached;
    },
  };
}

// Cosmos DB for NoSQL data plane with Entra tokens. Items are scoped by partition key on every call.
export function createCosmosContainer({ endpoint, database, container }) {
  const send = async (method, path, partitionKey, { body, query, headers = {} } = {}) => {
    const token = await tokenFor('https://cosmos.azure.com/.default');
    return jsonExchange({ service: 'cosmos', url: new URL(path, endpoint).href, host: process.env.COSMOS_HOST, method, timeoutMs: 15000,
      body: body ?? query, headers: { authorization: encodeURIComponent(`type=aad&ver=1.0&sig=${token}`), 'x-ms-date': new Date().toUTCString(), 'x-ms-version': '2018-12-31',
        ...(partitionKey === undefined ? {} : { 'x-ms-documentdb-partitionkey': JSON.stringify([partitionKey]) }),
        ...(query ? { 'x-ms-documentdb-isquery': 'True', 'content-type': 'application/query+json', 'x-ms-max-item-count': '100' } : {}), ...headers } });
  };
  const docs = `dbs/${database}/colls/${container}/docs`;
  return {
    create: (partitionKey, item) => send('POST', docs, partitionKey, { body: item }),
    read: (partitionKey, id) => send('GET', `${docs}/${encodeURIComponent(id)}`, partitionKey),
    remove: async (partitionKey, id) => {
      const response = await send('DELETE', `${docs}/${encodeURIComponent(id)}`, partitionKey);
      if (![204, 404].includes(response.status)) throw new ServiceError('cosmos', response.status, response.body?.code, 'delete failed');
    },
    async query(partitionKey, query) {
      const response = await send('POST', docs, partitionKey, { query });
      return expectOk('cosmos', response).Documents;
    },
  };
}

// Calls another workload's API with this identity's token for the shared API audience.
export function serviceClient({ name, base, audience, timeoutMs = 30000 }) {
  return (method, path, { body, correlationId, headers, retry = { attempts: 1 } } = {}) =>
    call(name, base, path, { scope: `${audience}/.default`, method, body, correlationId, headers, timeoutMs, retry });
}

// MCP client over streamable HTTP (JSON-RPC). Responses may be JSON or a single server-sent event.
export function createMcpClient({ url, audience, timeoutMs = 30000, getToken = tokenFor }) {
  let session = null, id = 0;
  const post = async (message, { token } = {}) => {
    const target = new URL(url);
    const payload = Buffer.from(JSON.stringify(message));
    const auth = token === undefined ? `Bearer ${await getToken(`${audience}/.default`)}` : token;
    return new Promise((resolve, reject) => {
      const req = (target.protocol === 'https:' ? httpsRequest : httpRequest)(target, { method: 'POST', signal: AbortSignal.timeout(timeoutMs),
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'content-length': payload.length, ...traceHeaders(),
          ...(process.env.MCP_HOST ? { host: process.env.MCP_HOST } : {}), ...(auth ? { authorization: auth } : {}), ...(session ? { 'mcp-session-id': session } : {}) } }, res => {
        const chunks = []; res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if (res.headers['mcp-session-id']) session = res.headers['mcp-session-id'];
          const data = /text\/event-stream/.test(res.headers['content-type'] ?? '') ? text.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trim()).at(-1) : text;
          let body = null; try { body = data ? JSON.parse(data) : null; } catch { body = { raw: text.slice(0, 300) }; }
          resolve({ status: res.statusCode, body });
        });
      });
      req.on('error', reject); req.end(payload);
    });
  };
  const rpc = async (method, params, options, renewed = false) => {
    const response = await post({ jsonrpc: '2.0', id: ++id, method, params }, options);
    // A restarted MCP host no longer knows the session: start a new one and retry once. Tool errors come
    // back as JSON-RPC errors, so only transport failures without a JSON-RPC body are retried.
    if (session !== null && !renewed && method !== 'initialize' && (response.status === 404 || response.status >= 500 && !response.body?.jsonrpc)) {
      session = null; await ready();
      return rpc(method, params, options, true);
    }
    if (response.status !== 200 || response.body?.error) throw new ServiceError('mcp', response.status, response.body?.error?.code, response.body?.error?.message ?? 'mcp call failed');
    return response.body.result;
  };
  const ready = async () => {
    if (session !== null) return;
    await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'support-agent', version: '1.0.0' } });
    session ??= '';
    await post({ jsonrpc: '2.0', method: 'notifications/initialized' });
  };
  return {
    async listTools() { await ready(); return (await rpc('tools/list', {})).tools; },
    async callTool(name, args) {
      await ready();
      const result = await rpc('tools/call', { name, arguments: args });
      const text = result.structuredContent ? JSON.stringify(result.structuredContent) : (result.content ?? []).filter(part => part.type === 'text').map(part => part.text).join('');
      // A tool that failed inside the host returns an error text (isError) rather than the tool's JSON result.
      try { return JSON.parse(text); } catch { throw new ServiceError('mcp', 502, 'ToolError', 'tool invocation failed'); }
    },
    // Raw probes for auth checks: status of an initialize call with a given Authorization value (or none).
    async probe(authorization) { session = null; const response = await post({ jsonrpc: '2.0', id: ++id, method: 'tools/list', params: {} }, { token: authorization ?? '' }); return response.status; },
    reset() { session = null; },
  };
}
