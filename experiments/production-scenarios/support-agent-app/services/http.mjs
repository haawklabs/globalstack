import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';

export class ServiceError extends Error {
  constructor(service, status, code, message, retryAfterMs) {
    super(`${service} returned ${status}${code ? ` ${code}` : ''}: ${message}`);
    Object.assign(this, { service, status, code, retryAfterMs });
  }
}

// One JSON exchange. `host` keeps Azure virtual-host routing when the endpoint is a local address.
export function jsonExchange({ service, url, host, method = 'POST', headers = {}, body, timeoutMs = 30000, maxBytes = 4 * 1024 * 1024, signal }) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password) return reject(new Error(`${service} endpoint is not allowed`));
    const payload = body === undefined ? undefined : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    const send = target.protocol === 'https:' ? httpsRequest : httpRequest;
    const req = send(target, { method, agent: false,
      signal: AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]),
      headers: { accept: 'application/json', ...(payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {}),
        ...(host ? { host } : {}), ...headers } }, res => {
      const chunks = []; let size = 0;
      res.on('data', chunk => { size += chunk.length; if (size > maxBytes) res.destroy(new Error(`${service} response exceeds ${maxBytes} bytes`)); else chunks.push(chunk); });
      res.on('error', reject);
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let parsed = null;
        try { parsed = text ? JSON.parse(text) : null; } catch { parsed = { raw: text.slice(0, 500) }; }
        resolve({ status: res.statusCode, headers: res.headers, body: parsed });
      });
    });
    // Network failures (DNS, refused connections) name the dependency so callers can report which one failed.
    req.on('error', error => reject(error.name === 'TimeoutError' || error.name === 'AbortError'
      ? Object.assign(new ServiceError(service, 0, 'Timeout', 'request timed out'), { timeout: true })
      : new ServiceError(service, 0, error.code ?? 'NetworkError', 'request failed')));
    req.end(payload);
  });
}

const retryAfter = headers => {
  const ms = Number(headers?.['retry-after-ms']); if (Number.isFinite(ms) && ms >= 0) return ms;
  const seconds = Number(headers?.['retry-after']); return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : undefined;
};

// Retries 408/429/5xx and timeouts a bounded number of times; every attempt is reported.
export async function withRetries(service, attempt, { attempts = 3, baseDelayMs = 500, maxDelayMs = 4000, retryAfterCapMs = maxDelayMs, onAttempt = () => {}, sleep } = {}) {
  const wait = sleep ?? (ms => new Promise(done => setTimeout(done, ms)));
  for (let index = 1; ; index++) {
    let response, failure;
    try { response = await attempt(); } catch (error) { failure = error; }
    const status = response?.status ?? failure?.status ?? 0;
    const retryable = failure ? (failure.timeout || ['ECONNREFUSED', 'ECONNRESET', 'EPIPE'].includes(failure.code)) : status === 408 || status === 429 || status >= 500;
    onAttempt({ service, attempt: index, status, retryable, error: failure?.message });
    if (!retryable) { if (failure) throw failure; return response; }
    if (index >= attempts) {
      if (failure) throw failure;
      const error = response.body?.error ?? {};
      throw Object.assign(new ServiceError(service, status, error.code, error.message ?? 'retries exhausted', retryAfter(response.headers)), { body: response.body });
    }
    // A wait the service asked for has its own, longer cap: retrying sooner only spends the attempts while the limit still holds.
    const asked = retryAfter(response?.headers);
    await wait(asked === undefined ? Math.min(maxDelayMs, baseDelayMs * 2 ** (index - 1)) : Math.min(retryAfterCapMs, asked));
  }
}

export function expectOk(service, response, statuses = [200]) {
  if (statuses.includes(response.status)) return response.body;
  const error = response.body?.error ?? {};
  throw new ServiceError(service, response.status, error.code, error.message ?? JSON.stringify(response.body).slice(0, 300));
}
