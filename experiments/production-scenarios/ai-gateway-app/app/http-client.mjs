import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';

// Captures status, every response header except cookies, the raw text (needed for SSE) and parsed JSON.
export function exchange(url, { method = 'GET', body, headers = {}, timeoutMs = 120000, maxBytes = 4 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const payload = body === undefined ? undefined : Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    const send = target.protocol === 'https:' ? httpsRequest : httpRequest;
    const startedAt = Date.now();
    const req = send(target, { method, agent: false, signal: AbortSignal.timeout(timeoutMs), headers: {
      accept: 'application/json, text/event-stream', ...(payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {}), ...headers } }, res => {
      const chunks = []; let bytes = 0;
      res.on('data', chunk => { bytes += chunk.length; if (bytes > maxBytes) res.destroy(new Error('response too large')); else chunks.push(chunk); });
      res.on('error', reject);
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let parsed = null;
        try { parsed = text ? JSON.parse(text) : null; } catch { parsed = null; }
        const kept = Object.fromEntries(Object.entries(res.headers).filter(([name]) => !['set-cookie'].includes(name)));
        resolve({ status: res.statusCode, headers: kept, text, body: parsed, startedAt, endedAt: Date.now(), ms: Date.now() - startedAt });
      });
    });
    req.on('error', reject);
    req.end(payload);
  });
}

// Parses an OpenAI-style server-sent event stream into its JSON data frames and the terminator.
export function parseEventStream(text) {
  const frames = [];
  let done = false, malformed = 0;
  for (const block of String(text ?? '').split(/\r?\n\r?\n/)) {
    const data = block.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
    if (!data) continue;
    if (data === '[DONE]') { done = true; continue; }
    try { frames.push(JSON.parse(data)); } catch { malformed++; }
  }
  return { frames, done, malformed };
}
