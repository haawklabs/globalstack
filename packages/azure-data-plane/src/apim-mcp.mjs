import { randomUUID } from 'node:crypto';
import { backendFailureMessage, backendTarget } from './backend-proxy.mjs';
import { readStream, sendUpstream } from './apim-ai-gateway.mjs';
import { withoutTrailing } from '../../core/src/trim-run.mjs';
import { parseBoundedJson } from '../../core/src/json-limits.mjs';

// Streamable HTTP MCP server for an API of type 'mcp' that exposes REST operations as tools.
// Served at /{api-path}/mcp; the MCP API's inbound policies (for example validate-jwt) run first.
// Each mcpTools entry is { name, description, operationId } where operationId names a REST
// operation (an ARM id ending in /apis/{api}/operations/{operation}, or the operation name).

const latestProtocol = '2025-06-18';
const supportedProtocols = new Set(['2024-11-05', '2025-03-26', latestProtocol]);
const notFound = { statusCode: 404, message: 'Resource not found' };

function send(res, status, body, headers = {}) {
  const payload = body === undefined ? '' : JSON.stringify(body);
  res.writeHead(status, Object.fromEntries(Object.entries({ ...(payload ? { 'content-type': 'application/json' } : {}), 'content-length': Buffer.byteLength(payload), ...headers })
    .filter(([, value]) => value !== null)));
  res.end(payload);
}

function sendRpc(req, res, message, headers = {}) {
  const accept = String(req.headers.accept ?? '');
  if (accept.includes('text/event-stream') && !accept.includes('application/json')) {
    const payload = `event: message\ndata: ${JSON.stringify(message)}\n\n`;
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'content-length': Buffer.byteLength(payload), ...headers });
    return res.end(payload);
  }
  return send(res, 200, message, headers);
}

function resolveTool(service, api, tool) {
  const match = /apis\/([^/]+)\/operations\/([^/]+)\/?$/i.exec(String(tool.operationId ?? ''));
  for (const candidate of service.apis.values()) {
    if (candidate === api || match && candidate.apiId.toLowerCase() !== match[1].toLowerCase()) continue;
    const operationId = match ? match[2] : tool.operationId;
    const operation = [...candidate.operations.values()].find(item => item.operationId?.toLowerCase() === String(operationId).toLowerCase());
    if (operation) return { sourceApi: candidate, operation };
  }
  return null;
}

function inputSchema(operation) {
  const properties = {}, required = [];
  const [path, query] = operation.urlTemplate.split('?');
  const described = Object.fromEntries((operation.templateParameters ?? []).map(item => [item.name, item]));
  for (const [, name] of path.matchAll(/\{([^{}*]+)\}/g)) {
    properties[name] = { type: described[name]?.type ?? 'string', ...(described[name]?.description ? { description: described[name].description } : {}) };
    required.push(name);
  }
  for (const [name] of new URLSearchParams(query ?? '')) properties[name] ??= { type: 'string' };
  for (const item of operation.request?.queryParameters ?? []) {
    properties[item.name] ??= { type: item.type ?? 'string', ...(item.description ? { description: item.description } : {}) };
    if (item.required) required.push(item.name);
  }
  if (['POST', 'PUT', 'PATCH'].includes(operation.method)) properties.body = { type: 'object', description: 'Request body sent as JSON.' };
  return { type: 'object', properties, ...(required.length ? { required: [...new Set(required)] } : {}) };
}

function tools(service, api) {
  return (api.properties.mcpTools ?? []).map(tool => ({ tool, resolved: resolveTool(service, api, tool) })).filter(item => item.resolved)
    .map(({ tool, resolved }) => ({ name: tool.name, description: tool.description ?? resolved.operation.description ?? resolved.operation.displayName ?? '',
      inputSchema: inputSchema(resolved.operation) }));
}

