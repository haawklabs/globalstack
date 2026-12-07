import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

// Alternative Azure OpenAI backends: forwarding to a real deployment (proxy mode) and record/replay cassettes.
// Neither path logs request bodies or credentials, and cassettes keep only a request hash and the response.

const cognitiveScope = 'https://cognitiveservices.azure.com';
const proxyResponseHeaders = ['content-type', 'apim-request-id', 'x-request-id', 'x-ms-region'];
const cassetteHeaders = ['content-type', 'cache-control', 'x-globalstack-local-model', 'x-globalstack-content-filter-model', 'x-globalstack-backend'];

const parseJson = (text, fallback) => { try { return text ? JSON.parse(text) : fallback; } catch { return fallback; } };
const lowerKeys = object => Object.fromEntries(Object.entries(object ?? {}).map(([key, value]) => [key.toLowerCase(), value]));

/**
 * Proxy settings from the environment. GLOBALSTACK_OPENAI_PROXY_ENDPOINT applies to every OpenAI account;
 * GLOBALSTACK_OPENAI_PROXY_ACCOUNTS is JSON mapping an account subdomain to its own { endpoint, credential,
 * apiKeyEnv, clientId, deployments }. Credentials: GLOBALSTACK_OPENAI_PROXY_KEY, or
 * GLOBALSTACK_OPENAI_PROXY_CREDENTIAL=managed-identity (optionally GLOBALSTACK_OPENAI_PROXY_CLIENT_ID) for the host's identity.
 */
export function proxyConfigFromEnv(env = process.env) {
  const accounts = parseJson(env.GLOBALSTACK_OPENAI_PROXY_ACCOUNTS, {});
  const global = env.GLOBALSTACK_OPENAI_PROXY_ENDPOINT ? { endpoint: env.GLOBALSTACK_OPENAI_PROXY_ENDPOINT, apiKey: env.GLOBALSTACK_OPENAI_PROXY_KEY || undefined,
    credential: env.GLOBALSTACK_OPENAI_PROXY_CREDENTIAL || undefined, clientId: env.GLOBALSTACK_OPENAI_PROXY_CLIENT_ID || undefined,
    deployments: parseJson(env.GLOBALSTACK_OPENAI_PROXY_DEPLOYMENTS, {}) } : null;
  const perAccount = Object.fromEntries(Object.entries(accounts ?? {}).map(([subdomain, settings]) => [subdomain.toLowerCase(),
    { ...settings, apiKey: settings?.apiKeyEnv ? env[settings.apiKeyEnv] : undefined }]));
  return global || Object.keys(perAccount).length ? { ...(global ?? {}), accounts: perAccount } : null;
}

/** Cassette settings from GLOBALSTACK_OPENAI_CASSETTE_DIR and GLOBALSTACK_OPENAI_CASSETTE_MODE (record, replay or off; replay when unset). */
export function cassetteConfigFromEnv(env = process.env) {
  if (!env.GLOBALSTACK_OPENAI_CASSETTE_DIR) return null;
  const mode = String(env.GLOBALSTACK_OPENAI_CASSETTE_MODE || 'replay').toLowerCase();
  if (!['record', 'replay', 'off'].includes(mode)) throw new Error(`GLOBALSTACK_OPENAI_CASSETTE_MODE must be record, replay or off, not '${mode}'.`);
  return mode === 'off' ? null : { dir: env.GLOBALSTACK_OPENAI_CASSETTE_DIR, mode };
}

/** Collects what a handler writes so it can be stored and then sent. */
export class CapturedResponse {
  constructor() { this.statusCode = 200; this.headers = {}; this.chunks = []; this.headersSent = false; }
  writeHead(status, headers = {}) { this.statusCode = status; this.headers = { ...this.headers, ...lowerKeys(headers) }; this.headersSent = true; return this; }
  append(chunk) { if (chunk !== undefined && chunk !== null) this.chunks.push(Buffer.from(chunk)); }
  write(chunk) { this.append(chunk); return true; }
  end(chunk) { this.append(chunk); this.ended = true; }
  get body() { return Buffer.concat(this.chunks).toString('utf8'); }
  flush(res, extraHeaders = {}) {
    const body = this.body, headers = { ...this.headers, ...extraHeaders };
    if (headers['content-length'] !== undefined) headers['content-length'] = Buffer.byteLength(body);
    res.writeHead(this.statusCode, headers); res.end(body);
  }
}

export class OpenAiProxy {
  constructor(config, { fetchImpl = fetch, env = process.env, timeoutMs = 120000 } = {}) {
    this.config = config; this.fetch = fetchImpl; this.env = env; this.timeoutMs = timeoutMs; this.tokens = new Map();
  }

  /** The proxy settings that apply to an account, or null when it is served locally. */
  forAccount(account) {
    const own = this.config?.accounts?.[account.subdomain];
    if (own?.endpoint) return own;
    return this.config?.endpoint ? this.config : null;
  }

  /** Credential values to scrub from anything stored. */
  secrets() {
    return [this.config?.apiKey, ...Object.values(this.config?.accounts ?? {}).map(settings => settings.apiKey), ...[...this.tokens.values()].map(entry => entry.token)].filter(Boolean);
  }

