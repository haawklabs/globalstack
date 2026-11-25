import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';

// One image, three roles chosen by STUB_ROLE:
//   fault      OpenAI-compatible backend that answers deterministically or fails on command (503, 429 + Retry-After, 500)
//   candidate  OpenAI-compatible candidate model with fixed wrong (or, when promoted, correct) eval answers
//   inventory  internal REST API exposed through APIM as an MCP server
// Model and inventory routes require the gateway's managed-identity token; /control needs the run's control key.
const words = text => String(text ?? '').trim().split(/\s+/).filter(Boolean).length;
const normalize = value => String(value ?? '').trim().toLowerCase().replace(/\.$/, '');
export const inventorySeed = () => new Map([
  ['SKU-100', { sku: 'SKU-100', name: 'Thermal printer paper', quantity: 40 }],
  ['SKU-200', { sku: 'SKU-200', name: 'Barcode scanner', quantity: 12 }],
  ['SKU-300', { sku: 'SKU-300', name: 'Shipping labels', quantity: 300 }],
  ['SKU-400', { sku: 'SKU-400', name: 'Packing tape', quantity: 75 }],
  ['SKU-500', { sku: 'SKU-500', name: 'Label printer', quantity: 3 }],
]);

export function createStub({ role, name = role, evalSet = { items: [] }, checkToken = null, controlKey = '', initial = {}, broken = false, log = () => {} }) {
  if (!['fault', 'candidate', 'inventory'].includes(role)) throw new Error(`Unknown STUB_ROLE ${role}`);
  const answers = new Map(evalSet.items.map(item => [normalize(item.prompt), item]));
  const state = { mode: initial.mode ?? 'none', retryAfter: Number(initial.retryAfter ?? 20), quality: initial.quality ?? 'bad', counter: 0, calls: {}, lastAuth: null, apiKeyHeaderSeen: false };
  const inventory = inventorySeed();
  let reservations = 0;
  const send = (res, status, body, headers = {}) => {
    const text = JSON.stringify(body);
    res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text), ...headers });
    res.end(text);
  };
  const readJson = req => new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', chunk => { size += chunk.length; if (size > 1048576) req.destroy(); else chunks.push(chunk); });
    req.on('end', () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch { reject(Object.assign(new Error('invalid json'), { status: 400 })); } });
    req.on('error', reject);
  });
  const controlAllowed = req => {
    const given = Buffer.from(String(req.headers['x-stub-control-key'] ?? '')), expected = Buffer.from(controlKey);
    return controlKey.length >= 16 && given.length === expected.length && timingSafeEqual(given, expected);
  };
  const answerFor = prompt => {
    const item = answers.get(normalize(prompt));
    if (item) return role === 'candidate' && state.quality === 'good' ? item.expected : role === 'candidate' ? item.wrong : item.expected;
    return `${name} reply ${createHash('sha256').update(String(prompt)).digest('hex').slice(0, 12)}`;
  };
  const failure = res => {
    if (state.mode === '503') return send(res, 503, { error: { code: 'ServiceUnavailable', message: 'The fault stub is returning 503 on command.' } }), true;
    if (state.mode === '429') return send(res, 429, { error: { code: '429', message: `Rate limit reached. Please retry after ${state.retryAfter} seconds.` } }, { 'retry-after': String(state.retryAfter) }), true;
    if (state.mode === '500') return send(res, 500, { error: { code: 'InternalServerError', message: 'The stub is returning 500 on command.' } }), true;
    return false;
  };
  const chat = (res, deployment, body) => {
    const messages = Array.isArray(body.messages) ? body.messages : [];
    const prompt = [...messages].reverse().find(message => message.role === 'user')?.content ?? '';
    const content = answerFor(typeof prompt === 'string' ? prompt : JSON.stringify(prompt));
    const usage = { prompt_tokens: messages.reduce((sum, message) => sum + words(typeof message.content === 'string' ? message.content : JSON.stringify(message.content)), 0) + 1, completion_tokens: words(content) };
    usage.total_tokens = usage.prompt_tokens + usage.completion_tokens;
    const id = `chatcmpl-stub-${name}-${state.counter}`, created = 1767225600 + state.counter, model = `${name}-${deployment}`;
    const headers = { 'x-stub-deployment': `${name}:${deployment}`, 'x-stub-call': String(state.counter) };
    if (!body.stream) return send(res, 200, { id, object: 'chat.completion', created, model, choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }], usage }, headers);
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', ...headers });
    const frame = value => res.write(`data: ${JSON.stringify(value)}\n\n`);
    const chunk = (delta, finish = null) => ({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta, finish_reason: finish }], ...(body.stream_options?.include_usage ? { usage: null } : {}) });
    frame(chunk({ role: 'assistant', content: '' }));
    for (const part of content.split(/(?<= )/)) frame(chunk({ content: part }));
    frame(chunk({}, 'stop'));
    if (body.stream_options?.include_usage) frame({ id, object: 'chat.completion.chunk', created, model, choices: [], usage });
    res.end('data: [DONE]\n\n');
  };
  const embeddings = (res, deployment, body) => {
    const inputs = Array.isArray(body.input) ? body.input : [body.input ?? ''];
    const dimensions = Number(body.dimensions ?? 8);
    const data = inputs.map((text, index) => {
      const digest = createHash('sha256').update(String(text)).digest();
      return { object: 'embedding', index, embedding: Array.from({ length: dimensions }, (_, i) => (digest[i % digest.length] - 128) / 128) };
    });
    const tokens = inputs.reduce((sum, text) => sum + words(text), 0);
    send(res, 200, { object: 'list', data, model: `${name}-${deployment}`, usage: { prompt_tokens: tokens, total_tokens: tokens } }, { 'x-stub-deployment': `${name}:${deployment}` });
  };
  const inventoryRoute = async (req, res, path) => {
    if (req.method === 'GET' && path === '/inventory/items') return send(res, 200, { items: [...inventory.values()] });
    const item = /^\/inventory\/items\/([A-Za-z0-9-]+)$/.exec(path);
    if (req.method === 'GET' && item) return inventory.has(item[1]) ? send(res, 200, inventory.get(item[1])) : send(res, 404, { error: 'not-found', sku: item[1] });
    if (req.method === 'POST' && path === '/inventory/reservations') {
      const body = await readJson(req);
      const stock = inventory.get(body.sku), quantity = Number(body.quantity);
      if (!stock || !Number.isInteger(quantity) || quantity < 1) return send(res, 400, { error: 'invalid-reservation' });
      if (stock.quantity < quantity) return send(res, 409, { error: 'insufficient-stock', available: stock.quantity });
      stock.quantity -= quantity;
      return send(res, 201, { reservationId: `RES-${String(++reservations).padStart(4, '0')}`, sku: stock.sku, quantity, remaining: stock.quantity });
    }
    return send(res, 404, { error: 'not-found' });
  };
  const handler = async (req, res) => {
    const url = new URL(req.url, 'http://stub'), path = url.pathname;
    try {
      if (path === '/healthz') return broken ? send(res, 500, { status: 'broken', role }) : send(res, 200, { status: 'ok', role, name, revision: process.env.APP_REVISION ?? null });
      if (path.startsWith('/control')) {
        if (!controlAllowed(req)) return send(res, 401, { error: 'control-key-required' });
        if (req.method === 'GET' && path === '/control/state') return send(res, 200, { role, name, mode: state.mode, quality: state.quality, retryAfter: state.retryAfter, total: state.counter, calls: state.calls, lastAuth: state.lastAuth, apiKeyHeaderSeen: state.apiKeyHeaderSeen });
        if (req.method === 'POST' && path === '/control') {
          const body = await readJson(req);
          if (body.mode !== undefined) { if (!['none', '503', '429', '500'].includes(body.mode)) return send(res, 400, { error: 'invalid-mode' }); state.mode = body.mode; }
          if (body.quality !== undefined) { if (!['good', 'bad'].includes(body.quality)) return send(res, 400, { error: 'invalid-quality' }); state.quality = body.quality; }
          if (body.retryAfter !== undefined) state.retryAfter = Number(body.retryAfter);
          if (body.reset) { state.counter = 0; state.calls = {}; state.lastAuth = null; state.apiKeyHeaderSeen = false; }
          log({ event: 'stub.control', mode: state.mode, quality: state.quality });
          return send(res, 200, { mode: state.mode, quality: state.quality, retryAfter: state.retryAfter });
        }
        return send(res, 404, { error: 'not-found' });
      }
      if (broken) return send(res, 500, { error: 'broken-revision' });
      if (req.headers['api-key']) state.apiKeyHeaderSeen = true;
      if (checkToken) {
        const verdict = await checkToken(req.headers.authorization);
        state.lastAuth = { ok: verdict.ok, reason: verdict.reason ?? null, audience: verdict.audience ?? null };
        if (!verdict.ok) return send(res, verdict.status ?? 401, { error: 'unauthorized', reason: verdict.reason });
      }
      if (role === 'inventory') return await inventoryRoute(req, res, path);
      const model = /^\/openai\/deployments\/([A-Za-z0-9._-]+)\/(chat\/completions|embeddings)$/.exec(path);
      if (req.method !== 'POST' || !model) return send(res, 404, { error: { code: 'DeploymentNotFound', message: 'Unknown route.' } });
      const body = await readJson(req);
      state.counter++;
      state.calls[model[1]] = (state.calls[model[1]] ?? 0) + 1;
      log({ event: 'stub.call', deployment: model[1], operation: model[2], call: state.counter, mode: state.mode, correlation: req.headers['x-correlation-id'] ?? null });
      if (failure(res)) return;
      return model[2] === 'embeddings' ? embeddings(res, model[1], body) : chat(res, model[1], body);
    } catch (error) {
      if (!res.headersSent) send(res, error.status ?? 500, { error: error.status ? error.message : 'stub-error' });
      else res.end();
    }
  };
  return { handler, state, server: () => createServer(handler) };
}