async function callTool(router, service, api, params, gatewayHost) {
  const tool = (api.properties.mcpTools ?? []).find(item => item.name === params?.name);
  const resolved = tool && resolveTool(service, api, tool);
  if (!resolved) return { error: { code: -32602, message: `Unknown tool: ${params?.name}` } };
  const { sourceApi, operation } = resolved, args = params.arguments ?? {};
  const [templatePath, templateQuery] = operation.urlTemplate.split('?');
  const missing = [...templatePath.matchAll(/\{([^{}*]+)\}/g)].map(match => match[1]).filter(name => args[name] === undefined);
  if (missing.length) return { error: { code: -32602, message: `Missing required arguments: ${missing.join(', ')}` } };
  const path = templatePath.replace(/\{([^{}*]+)\}/g, (_, name) => encodeURIComponent(String(args[name])));
  const incoming = new URL(`http://local/${sourceApi.path ? `${sourceApi.path}` : ''}${path}`.replace(/([^:])\/\/+/g, '$1/'));
  const queryNames = new Set([...new URLSearchParams(templateQuery ?? '')].map(([name]) => name).concat((operation.request?.queryParameters ?? []).map(item => item.name)));
  for (const name of queryNames) if (args[name] !== undefined) incoming.searchParams.set(name, String(args[name]));
  let target;
  try { target = backendTarget(sourceApi.properties.serviceUrl, sourceApi.path, incoming); }
  catch { return { result: { content: [{ type: 'text', text: 'The tool backend URL is not configured.' }], isError: true } }; }
  const body = args.body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(args.body));
  const headers = { host: target.host, accept: 'application/json', 'x-globalstack-hop': 'gateway', ...(body.length ? { 'content-type': 'application/json' } : {}) };
  // The source REST API's authentication-managed-identity applies to tool calls, as for direct calls to that API.
  const identity = router.effectiveInbound(service, sourceApi.apiId).find(policy => policy.kind === 'authentication-managed-identity');
  const resolvedTarget = router.proxyOptions.resolveBackend?.(target), started = Date.now();
  try {
    if (identity && router.managedIdentityToken) headers.authorization = `Bearer ${await router.managedIdentityToken({ resource: identity.resource, clientId: identity.clientId, serviceName: service.serviceName })}`;
    const response = await sendUpstream(resolvedTarget ?? target, { method: operation.method === '*' ? 'GET' : operation.method, headers, body, timeoutMs: 300000,
      outbound: resolvedTarget ? null : { feature: 'apiManagement', resourceId: `service/${service.serviceName}/apis/${sourceApi.apiId}` } });
    const text = (await readStream(response)).toString('utf8');
    router.proxyOptions.flow?.record({ from: gatewayHost, to: target.host, kind: 'gateway-backend', method: operation.method, path: target.pathname, status: response.statusCode, ms: Date.now() - started });
    return { result: { content: [{ type: 'text', text }], isError: response.statusCode >= 400 } };
  } catch (error) {
    return { result: { content: [{ type: 'text', text: backendFailureMessage(error, 'The tool backend could not be reached.') }], isError: true } };
  }
}

export async function handleMcp(router, req, res, { service, api, url, method, gatewayHost, subscription = {} }) {
  const suffix = withoutTrailing(url.pathname.slice(api.path ? api.path.length + 1 : 0), '/');
  if (suffix.toLowerCase() !== '/mcp') return send(res, 404, notFound);
  const request = { headers: req.headers, ...subscription, ip: req.socket.remoteAddress, contentLength: Number(req.headers['content-length'] ?? 0), apiId: api.apiId };
  const outcome = await router.runInbound(router.effectiveInbound(service, api.apiId, { productId: subscription.productId }), request);
  if (outcome.response) {
    const headers = outcome.error ? router.errorHeaders(service, api.apiId, { productId: subscription.productId }, request)(outcome.response.headers) : outcome.response.headers;
    return send(res, outcome.response.status, outcome.response.body, headers);
  }
  if (method === 'DELETE') return send(res, 200);
  if (method !== 'POST') return send(res, 405, undefined, { allow: 'POST, DELETE' });
  let message;
  try { message = parseBoundedJson((await readStream(req, 4 * 1024 * 1024)).toString('utf8')); }
  catch { return send(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); }
  if (!message || typeof message !== 'object' || Array.isArray(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
    return send(res, 400, { jsonrpc: '2.0', id: message?.id ?? null, error: { code: -32600, message: 'Invalid Request' } });
  }
  if (message.id === undefined) return send(res, 202);
  const reply = body => sendRpc(req, res, { jsonrpc: '2.0', id: message.id, ...body });
  if (message.method === 'initialize') {
    const requested = message.params?.protocolVersion;
    return sendRpc(req, res, { jsonrpc: '2.0', id: message.id, result: { protocolVersion: supportedProtocols.has(requested) ? requested : latestProtocol,
      capabilities: { tools: { listChanged: false } }, serverInfo: { name: api.properties.displayName ?? api.apiId, version: '1.0.0' } } },
    { 'mcp-session-id': randomUUID() });
  }
  if (message.method === 'ping') return reply({ result: {} });
  if (message.method === 'tools/list') return reply({ result: { tools: tools(service, api) } });
  if (message.method === 'tools/call') return reply(await callTool(router, service, api, message.params, gatewayHost));
  return reply({ error: { code: -32601, message: `Method not found: ${message.method}` } });
}