  async managedIdentityToken(clientId) {
    const cached = this.tokens.get(clientId ?? '');
    if (cached && cached.expiresAt - 300000 > Date.now()) return cached.token;
    const { IDENTITY_ENDPOINT: endpoint, IDENTITY_HEADER: secret } = this.env;
    const client = clientId ? `&client_id=${encodeURIComponent(clientId)}` : '';
    const url = endpoint && secret ? `${endpoint}?api-version=2019-08-01&resource=${encodeURIComponent(cognitiveScope)}${client}`
      : `http://169.254.169.254/metadata/identity/oauth2/token?api-version=2018-02-01&resource=${encodeURIComponent(cognitiveScope)}${client}`;
    const response = await this.fetch(url, { headers: endpoint && secret ? { 'x-identity-header': secret } : { metadata: 'true' }, signal: AbortSignal.timeout(10000) });
    if (!response.ok) throw Object.assign(new Error('Could not get a managed identity token for the Azure OpenAI proxy endpoint.'), { proxyCredential: true });
    const body = await response.json();
    const expiresAt = body.expires_on ? Number(body.expires_on) * 1000 : Date.now() + Number(body.expires_in ?? 3600) * 1000;
    this.tokens.set(clientId ?? '', { token: body.access_token, expiresAt });
    return body.access_token;
  }

  async authHeaders(settings) {
    const credential = settings.credential ?? (settings.apiKey ? 'key' : 'managed-identity');
    if (credential === 'key') {
      if (!settings.apiKey) throw Object.assign(new Error('The Azure OpenAI proxy is set to key credentials but no key is configured.'), { proxyCredential: true });
      return { 'api-key': settings.apiKey };
    }
    return { authorization: `Bearer ${await this.managedIdentityToken(settings.clientId)}` };
  }

  /** Forwards a validated request upstream and writes the upstream answer to `res`. */
  async forward(res, settings, { method, url, body, deployment }) {
    const upstreamName = settings.deployments?.[deployment] ?? deployment;
    const path = deployment ? url.pathname.replace(/^\/openai\/deployments\/[^/]+\//, `/openai/deployments/${encodeURIComponent(upstreamName)}/`) : url.pathname;
    const forwarded = body && typeof body === 'object' && !Array.isArray(body) && typeof body.model === 'string' ? { ...body, model: upstreamName } : body;
    let response;
    try {
      const headers = { accept: 'application/json, text/event-stream', ...(await this.authHeaders(settings)), ...(forwarded !== undefined ? { 'content-type': 'application/json' } : {}) };
      response = await this.fetch(`${settings.endpoint.replace(/\/$/, '')}${path}${url.search}`, { method, headers,
        ...(forwarded !== undefined ? { body: JSON.stringify(forwarded) } : {}), signal: AbortSignal.timeout(this.timeoutMs) });
    } catch (error) {
      const code = error.proxyCredential ? 'GlobalStackProxyCredentialError' : 'GlobalStackProxyError';
      const message = error.proxyCredential ? error.message : 'The Azure OpenAI proxy endpoint could not be reached.';
      const payload = JSON.stringify({ error: { code, message } });
      res.writeHead(502, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) });
      return res.end(payload);
    }
    const headers = { 'x-globalstack-backend': 'proxy' };
    for (const name of [...proxyResponseHeaders, ...(response.status === 429 ? ['retry-after'] : [])]) {
      const value = response.headers.get(name);
      if (value !== null) headers[name] = value;
    }
    res.writeHead(response.status, headers);
    if (response.body) for await (const chunk of response.body) res.write(chunk);
    res.end();
  }
}

const canonical = value => Array.isArray(value) ? value.map(canonical)
  : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;

/** The cassette key: method, operation, deployment, response id and body, independent of key order, account and api-version. */
export function cassetteKey({ method, operation, deployment, responseId, inputItems, body }) {
  const material = canonical({ method, operation, deployment: deployment?.toLowerCase() ?? null, responseId: responseId ?? null, inputItems: Boolean(inputItems), body: body ?? null });
  return createHash('sha256').update(JSON.stringify(material)).digest('hex');
}

export class OpenAiCassette {
  constructor({ dir, mode }) { this.dir = dir; this.mode = mode; }

  path(key) { return join(this.dir, `${key}.json`); }

  async load(key) {
    try { return JSON.parse(await readFile(this.path(key), 'utf8')); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  }

  /** Stores a captured response, scrubbing any secret that appears in it. */
  async save(key, { operation, deployment }, captured, secrets = []) {
    const scrub = text => secrets.filter(secret => secret.length >= 8).reduce((out, secret) => out.split(secret).join('[redacted]'), text);
    const headers = Object.fromEntries(cassetteHeaders.filter(name => captured.headers[name] !== undefined).map(name => [name, String(captured.headers[name])]));
    const entry = { version: 1, key, operation, deployment: deployment ?? null, recordedAt: new Date().toISOString(),
      response: { status: captured.statusCode, headers, body: scrub(captured.body) } };
    await mkdir(this.dir, { recursive: true });
    const temporary = `${this.path(key)}.${randomBytes(6).toString('hex')}.tmp`;
    await writeFile(temporary, `${JSON.stringify(entry, null, 2)}\n`, { mode: 0o600 });
    await rename(temporary, this.path(key));
  }

  /** Writes a stored response, or the replay-miss error when the request was never recorded. */
  replay(res, entry, key, headers = {}) {
    if (!entry) {
      const payload = JSON.stringify({ error: { code: 'GlobalStackCassetteMiss',
        message: `No recorded response matches this request (cassette key ${key}). Record it with GLOBALSTACK_OPENAI_CASSETTE_MODE=record.` } });
      res.writeHead(404, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload), ...headers });
      return res.end(payload);
    }
    const body = entry.response.body ?? '';
    const stream = String(entry.response.headers?.['content-type'] ?? '').startsWith('text/event-stream');
    res.writeHead(entry.response.status, { ...entry.response.headers, ...(stream ? {} : { 'content-length': Buffer.byteLength(body) }), ...headers, 'x-globalstack-cassette': 'replay' });
    res.end(body);
  }
}
