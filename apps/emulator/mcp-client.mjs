import { lookup as systemLookup } from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { BlockList, isIP } from 'node:net';
import { text as read } from 'node:stream/consumers';
import { UsageError } from './cli.mjs';
import { accessToken } from './management-client.mjs';

const loopback = new BlockList();
loopback.addSubnet('127.0.0.0', 8);
loopback.addAddress('::1', 'ipv6');
const isLoopback = address => loopback.check(address, isIP(address) === 6 ? 'ipv6' : 'ipv4');
// The codes of a 403 that is about who asks.
const tokenRefusals = new Set(['AuthorizationFailed', 'GlobalStackAdministratorOnly']);
const maxAnswerBytes = 64 * 1024 * 1024;

/** A call that did not give a result. `status`, `code` and `details` are those of the emulator. */
export class ToolError extends Error {
  constructor(message, { status, code, details } = {}) {
    super(message);
    Object.assign(this, { status, code, details });
  }
}

/** Refuses an endpoint that is not this machine. A name is checked again when it is resolved. */
export function requireLocal(url) {
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (host !== 'localhost' && !(isIP(host) && isLoopback(host))) {
    throw new UsageError(`"globalstack mcp" works only with an emulator on this machine, and ${url.host} is not one. Use localhost, an address in 127.0.0.0/8 or [::1].`);
  }
  if (url.username || url.password) throw new UsageError('The endpoint must not hold a user name or password.');
}

/** Refuses a token that another service signed. Tokens of the emulator are unsigned, or name its tenant of zeros. */
export function requireLocalToken(token) {
  const name = 'GLOBALSTACK_AZURE_ACCESS_TOKEN';
  if (!/^[\x21-\x7e]+$/.test(token)) throw new UsageError(`${name} holds a space or another character that no token has.`);
  const [header, claims] = token.split('.').map(part => { try { return JSON.parse(Buffer.from(part, 'base64url').toString('utf8')); } catch { return null; } });
  if (!header?.alg || header.alg === 'none' || /^[0-]{36}$/.test(claims?.tid)) return;
  throw new UsageError(`${name} holds a signed token of another service, such as a real Azure token. "globalstack mcp" does not send it anywhere.`);
}

/** The JSON object in an answer, or null. */
function parsed(text) {
  try { const value = JSON.parse(text); return typeof value === 'object' && !Array.isArray(value) ? value : null; } catch { return null; }
}

/** A client of the emulator at `endpoint` that connects to loopback addresses only, without a proxy, and follows no redirect. */
export function localClient(endpoint, { signal, lookup = systemLookup, maxBytes = maxAnswerBytes } = {}) {
  const explicit = Boolean(process.env.GLOBALSTACK_AZURE_ACCESS_TOKEN), token = accessToken();
  requireLocal(endpoint);
  requireLocalToken(token);
  const transport = endpoint.protocol === 'https:' ? https : http;
  // The connection goes to the very addresses that are checked here.
  const localLookup = (host, options, done) => lookup(host, options, (error, found, family) => {
    const addresses = error ? [] : [found].flat().map(item => item.address ?? item), remote = addresses.find(address => !isLoopback(address));
    if (remote) return done(new ToolError(`${host} resolves to ${remote}, which is not this machine. Nothing was sent.`));
    return done(error, found, family);
  });

  async function send(method, path, { body, seconds = 30, authorized = true } = {}) {
    const text = body === undefined ? null : JSON.stringify(body), timeout = AbortSignal.timeout(seconds * 1000);
    try {
      return await new Promise((resolve, reject) => {
        // An agent of its own: the shared one can be set to use a proxy.
        const request = transport.request(new URL(path, endpoint), { method, agent: new transport.Agent(), lookup: localLookup, signal: AbortSignal.any([timeout, ...(signal ? [signal] : [])]),
          headers: { ...(authorized ? { authorization: `Bearer ${token}` } : {}), ...(text === null ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) }) } }, response => {
          let size = 0;
          response.on('data', chunk => { if ((size += chunk.length) > maxBytes) response.destroy(new ToolError('The answer of the emulator is too large.')); });
          read(response).then(answer => resolve({ status: response.statusCode, body: parsed(answer) }), reject);
        });
        request.on('error', reject).end(text);
      });
    } catch (error) {
      if (error instanceof ToolError) throw error;
      if (signal?.aborted) throw new ToolError(`The call was cancelled. What ${method} began can still go on.`);
      if (timeout.aborted) throw new ToolError(`GlobalStack did not answer ${method} within ${seconds} seconds. What it began can still go on.`);
      throw new ToolError(`GlobalStack is not reachable at ${endpoint.origin}: ${error.code ?? error.message}. Start it with "globalstack start". For another address, the person who set up this server passes --endpoint <url>.`);
    }
  }

  /** Throws unless an emulator answers that this server may use. The first request carries no token. */
  async function verify() {
    const { status, body } = await send('GET', '/_globalstack/health', { authorized: false });
    if (status === 503 && body?.status === 'starting') throw new ToolError('GlobalStack is still starting. Try again in a second.');
    if (status !== 200 || body?.status !== 'ok' || body.service !== 'globalstack-azure-control-plane') throw new ToolError(`What answers at ${endpoint.origin} is not GlobalStack. Nothing else was sent to it.`);
    if (explicit) return;
    // Closed to the public token when role checks or the grader interface are on.
    const probe = await send('GET', '/_globalstack/snapshots');
    if ([401, 403].includes(probe.status)) throw new ToolError(`This GlobalStack instance restricts who may use it (HTTP ${probe.status}), and this server was given no token for it. The person who runs the instance decides who has access.`);
    if (probe.status !== 200 || !probe.body) throw new ToolError(`GlobalStack did not say whether this server may use it: ${probe.status === 200 ? 'its answer is not valid JSON' : `it answered HTTP ${probe.status}`}. Nothing was changed.`);
  }

  async function call(method, path, options) {
    const { status, body } = await send(method, path, options);
    if (status < 300) {
      // Azure answers a deletion without a body.
      if (!body && method !== 'DELETE') throw new ToolError(`GlobalStack answered ${method} with HTTP ${status}, but not with a JSON object.${method === 'GET' ? '' : ' What it began can still go on.'}`, { status });
      return body;
    }
    const { code = `HTTP ${status}`, message = 'The answer has no message.', details } = body?.error ?? body ?? {};
    // Other refusals, such as one by a policy, say themselves what is wrong.
    if (status === 401 || (status === 403 && tokenRefusals.has(code))) throw new ToolError(`${status === 401 ? 'GlobalStack did not accept the token of this server.' : message} This server has no other way to do it.`, { status, code });
    throw new ToolError(message, { status, code, details });
  }

  return { verify, call };
}
