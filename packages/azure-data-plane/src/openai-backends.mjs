import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { validateHeaderValue } from 'node:http';
import { mkdir, readFile, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { JsonShapeError, checkJsonShape } from '../../core/src/json-limits.mjs';
import { ResponsesEngine, openAiId } from './openai-responses.mjs';
import { AnswerTokens } from './openai-usage.mjs';

// Alternative Azure OpenAI backends: forwarding to a real deployment (proxy mode) and record/replay cassettes.
// Neither path logs request bodies or credentials, and cassettes keep only a request hash and the responses.
// Scripted answers are part of replay: rules from a file answer before the cassettes are looked up.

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

/** The most that one answer of a local model or one recording can hold. It stays far below the longest string of Node. */
export const maxAnswerBytes = 128 * 1024 ** 2;
export const answerTooLarge = () => Object.assign(new Error('The answer is larger than 128 MiB, the most that GlobalStack can send or record. Ask for fewer choices or tokens.'), { status: 502 });

/** Collects what a handler writes so it can be stored and then sent. */
export class CapturedResponse {
  constructor() { this.statusCode = 200; this.headers = {}; this.chunks = []; this.size = 0; this.headersSent = false; }
  writeHead(status, headers = {}) { this.statusCode = status; this.headers = { ...this.headers, ...lowerKeys(headers) }; this.headersSent = true; return this; }
  append(chunk) {
    if (chunk === undefined || chunk === null) return;
    const bytes = Buffer.from(chunk);
    this.size += bytes.length;
    if (this.size > maxAnswerBytes) {
      this.chunks = [];
      throw answerTooLarge();
    }
    this.chunks.push(bytes);
  }
  write(chunk) { this.append(chunk); return true; }
  end(chunk) { this.append(chunk); this.ended = true; }
  get body() { return Buffer.concat(this.chunks).toString('utf8'); }
  /** True for an error of GlobalStack itself, which says nothing about the recorded service. */
  get ownRefusal() {
    const code = this.statusCode >= 400 ? parseJson(this.body, null)?.error?.code : null;
    return typeof code === 'string' && code.startsWith('GlobalStack');
  }
  flush(res, extraHeaders = {}) {
    const body = this.body, headers = { ...this.headers, ...extraHeaders };
    if (headers['content-length'] !== undefined) headers['content-length'] = Buffer.byteLength(body);
    res.writeHead(this.statusCode, headers); res.end(body);
  }
}

export class OpenAiProxy {
  constructor(config, { fetchImpl = fetch, env = process.env, timeoutMs = 120000 } = {}) {
    this.config = config; this.fetch = fetchImpl; this.env = env; this.timeoutMs = timeoutMs; this.tokens = new Map(); this.maxHeldBytes = maxAnswerBytes;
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

  /** Forwards a validated request upstream, writes the upstream answer to `res` and gives its tokens to `count`. */
  async forward(res, settings, { method, url, body, deployment, encoding, count }) {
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
    for (const name of [...proxyResponseHeaders, ...(response.status === 429 ? ['retry-after', 'retry-after-ms'] : [])]) {
      const value = response.headers.get(name);
      if (value !== null) headers[name] = value;
    }
    // Without a limit, and for an error, nothing is counted. A stream is passed on as it arrives. Any other answer is held, so that its headers
    // include its own tokens, unless it grows too large.
    const meter = count && response.ok ? new AnswerTokens(encoding) : null;
    let held = meter && !/^text\/event-stream/i.test(headers['content-type'] ?? '') ? [] : null, size = 0;
    const streaming = meter && !held;
    const release = () => { res.writeHead(response.status, headers); for (const chunk of held ?? []) res.write(chunk); held = null; };
    if (!held) release();
    try {
      for await (const chunk of response.body ?? []) {
        size += chunk.length;
        if (held && size <= this.maxHeldBytes) { held.push(chunk); continue; }
        if (held) release();
        if (streaming) meter.write(chunk);
        res.write(chunk);
      }
    } finally { if (streaming) count(...meter.total()); }
    if (held) { meter.readWhole(Buffer.concat(held).toString('utf8')); count(...meter.total()); release(); }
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

const textKeys = new Set(['content', 'refusal', 'arguments', 'input', 'delta', 'text']);
// Objects that a Responses answer repeats from its request. They hold whole values, which are redacted as text.
const echoedKeys = new Set(['tools', 'tool_choice', 'text', 'metadata', 'instructions', 'reasoning']);

// The texts that a response gives in pieces, apart for each choice or item. Each is a list of positions, and a position lists
// the strings that can stand there: one piece of a stream, or a token with its alternatives, each also as spelled by its bytes.
function pieces(body) {
  const whole = parseJson(body, undefined), documents = whole !== undefined ? [whole] : body.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split(/\n{2,}/)
    .map(event => parseJson(event.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5)).join('\n'), null));
  const texts = new Map(), tokens = new Map();
  const add = (map, group, position) => map.get(group)?.push(position) ?? map.set(group, [position]);
  const spelled = entry => [entry?.token, Array.isArray(entry?.bytes) && entry.bytes.every(Number.isInteger) ? Buffer.from(entry.bytes).toString() : null].filter(item => typeof item === 'string');
  const addTokens = (list, group) => {
    for (const entry of list) {
      const alternatives = Array.isArray(entry?.top_logprobs) ? entry.top_logprobs.map(spelled) : [];
      add(tokens, group, [...spelled(entry), ...alternatives.flat()]);
      // The alternatives of one token are also read one after another.
      if (alternatives.length) tokens.set(entry, alternatives);
    }
  };
  const visit = (value, group) => {
    if (value === null || typeof value !== 'object') return;
    const inner = Array.isArray(value) ? group : `${group}/${[value.index, value.output_index].find(Number.isInteger) ?? ''}`;
    for (const [key, item] of Object.entries(value)) {
      // Chat has { content, refusal } here and the Responses API a list.
      if (key === 'logprobs') for (const [name, list] of [['content', item], ['content', item?.content], ['refusal', item?.refusal]]) { if (Array.isArray(list)) addTokens(list, `${inner}/${name}`); }
      else if (typeof item === 'string' && textKeys.has(key)) add(texts, `${inner}/${key === 'refusal' || value.type === 'response.refusal.delta' ? 'refusal' : ['delta', 'text'].includes(key) ? 'content' : key}`, [item]);
      // The items of a Responses answer or list are separate messages, and tool calls are separate too: a plain one by its position, a streamed one by its index.
      else if (Array.isArray(item) && ['output', 'data', 'tool_calls'].includes(key)) item.forEach((each, position) => visit(each, `${inner}/${key}/${whole === undefined && Number.isInteger(each?.index) ? each.index : position}`));
      else if (!echoedKeys.has(key)) visit(item, inner);
    }
  };
  // The pieces of a Responses stream are in its delta events. Every other event repeats whole texts, so it stands alone.
  documents.forEach((document, index) => {
    const type = typeof document?.type === 'string' ? document.type : '';
    visit(document, type && !type.endsWith('.delta') ? `${type}#${index}` : '');
  });
  // A message can hold a text and a refusal, in pieces that alternate. Each is read alone and then the refusal after the text.
  const read = map => [...map].flatMap(([group, positions]) => {
    const refusal = typeof group === 'string' && group.endsWith('/content') ? map.get(`${group.slice(0, -7)}refusal`) : null;
    return refusal ? [positions, [...positions, ...refusal]] : [positions];
  });
  return { texts: read(texts), tokens: read(tokens) };
}

// Whether one string from each of some consecutive positions can spell the secret. Bit i of `matched` is set when the last
// i + 1 characters are the start of the secret, so the work grows with the length of the texts and not with its square. A secret
// comes from a request header, which Node limits to 16 KiB, or from the owner's settings.
function speller(secret) {
  const places = new Map(), whole = 1n << BigInt(secret.length - 1);
  for (let index = 0; index < secret.length; index += 1) places.set(secret[index], (places.get(secret[index]) ?? 0n) | 1n << BigInt(index));
  return positions => {
    if (positions.every(position => position.length === 1)) return positions.map(([piece]) => piece).join('').includes(secret);
    let matched = 0n;
    for (const position of positions) {
      let next = 0n;
      for (const piece of new Set(position)) {
        let state = matched;
        for (let index = 0; index < piece.length; index += 1) {
          const at = places.get(piece[index]) ?? 0n;
          state = at && (state << 1n | 1n) & at;
          if (state & whole) return true;
        }
        next |= state;
      }
      matched = next;
    }
    return false;
  };
}

const recordingVersion = 1;
// Only headers that a recording stores, so that they always fit the ones a replay adds.
const isHeader = ([name, value]) => { try { validateHeaderValue(name, value); return cassetteHeaders.includes(name) && typeof value === 'string'; } catch { return false; } };
// Recordings made before repeats were kept have no session.
const isRecording = entry => isObject(entry) && entry.version === recordingVersion && isObject(entry.response) && Number.isInteger(entry.response.status) && entry.response.status >= 200 && entry.response.status <= 599
  && typeof entry.response.body === 'string' && (entry.response.headers === undefined || isObject(entry.response.headers) && Object.entries(entry.response.headers).every(isHeader))
  && (entry.session === undefined || typeof entry.session === 'string' && /^[0-9a-f]{16}$/.test(entry.session));

/** One file per recorded answer: `<key>.json`, then `<key>.<session>.2.json` and so on for repeats of the same request. */
export class OpenAiCassette {
  constructor({ dir, mode }) {
    this.dir = dir; this.mode = mode; this.session = randomBytes(8).toString('hex'); this.recorded = new Map(); this.replayed = new Map();
  }

  /** The first answer of a key has a fixed name. Repeats carry the ID of their recording session, so leftovers of another one are never read. */
  path(key, turn = 1, session = this.session) { return join(this.dir, turn === 1 ? `${key}.json` : `${key}.${session}.${turn}.json`); }

  /** The next recorded answer of a key, starting over after the last one, or null when there is none. */
  next(key) {
    if (!this.dir) return null;
    const read = async ({ turn, session }) => {
      const following = turn && session ? await this.load(key, turn + 1, session) : null;
      return following ? { turn: turn + 1, entry: following } : { turn: 1, entry: await this.load(key, 1) };
    };
    // One at a time for each key, so that parallel requests each take the next answer.
    const previous = this.replayed.get(key) ?? Promise.resolve({ turn: 0 }), result = previous.then(read);
    const state = result.then(({ turn, entry }) => ({ turn: entry ? turn : 0, session: entry?.session }), () => previous);
    this.replayed.set(key, state);
    // Nothing is kept for a request without a recording.
    state.then(({ turn }) => { if (!turn && this.replayed.get(key) === state) this.replayed.delete(key); });
    return result.then(({ entry }) => entry);
  }

  async load(key, turn, session) {
    let bytes, entry;
    try { bytes = await readFile(this.path(key, turn, session)); } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw new Error(`Recorded answer ${turn} of cassette key ${key} cannot be read (${error.code})`);
    }
    // The parser's own message would quote the file.
    try { entry = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); } catch { /* refused below */ }
    if (!isRecording(entry) || entry.key !== key || turn > 1 && entry.session !== session) throw new Error(`Recorded answer ${turn} of cassette key ${key} is not a valid recording`);
    return entry;
  }

  /** Removes the repeats of the session that recorded `first`. What cannot be removed stays and is never read. */
  async removeRepeats(key, first) {
    if (!first.session) return;
    try { for (let turn = 2; ; turn += 1) await unlink(this.path(key, turn, first.session)); } catch { /* no further file */ }
  }

  /**
   * Stores a captured response as the next answer of its key, scrubbing any secret that appears in it. The first answer of a
   * key since the emulator started replaces the answers of an earlier session.
   */
  save(key, request, captured, secrets) {
    const write = async turn => {
      const earlier = turn === 0 ? await this.load(key, 1).catch(() => null) : null;
      await this.write(this.path(key, turn + 1), key, request, captured, secrets);
      if (earlier) await this.removeRepeats(key, earlier);
      return turn + 1;
    };
    const last = this.recorded.get(key) ?? Promise.resolve(0), result = last.then(write);
    const state = result.catch(() => last);
    this.recorded.set(key, state);
    // Nothing is kept for a key without an answer.
    state.then(turn => { if (!turn && this.recorded.get(key) === state) this.recorded.delete(key); });
    return result;
  }

  /** Throws when a secret is there in tokens or stream chunks. */
  async write(path, key, { operation, deployment }, captured, secrets = []) {
    const known = secrets.filter(secret => secret.length >= 8);
    const scrub = text => known.reduce((out, secret) => out.split(secret).join('[redacted]'), text);
    const raw = captured.body, headers = Object.fromEntries(cassetteHeaders.filter(name => captured.headers[name] !== undefined).map(name => [name, String(captured.headers[name])]));
    const entry = { version: recordingVersion, session: this.session, key, operation, deployment: deployment ?? null, recordedAt: new Date().toISOString(),
      response: { status: captured.statusCode, headers, body: scrub(raw) } };
    // Whole texts are redacted above. Tokens are checked as they came, because their bytes would still spell the secret.
    const leaks = () => {
      const sent = pieces(raw), { texts } = entry.response.body === raw ? sent : pieces(entry.response.body);
      return known.some(secret => [...texts, ...sent.tokens].some(speller(secret)));
    };
    if (operation !== 'embeddings' && known.length && leaks()) {
      throw Object.assign(new Error('The answer repeats a credential of the request in its tokens or stream chunks, so it was not recorded'), { status: 502 });
    }
    await mkdir(this.dir, { recursive: true });
    const temporary = `${path}.${randomBytes(6).toString('hex')}.tmp`;
    try {
      await writeFile(temporary, `${JSON.stringify(entry, null, 2)}\n`, { mode: 0o600 });
      await rename(temporary, path);
    } catch (error) {
      await rm(temporary, { force: true });
      throw error;
    }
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

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const scriptOperations = ['chat/completions', 'embeddings', 'responses'];
const maxAnswerLength = 128 * 1024;
const answerKinds = ['text', 'json', 'toolCalls', 'status'];

function checkKeys(value, allowed, where) {
  if (!isObject(value) || value instanceof LossyNumber) throw new Error(`${where} must be an object.`);
  // Names and values of the script stay out of messages, because they may hold secrets.
  if (Object.keys(value).some(key => !allowed.includes(key))) throw new Error(`${where} has an unknown property. Known: ${allowed.join(', ')}.`);
}

// A number in the script that JavaScript cannot hold as written, such as 1e400 or 9007199254740993.
class LossyNumber {}

// The digits and the power of ten of a number, so that 1.50 and 15e-1 compare equal.
function decimal(text) {
  const [, sign, whole, fraction = '', exponent = '0'] = /^(-?)(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i.exec(text);
  const digits = `${whole}${fraction}`.replace(/^0+/, '');
  let end = digits.length;
  while (digits[end - 1] === '0') end -= 1;
  return end ? `${sign}${digits.slice(0, end)}e${Number(exponent) - fraction.length + digits.length - end}` : '0';
}
const markLossy = (key, value, { source }) => typeof value === 'number' && !(Number.isFinite(value) && decimal(source) === decimal(String(value))) ? new LossyNumber() : value;

const holdsLossy = value => value instanceof LossyNumber || value !== null && typeof value === 'object' && Object.values(value).some(holdsLossy);

function checkAnswer(answer, where) {
  checkKeys(answer, [...answerKinds, 'retryAfter', 'delayMs'], where);
  if (answerKinds.filter(kind => kind in answer).length !== 1) throw new Error(`${where} needs exactly one of ${answerKinds.join(', ')}.`);
  if ('text' in answer && typeof answer.text !== 'string') throw new Error(`${where}.text must be a string.`);
  if ('status' in answer && ![429, 500, 503].includes(answer.status)) throw new Error(`${where}.status must be 429, 500 or 503.`);
  // A streamed answer takes about 300 times its size.
  if (JSON.stringify(answer).length > maxAnswerLength) throw new Error(`${where} is longer than ${maxAnswerLength} characters.`);
  const lossy = Object.keys(answer).find(key => holdsLossy(answer[key]));
  if (lossy) throw new Error(`${where}.${lossy} has a number that would lose digits. Write the JSON as text, or arguments as a string.`);
  if ('retryAfter' in answer && (!('status' in answer) || !Number.isSafeInteger(answer.retryAfter) || answer.retryAfter < 0)) {
    throw new Error(`${where}.retryAfter must be a whole number of seconds next to a status.`);
  }
  if ('delayMs' in answer && (!Number.isInteger(answer.delayMs) || answer.delayMs < 0 || answer.delayMs > 60000)) {
    throw new Error(`${where}.delayMs must be a whole number from 0 to 60000.`);
  }
  if (!('toolCalls' in answer)) return;
  if (!Array.isArray(answer.toolCalls) || !answer.toolCalls.length) throw new Error(`${where}.toolCalls must be a non-empty list.`);
  for (const [index, call] of answer.toolCalls.entries()) {
    const at = `${where}.toolCalls[${index}]`;
    checkKeys(call, ['name', 'arguments'], at);
    if (typeof call.name !== 'string' || !call.name) throw new Error(`${at}.name must be a non-empty string.`);
    if (typeof call.arguments !== 'string' && !isObject(call.arguments)) throw new Error(`${at}.arguments must be an object, or a string that is sent as written.`);
  }
}

/** Reads and checks the rules of GLOBALSTACK_OPENAI_SCRIPT, or returns null when it is not set. */
export function scriptFromEnv(env = process.env) {
  const file = env.GLOBALSTACK_OPENAI_SCRIPT;
  if (!file) return null;
  if (String(env.GLOBALSTACK_OPENAI_CASSETTE_MODE).toLowerCase() === 'record') throw new Error('GLOBALSTACK_OPENAI_SCRIPT is part of replay. It cannot be used with GLOBALSTACK_OPENAI_CASSETTE_MODE=record.');
  try {
    const bytes = readFileSync(file);
    let script;
    // The parser's own message quotes the file, which may hold secrets.
    try {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      checkJsonShape(text);
      script = JSON.parse(text, markLossy);
    } catch (error) { throw error instanceof JsonShapeError ? error : new Error('The file is not valid JSON in UTF-8.'); }
    checkKeys(script, ['rules'], 'The script');
    if (!Array.isArray(script.rules) || !script.rules.length) throw new Error('rules must be a non-empty list.');
    for (const [index, rule] of script.rules.entries()) {
      const where = `rules[${index}]`;
      checkKeys(rule, ['when', 'answers'], where);
      checkKeys(rule.when, ['deployment', 'operation', 'contains'], `${where}.when`);
      const { deployment, operation, contains } = rule.when;
      if (deployment !== undefined && (typeof deployment !== 'string' || !deployment)) throw new Error(`${where}.when.deployment must be a non-empty string.`);
      if (operation !== undefined && !scriptOperations.includes(operation)) throw new Error(`${where}.when.operation must be one of ${scriptOperations.join(', ')}.`);
      const texts = [contains].flat();
      if (contains !== undefined && (!texts.length || texts.length > 16 || texts.some(text => typeof text !== 'string' || !text || text.length > 1000))) {
        throw new Error(`${where}.when.contains must be a text of 1 to 1,000 characters or a list of 1 to 16 of them.`);
      }
      if (!Array.isArray(rule.answers) || !rule.answers.length) throw new Error(`${where}.answers must be a non-empty list.`);
      rule.answers.forEach((answer, position) => checkAnswer(answer, `${where}.answers[${position}]`));
    }
    return script;
  } catch (error) {
    throw new Error(`GLOBALSTACK_OPENAI_SCRIPT (${file}): ${error.message}`);
  }
}

// The parts of one message belong together, as the model reads them. Messages and inputs stay apart. A model reads a tool
// output that is not a text as JSON.
const textOf = value => typeof value === 'string' ? value : Array.isArray(value) ? value.map(textOf).join('')
  : isObject(value) ? textOf([value.content, typeof value.output === 'string' ? value.output : JSON.stringify(value.output), value.text, value.refusal, value.arguments, value.tool_calls, value.function, value.function_call, value.custom, value.input]) : '';
const textsOf = value => [value].flat().map(textOf);

// Hash bytes as numbers from -1 to 1. The caller scales the vector to length 1.
function hashVector(text, dimensions) {
  const vector = [], hash = createHash('sha256').update(text).digest();
  for (let block = 0; vector.length < dimensions; block += 1) {
    const digest = createHash('sha256').update(hash).update(String(block)).digest();
    for (let at = 0; at < digest.length && vector.length < dimensions; at += 4) vector.push(digest.readUInt32BE(at) / 0x7fffffff - 1);
  }
  return vector;
}

/** A status the script asks for in place of an answer. */
export class ScriptedStatus extends Error {
  constructor({ status, retryAfter }) {
    super(`GLOBALSTACK_OPENAI_SCRIPT answers this request with status ${status}.`);
    this.status = status; this.headers = retryAfter === undefined ? {} : { 'retry-after': String(retryAfter) };
  }
}

/** Answers from the rules of a script. Each rule gives its answers in order and then starts over. */
export class OpenAiScript {
  constructor({ rules }) { this.rules = rules; this.turns = new Map(); }

  match({ operation, deployment, body }) {
    let texts;
    const found = part => (texts ??= textsOf(operation === 'chat/completions' ? body.messages : body.input)).some(text => text.includes(part));
    return this.rules.find(({ when }) => (when.operation ?? operation) === operation
      && (when.deployment ?? deployment).toLowerCase() === deployment.toLowerCase() && [when.contains ?? []].flat().every(found));
  }

  /** Takes the next answer for a request and marks it as answered by the script. */
  async next(request) {
    const { rule } = request;
    request.taken = true;
    const turn = this.turns.get(rule) ?? 0;
    this.turns.set(rule, turn + 1);
    const answer = rule.answers[turn % rule.answers.length];
    if (answer.delayMs) await sleep(answer.delayMs, undefined, { ref: false });
    if (answer.status) throw new ScriptedStatus(answer);
    return { text: 'json' in answer ? JSON.stringify(answer.json) : answer.text ?? null,
      calls: (answer.toolCalls ?? []).map(call => ({ name: call.name, arguments: typeof call.arguments === 'string' ? call.arguments : JSON.stringify(call.arguments) })) };
  }

  /** Stands in for the local model server, in the shape the router reads from it. */
  async local(request, path, body, dimensions) {
    const { text, calls } = await this.next(request);
    if (path === '/v1/embeddings') return { data: body.input.map(input => ({ embedding: hashVector(input, dimensions) })) };
    return { choices: [{ index: 0, finish_reason: calls.length ? 'tool_calls' : 'stop', message: { role: 'assistant', content: text,
      ...(calls.length ? { tool_calls: calls.map(call => ({ id: openAiId('call'), type: 'function', function: call })) } : {}) } }] };
  }

  /** A Responses engine whose output is the next answer, exactly as written in the script. */
  responses(request) {
    const engine = new ResponsesEngine({});
    engine.generate = async () => {
      const { text, calls } = await this.next(request);
      return { output: calls.length ? calls.map(call => ({ id: openAiId('fc'), type: 'function_call', status: 'completed', arguments: call.arguments, call_id: openAiId('call'), name: call.name }))
        : [{ id: openAiId('msg'), type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', annotations: [], logprobs: [], text }] }] };
    };
    return engine;
  }
}
