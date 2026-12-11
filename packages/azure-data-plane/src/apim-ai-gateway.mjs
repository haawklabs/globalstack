import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { outboundRequest } from './outbound-policy.mjs';

// Helpers for the local APIM AI gateway: LLM payload parsing, backend pools with circuit breakers,
// the in-process semantic cache and the upstream call used when a request body must be buffered.

const textOfContent = content => typeof content === 'string' ? content
  : Array.isArray(content) ? content.map(part => typeof part === 'string' ? part : part?.text ?? '').join('\n') : '';

export function promptMessages(json, { ignoreSystem = false } = {}) {
  if (!json || typeof json !== 'object') return null;
  if (Array.isArray(json.messages)) {
    return json.messages.filter(message => !(ignoreSystem && ['system', 'developer'].includes(message?.role)))
      .map(message => ({ role: message?.role, text: textOfContent(message?.content) }));
  }
  if (json.input !== undefined) {
    const items = [...(typeof json.instructions === 'string' ? [{ role: 'system', content: json.instructions }] : []), ...[json.input].flat()];
    return items.map(item => typeof item === 'string' ? { role: 'user', text: item }
      : { role: item?.role ?? (item?.type === 'function_call_output' ? 'tool' : 'user'), text: textOfContent(item?.content ?? item?.output) })
      .filter(message => !(ignoreSystem && ['system', 'developer'].includes(message.role)));
  }
  if (json.prompt !== undefined) return [json.prompt].flat().map(text => ({ role: 'user', text: String(text) }));
  return null;
}

// Rough prompt estimate (about four characters per token plus per-message overhead), used only when
// estimate-prompt-tokens is true or a stream reports no usage.
export function estimateTokens(text) {
  return Math.ceil(String(text ?? '').length / 4);
}
export function estimatePromptTokens(json) {
  const messages = promptMessages(json) ?? [];
  return messages.reduce((total, message) => total + 4 + estimateTokens(message.text), messages.length ? 3 : 0);
}

export function usageOf(json) {
  const usage = json?.usage;
  if (!usage || typeof usage !== 'object') return null;
  const prompt = Number(usage.prompt_tokens ?? usage.input_tokens ?? 0), completion = Number(usage.completion_tokens ?? usage.output_tokens ?? 0);
  const total = Number(usage.total_tokens ?? prompt + completion);
  return { prompt, completion, total };
}

// Accumulates a server-sent event stream: completion text, the include_usage chunk and the model name.
export function createStreamAccumulator() {
  let buffer = '', text = '', usage = null, model;
  const consume = line => {
    if (!line.startsWith('data:')) return;
    const data = line.slice(5).trim();
    if (!data || data === '[DONE]') return;
    let event; try { event = JSON.parse(data); } catch { return; }
    model ??= event.model ?? event.response?.model;
    usage = usageOf(event) ?? usageOf(event.response) ?? usage;
    for (const choice of event.choices ?? []) text += textOfContent(choice?.delta?.content ?? choice?.text ?? '');
    if (typeof event.delta === 'string') text += event.delta;
  };
  return {
    push(chunk) {
      buffer += chunk.toString('utf8');
      const lines = buffer.split(/\r?\n/); buffer = lines.pop();
      lines.forEach(consume);
    },
    finish() { if (buffer) consume(buffer); buffer = ''; return { text, usage, model }; },
  };
}

export function responseText(json) {
  if (!json || typeof json !== 'object') return '';
  if (Array.isArray(json.choices)) return json.choices.map(choice => textOfContent(choice?.message?.content ?? choice?.text ?? '')).join('\n');
  if (Array.isArray(json.output)) return json.output.flatMap(item => item?.content ?? []).map(part => part?.text ?? '').join('\n');
  return '';
}

export function parseDuration(value, fallbackMs = 0) {
  const match = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/.exec(String(value ?? ''));
  if (!match || value === 'P' || value === 'PT') return fallbackMs;
  const [, days = 0, hours = 0, minutes = 0, seconds = 0] = match;
  return (((Number(days) * 24 + Number(hours)) * 60 + Number(minutes)) * 60 + Number(seconds)) * 1000;
}

export function retryAfterMs(value, now) {
  if (value === undefined || value === null || value === '') return null;
  const text = String(value).trim();
  if (/^\d+$/.test(text)) return Number(text) * 1000;
  const date = Date.parse(text);
  return Number.isNaN(date) ? null : Math.max(0, date - now);
}

const lastSegment = id => String(id ?? '').split('/').filter(Boolean).at(-1)?.toLowerCase();

// Backend pools route to the lowest priority number first, then by weight (smooth weighted
// round-robin, so shares are exact over a stream), skipping backends whose circuit is open.
export class BackendRegistry {
  constructor({ now = Date.now } = {}) {
    this.now = now;
    this.breakers = new Map();
    this.rotation = new Map();
  }

  breaker(serviceName, backendName) {
    const key = `${serviceName}/${backendName}`;
    if (!this.breakers.has(key)) this.breakers.set(key, { failures: [], requests: [], openUntil: 0 });
    return this.breakers.get(key);
  }

  isOpen(serviceName, backendName) {
    return this.breaker(serviceName, backendName).openUntil > this.now();
  }

  select(service, backendId) {
    const name = lastSegment(backendId), backend = service.backends?.get(name);
    if (!backend) return { failure: { status: 500, body: { statusCode: 500, message: 'Internal server error' }, reason: `Backend '${backendId}' was not found.` } };
    if (String(backend.type ?? 'Single').toLowerCase() !== 'pool') {
      if (this.isOpen(service.serviceName, name)) return { failure: unavailable(backend.circuitBreaker?.rules?.[0]?.failureResponse?.statusCode) };
      return { backend: { name, ...backend } };
    }
    const members = (backend.pool?.services ?? []).map(member => ({ name: lastSegment(member.id), priority: Number(member.priority ?? 0),
      weight: member.weight === undefined ? 1 : Number(member.weight) }))
      .filter(member => service.backends.get(member.name) && !this.isOpen(service.serviceName, member.name));
    if (!members.length) return { failure: unavailable(backend.pool?.failureResponse?.statusCode) };
    const best = Math.min(...members.map(member => member.priority));
    let group = members.filter(member => member.priority === best);
    if (group.every(member => member.weight <= 0)) group = group.map(member => ({ ...member, weight: 1 }));
    else group = group.filter(member => member.weight > 0);
    const rotationKey = `${service.serviceName}/${name}`, current = this.rotation.get(rotationKey) ?? new Map();
    this.rotation.set(rotationKey, current);
    const total = group.reduce((sum, member) => sum + member.weight, 0);
    let chosen;
    for (const member of group) {
      current.set(member.name, (current.get(member.name) ?? 0) + member.weight);
      if (!chosen || current.get(member.name) > current.get(chosen.name)) chosen = member;
    }
    current.set(chosen.name, current.get(chosen.name) - total);
    return { backend: { name: chosen.name, pool: name, ...service.backends.get(chosen.name) } };
  }

  // Records one backend outcome against the backend's circuit breaker rule (Azure allows one rule).
  report(service, backendName, { status, retryAfter, error }) {
    const rule = service.backends?.get(backendName)?.circuitBreaker?.rules?.[0];
    if (!rule) return;
    const condition = rule.failureCondition ?? {}, state = this.breaker(service.serviceName, backendName), now = this.now();
    const interval = parseDuration(condition.interval, 60000);
    const ranges = condition.statusCodeRanges ?? [];
    const failed = error ? (condition.errorReasons?.length ?? 0) > 0 || !ranges.length
      : ranges.some(range => status >= Number(range.min) && status <= Number(range.max));
    state.requests = state.requests.filter(time => time > now - interval); state.requests.push(now);
    state.failures = state.failures.filter(time => time > now - interval);
    if (!failed) return;
    state.failures.push(now);
    const count = Number(condition.count ?? 1), percentage = Number(condition.percentage ?? 0);
    const tripped = percentage > 0 ? state.failures.length >= count && state.failures.length * 100 / state.requests.length >= percentage
      : state.failures.length >= count;
    if (!tripped) return;
    const fromHeader = rule.acceptRetryAfter ? retryAfterMs(retryAfter, now) : null;
    state.openUntil = now + (fromHeader ?? parseDuration(rule.tripDuration, 60000));
    state.failures = []; state.requests = [];
  }
}

// Azure documents a 503 Service Unavailable for open circuits; the body is not documented.
function unavailable(statusCode) {
  const status = Number(statusCode) >= 100 ? Number(statusCode) : 503;
  return { status, body: { statusCode: status, message: 'Service Unavailable' } };
}

const cosine = (left, right) => {
  let dot = 0, a = 0, b = 0;
  for (let index = 0; index < Math.min(left.length, right.length); index++) { dot += left[index] * right[index]; a += left[index] ** 2; b += right[index] ** 2; }
  return a && b ? dot / Math.sqrt(a * b) : 0;
};

// In-process stand-in for the Redis-backed semantic cache, keyed by the APIM cache resource.
// The score is a vector distance (1 - cosine similarity): lower thresholds are stricter, as on Azure.
export class SemanticCacheStore {
  constructor({ now = Date.now, maxEntries = 5000 } = {}) {
    this.now = now; this.maxEntries = maxEntries; this.caches = new Map();
  }

  entries(cacheKey) {
    if (!this.caches.has(cacheKey)) this.caches.set(cacheKey, []);
    const now = this.now(), list = this.caches.get(cacheKey).filter(entry => entry.expiresAt > now);
    this.caches.set(cacheKey, list);
    return list;
  }

  lookup(cacheKey, partition, vector, threshold) {
    let best = null;
    for (const entry of this.entries(cacheKey)) {
      if (entry.partition !== partition) continue;
      const score = 1 - cosine(entry.vector, vector);
      if (score <= threshold + 1e-9 && (!best || score < best.score)) best = { score, entry };
    }
    return best;
  }

  store(cacheKey, partition, vector, response, durationSeconds) {
    const list = this.entries(cacheKey);
    list.push({ partition, vector, response, expiresAt: this.now() + durationSeconds * 1000 });
    if (list.length > this.maxEntries) list.shift();
  }

  clear(cacheKey) { this.caches.delete(cacheKey); }
}

// Sends a buffered request upstream and resolves once response headers arrive. `outbound` ({ feature, resourceId })
// sends it through the outbound policy; without it the target is one the emulator chose itself.
export function sendUpstream(target, { method, headers, body, timeoutMs = 300000, outbound = null }) {
  return new Promise((resolve, reject) => {
    const request = outbound ? outboundRequest : target.protocol === 'https:' ? httpsRequest : httpRequest;
    const upstream = request(target, { method, headers: { ...headers, 'content-length': body?.length ?? 0 }, ...(outbound ? { outbound } : {}) }, resolve);
    upstream.setTimeout(timeoutMs, () => upstream.destroy(Object.assign(new Error('Backend timeout'), { code: 'BackendTimeout' })));
    upstream.once('error', reject);
    upstream.end(body);
  });
}

export async function readStream(stream, maxBytes = 32 * 1024 * 1024) {
  const chunks = []; let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > maxBytes) throw Object.assign(new Error('Body too large'), { code: 'TooLarge' });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
